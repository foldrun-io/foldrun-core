// Deploying a workspace from a directory.
//
// The pitch for a markdown platform is that there is no build step, so deploy
// is a copy. The two things a copy cannot do are what this file is about:
// checking the whole workspace before any of it is live, and refusing to swap
// files under a run that is already reading them.
//
//   node --test tests/deploy.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  checkFiles,
  readTree,
  deployIssues,
  deployWarnings,
  planDeploy,
  deployWorkspace,
  deployedCommit,
  runsInFlight,
} from "../src/deploy.ts";
import { keptOnDeploy, parseFlow, saveWorkspace, type DeployFile } from "../src/store.ts";

function withData(body: (root: string) => void) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-deploy-"));
  const previous = process.env.FOLDRUN_DATA;
  const previousWs = process.env.FOLDRUN_WORKSPACE;
  process.env.FOLDRUN_DATA = root;
  delete process.env.FOLDRUN_WORKSPACE;
  try {
    body(root);
  } finally {
    if (previous === undefined) delete process.env.FOLDRUN_DATA;
    else process.env.FOLDRUN_DATA = previous;
    if (previousWs !== undefined) process.env.FOLDRUN_WORKSPACE = previousWs;
    fs.rmSync(root, { recursive: true, force: true });
  }
}

const AGENT = "---\nname: writer\ndescription: writes things\n---\n\nWrite.\n";
const FLOW = "---\nname: publish\ntrigger: manual\n---\n\n1. [[writer]] — write it\n";

const workspace = (over: Record<string, string> = {}): DeployFile[] =>
  Object.entries({
    "AGENTS.md": "---\nname: desk\n---\n\nA desk.\n",
    "agents/writer/agent.md": AGENT,
    "flows/publish.md": FLOW,
    ...over,
  }).map(([p, content]) => ({ path: p, content }));

// ── reading a tree ───────────────────────────────────────────────────────────

// A workspace usually lives in a repo next to things that are not the
// workspace. Those are skipped, not rejected — refusing to deploy a repo
// because it has a README would make the feature useless.
test("reading a tree takes workspace files and ignores the rest of the repo", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-src-"));
  try {
    const write = (rel: string, body = "x\n") => {
      fs.mkdirSync(path.join(dir, path.dirname(rel)), { recursive: true });
      fs.writeFileSync(path.join(dir, rel), body);
    };
    write("AGENTS.md");
    write("agents/writer/agent.md", AGENT);
    write("flows/publish.md", FLOW);
    write("README.md"); // not a workspace file
    write("package.json"); // not a workspace file
    write(".github/workflows/ci.yml");
    write("node_modules/left-pad/index.js");
    write(".git/config");
    write("runs/run-1.json"); // the platform's, never git's
    write("agents/writer/outputs/draft.md"); // produced, not authored
    write("secrets.json", '{"TOKEN":"hunter2"}');

    const got = readTree(dir).map((f) => f.path).sort();
    assert.deepEqual(got, ["AGENTS.md", "agents/writer/agent.md", "flows/publish.md"]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// The one file that must never make the trip. A workspace is meant to be a git
// repo, so if someone commits their secrets despite the shipped .gitignore, a
// deploy must not carry them into the platform's own secret store.
test("secrets.json is never read out of a source tree", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-src-"));
  try {
    fs.writeFileSync(path.join(dir, "AGENTS.md"), "x\n");
    fs.writeFileSync(path.join(dir, "secrets.json"), '{"TOKEN":"hunter2"}');
    assert.ok(!readTree(dir).some((f) => f.path === "secrets.json"));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ── the check that runs before anything is live ──────────────────────────────

test("a workspace that checks out has no issues", () => {
  assert.deepEqual(deployIssues(workspace()), []);
});

// The most common way a push breaks a schedule: rename an agent, forget the
// flow that names it. At 3am the schedule fires and the step has nowhere to go.
// Everything here is declarative, so this is free to catch at push time.
test("a flow naming an agent the push does not ship is rejected", () => {
  const issues = deployIssues(
    workspace({ "flows/publish.md": "---\nname: publish\n---\n\n1. [[ghost]] — do it\n" }),
  );
  assert.equal(issues.length, 1);
  assert.match(issues[0].message, /\[\[ghost\]\] does not exist/);
});

test("a workspace with no agents yet deploys, with a warning", () => {
  // "Create workspace" makes a blank one; refusing its first push would make
  // the empty state a dead end. A flow naming a missing agent still fails.
  const blank = workspace().filter((f) => !f.path.startsWith("agents/") && !f.path.startsWith("flows/"));
  assert.equal(deployIssues(blank).length, 0, JSON.stringify(deployIssues(blank)));
  assert.ok(deployWarnings(blank).some((i) => /no agents yet/.test(i.message)));
  const orphanFlow = workspace().filter((f) => !f.path.startsWith("agents/"));
  assert.ok(deployIssues(orphanFlow).some((i) => /does not exist/.test(i.message)));
});

// Case matters on Linux and does not on macOS, so `Agents.md` deploys happily
// from a laptop and then vanishes on the runtime.
test("a standard filename with the wrong case is rejected", () => {
  const files = workspace().map((f) =>
    f.path === "AGENTS.md" ? { ...f, path: "Agents.md" } : f,
  );
  assert.ok(deployIssues(files).some((i) => /spelled exactly "AGENTS.md"/.test(i.message)));
});

test("a path escaping the workspace is rejected", () => {
  const files = [...workspace(), { path: "../../etc/passwd", content: "x" }];
  assert.ok(deployIssues(files).some((i) => /illegal path/.test(i.message)));
});

// A memory file that would fail the OKF validator should not become live —
// this is the same question `foldrun check` asks, asked earlier.
test("a non-conformant memory file is rejected", () => {
  const issues = deployIssues(
    workspace({ "memory/a-fact.md": "no frontmatter at all, so no type\n" }),
  );
  assert.ok(issues.length > 0, "a typeless concept should not deploy");
  assert.ok(issues.every((i) => i.where.startsWith("memory/")));
});

// Every problem at once. A push that reports one error, gets fixed, and then
// reports the next one wastes a round trip per mistake.
test("all the problems are reported together", () => {
  const issues = deployIssues([
    { path: "flows/a.md", content: "---\nname: a\n---\n\n1. [[nobody]] — go\n2. [[ghost]] — go\n" },
    { path: "Agents.md", content: "x" },
  ]);
  assert.ok(issues.length >= 2, `expected several issues, got ${JSON.stringify(issues)}`);
});

// ── planning ─────────────────────────────────────────────────────────────────

test("a plan says what would change, without changing it", () => {
  withData(() => {
    deployWorkspace("acme", "desk", workspace());

    const next = workspace({
      "agents/writer/agent.md": `${AGENT}\nBe brief.\n`,
      "agents/editor/agent.md": "---\nname: editor\n---\n\nEdit.\n",
    }).filter((f) => f.path !== "flows/publish.md");

    const plan = planDeploy("acme", "desk", next);
    assert.deepEqual(plan.added, ["agents/editor/agent.md"]);
    assert.deepEqual(plan.updated, ["agents/writer/agent.md"]);
    assert.deepEqual(plan.removed, ["flows/publish.md"]);
    // and nothing happened
    assert.ok(fs.existsSync(path.join(process.env.FOLDRUN_DATA!, "acme/workspaces/desk/flows/publish.md")));
  });
});

// state/ and agent-written memory are the platform's, not git's. Reporting
// them as removals would be a lie, and the alarming kind — it would read as
// "this push deletes everything your agents learned".
test("what a deploy keeps is not reported as a removal", () => {
  withData((root) => {
    deployWorkspace("acme", "desk", workspace());
    const ws = path.join(root, "acme/workspaces/desk");
    fs.mkdirSync(path.join(ws, "state"), { recursive: true });
    fs.writeFileSync(path.join(ws, "state/cursor.json"), '{"last":7}\n');
    fs.mkdirSync(path.join(ws, "memory"), { recursive: true });
    fs.writeFileSync(path.join(ws, "memory/learned.md"), "---\ntype: Memory\n---\n\nA fact.\n");

    const plan = planDeploy("acme", "desk", workspace());
    assert.deepEqual(plan.removed, []);
  });
});

// ── applying ─────────────────────────────────────────────────────────────────

test("a deploy applies, and records the commit it came from", () => {
  withData((root) => {
    const out = deployWorkspace("acme", "desk", workspace(), { commit: "abc1234" });
    assert.equal(out.applied, true);
    assert.deepEqual(out.issues, []);
    assert.ok(fs.existsSync(path.join(root, "acme/workspaces/desk/agents/writer/agent.md")));
    assert.equal(deployedCommit("acme", "desk")?.commit, "abc1234");
  });
});

test("legacy numeric retries deploy capped and still produce a check error", () => {
  withData((root) => {
    const file = "flows/publish.md";
    const files = workspace({ [file]: FLOW + "   retry: 9\n" });
    const findings = checkFiles(files).filter((f) => f.file === file && f.level === "error");
    assert.equal(findings.length, 1);
    assert.equal(findings[0].rule, "config/invalid-value");
    assert.equal(findings[0].line, 7);
    assert.equal(findings[0].level, "error");
    assert.match(findings[0].message, /at most 5/);
    const ignored = workspace({ [file]: FLOW + "   <!-- foldrun-ignore config/invalid-value: legacy retry is capped -->\n   retry: 9\n" });
    assert.deepEqual(checkFiles(ignored).filter(f => f.file === file && f.level === "error"), []);

    const deployed = deployWorkspace("acme", "desk", files);
    assert.deepEqual(deployed.issues, []);
    assert.equal(deployed.applied, true);
    const saved = fs.readFileSync(path.join(root, "acme/workspaces/desk", file), "utf8");
    assert.equal(parseFlow("publish.md", saved).steps[0].retry, 5);

    const malformed = deployWorkspace("acme", "desk", workspace({ [file]: FLOW + "   retry: {times: 9}\n" }));
    assert.equal(malformed.applied, false);
    assert.ok(malformed.issues.some((i) => i.where === `${file}:7` && /times must be a whole number from 1 to 5/.test(i.message)));
  });
});

// The marker cannot live inside the workspace: saveWorkspace replaces that
// directory wholesale, so the next deploy would delete the record of the one
// before it.
test("the commit marker survives the next deploy", () => {
  withData(() => {
    deployWorkspace("acme", "desk", workspace(), { commit: "aaa" });
    deployWorkspace("acme", "desk", workspace({ "flows/x.md": FLOW }), { commit: "bbb" });
    assert.equal(deployedCommit("acme", "desk")?.commit, "bbb");
  });
});

test("a deploy that does not check out changes nothing", () => {
  withData((root) => {
    deployWorkspace("acme", "desk", workspace());
    const before = fs.readFileSync(
      path.join(root, "acme/workspaces/desk/agents/writer/agent.md"),
      "utf8",
    );

    const out = deployWorkspace("acme", "desk", [
      { path: "AGENTS.md", content: "x\n" },
      { path: "agents/writer/agent.md", content: "rewritten\n" },
      { path: "flows/publish.md", content: "---\nname: publish\n---\n\n1. [[ghost]] — go\n" },
    ]);

    assert.equal(out.applied, false);
    assert.ok(out.issues.length > 0);
    assert.equal(
      fs.readFileSync(path.join(root, "acme/workspaces/desk/agents/writer/agent.md"), "utf8"),
      before,
      "a refused deploy must not half-apply",
    );
  });
});

// A removal list a person confirmed is a promise about what the deploy will
// delete. Between the dry run they read and the deploy that follows,
// someone else can add a source file (the editor, the source API, another
// deploy); without this, the deploy deletes that too.
test("expectRemoved: a deploy that would remove anything unconfirmed is refused", () => {
  withData((root) => {
    deployWorkspace("acme", "desk", workspace({ "flows/old.md": FLOW }));
    const ws = path.join(root, "acme/workspaces/desk");
    const next = workspace();
    const confirmed = planDeploy("acme", "desk", next).removed;
    assert.deepEqual(confirmed, ["flows/old.md"]);

    // a file appears after the confirmation
    fs.writeFileSync(path.join(ws, "flows/added-meanwhile.md"), FLOW);

    const out = deployWorkspace("acme", "desk", next, { expectRemoved: confirmed });
    assert.equal(out.applied, false);
    assert.deepEqual(out.unexpectedRemovals, ["flows/added-meanwhile.md"]);
    assert.deepEqual(out.removed, ["flows/added-meanwhile.md", "flows/old.md"]);
    assert.ok(fs.existsSync(path.join(ws, "flows/added-meanwhile.md")), "nothing deleted");
    assert.ok(fs.existsSync(path.join(ws, "flows/old.md")), "nothing deleted");
  });
});

test("expectRemoved: a subset of what was confirmed applies", () => {
  withData((root) => {
    deployWorkspace("acme", "desk", workspace({ "flows/old.md": FLOW }));
    const out = deployWorkspace("acme", "desk", workspace(), {
      expectRemoved: ["flows/old.md", "flows/gone-already.md"],
    });
    assert.equal(out.applied, true);
    assert.deepEqual(out.unexpectedRemovals ?? [], []);
    assert.ok(!fs.existsSync(path.join(root, "acme/workspaces/desk/flows/old.md")));
  });
});

test("expectRemoved: [] refuses any removal; absent keeps the old behaviour", () => {
  withData(() => {
    deployWorkspace("acme", "desk", workspace({ "flows/old.md": FLOW }));
    const refused = deployWorkspace("acme", "desk", workspace(), { expectRemoved: [] });
    assert.equal(refused.applied, false);
    assert.deepEqual(refused.unexpectedRemovals, ["flows/old.md"]);
    assert.equal(deployWorkspace("acme", "desk", workspace()).applied, true);
  });
});

// A flow reads its agents step by step. Replacing them mid-run means step 3
// runs against a definition step 1 never saw, and the trace becomes a record of
// two different workspaces.
test("a deploy is refused while a run is in flight", () => {
  withData((root) => {
    deployWorkspace("acme", "desk", workspace());
    const runs = path.join(root, "acme/workspaces/desk/runs");
    fs.mkdirSync(runs, { recursive: true });
    fs.writeFileSync(
      path.join(runs, "r1.json"),
      JSON.stringify({
        id: "r1",
        flow: "publish",
        status: "running",
        startedAt: new Date().toISOString(),
        finishedAt: null,
        steps: [],
      }),
    );

    assert.deepEqual(runsInFlight("acme", "desk"), ["r1"]);
    const out = deployWorkspace("acme", "desk", workspace({ "flows/x.md": FLOW }));
    assert.equal(out.applied, false);
    assert.deepEqual(out.blockedBy, ["r1"]);
    assert.deepEqual(out.issues, [], "the workspace is fine — the moment is wrong");

    // and it goes through once nothing is reading the files
    assert.equal(deployWorkspace("acme", "desk", workspace({ "flows/x.md": FLOW }), { force: true }).applied, true);
  });
});

// Someone waiting to approve a step is about to approve work against a
// definition the deploy would silently replace.
test("a run waiting for a person also blocks a deploy", () => {
  withData((root) => {
    deployWorkspace("acme", "desk", workspace());
    const runs = path.join(root, "acme/workspaces/desk/runs");
    fs.mkdirSync(runs, { recursive: true });
    fs.writeFileSync(
      path.join(runs, "r2.json"),
      JSON.stringify({
        id: "r2",
        flow: "publish",
        status: "awaiting-approval",
        startedAt: new Date().toISOString(),
        finishedAt: null,
        steps: [],
      }),
    );
    assert.equal(deployWorkspace("acme", "desk", workspace()).applied, false);
  });
});

// The whole reason deploys route through here rather than writing files: what
// an agent produced is not in git and must outlive a push that never knew
// about it.
test("a deploy does not destroy what the agents produced", () => {
  withData((root) => {
    deployWorkspace("acme", "desk", workspace());
    const ws = path.join(root, "acme/workspaces/desk");
    fs.mkdirSync(path.join(ws, "state"), { recursive: true });
    fs.writeFileSync(path.join(ws, "state/cursor.json"), '{"last":7}\n');
    fs.mkdirSync(path.join(ws, "memory"), { recursive: true });
    fs.writeFileSync(path.join(ws, "memory/learned.md"), "---\ntype: Memory\n---\n\nA fact.\n");
    fs.writeFileSync(path.join(ws, "secrets.json"), '{"TOKEN":"x"}');
    fs.mkdirSync(path.join(ws, "runs"), { recursive: true });
    fs.writeFileSync(path.join(ws, "runs/old.json"), '{"id":"old","status":"completed","startedAt":"2026-01-01T00:00:00Z","steps":[]}');

    assert.equal(deployWorkspace("acme", "desk", workspace()).applied, true);

    for (const kept of ["state/cursor.json", "memory/learned.md", "secrets.json", "runs/old.json"]) {
      assert.ok(fs.existsSync(path.join(ws, kept)), `a deploy destroyed ${kept}`);
    }
  });
});


// ── findings 1, 5, 6, 2 ──────────────────────────────────────────────────────

test("schedule: on an agent is refused by deploy, not carried in dead", () => {
  const files = workspace({ "agents/writer/agent.md": "---\nname: writer\ndescription: t\nschedule: \"0 9 * * 1\"\n---\n\nWrite.\n" });
  assert.ok(deployIssues(files).some((i) => /only a flow runs on a clock/.test(i.message)));
});

test("a flow enum typo and a malformed step target are deploy issues", () => {
  const overlap = workspace({ "flows/publish.md": "---\nname: publish\noverlap: que\n---\n\n1. [[writer]] — write it\n" });
  assert.ok(deployIssues(overlap).some((i) => /overlap: que/.test(i.message)));
  const target = workspace({ "flows/publish.md": "---\nname: publish\n---\n\n1. [[Writer_One]] — write it\n" });
  // The step never resolves as a step, so both the malformed-target problem
  // and (because the flow now has no steps) "no steps" are reported.
  assert.ok(deployIssues(target).some((i) => /named in lower case/.test(i.message)));
});

test("an outward step without a gate is a deploy WARNING, not a blocking issue", () => {
  const files = workspace({
    "tools/mailer.md": "---\nname: mailer\ntransport: http\nbase: https://api.example.com\nmethods: [POST]\noutward: true\n---\n\nSends.\n",
    "agents/writer/agent.md": "---\nname: writer\ndescription: t\ntools: [mailer]\n---\n\nWrite.\n",
    "flows/publish.md": "---\nname: publish\n---\n\n1. [[writer]] — send it\n",
  });
  // Not blocking:
  assert.ok(!deployIssues(files).some((i) => /act outside this project/.test(i.message)));
  // But surfaced as a warning naming the step:
  const warns = deployWarnings(files);
  assert.ok(warns.some((w) => /act outside this project/.test(w.message)), warns.map((w) => w.message).join(" | "));
});

test("a gated outward step raises no deploy warning", () => {
  const files = workspace({
    "tools/mailer.md": "---\nname: mailer\ntransport: http\nbase: https://api.example.com\nmethods: [POST]\noutward: true\n---\n\nSends.\n",
    "agents/writer/agent.md": "---\nname: writer\ndescription: t\ntools: [mailer]\n---\n\nWrite.\n",
    "flows/publish.md": "---\nname: publish\n---\n\n1! [[writer]] — send it\n",
  });
  assert.deepEqual(deployWarnings(files), []);
});

// The plan and the save share one rule (store.ts#keptOnDeploy): what a
// deploy keeps is never reported as removed. storage/ outputs were always
// kept but listed as deletions; the trigger log was listed AND erased.
test("storage/ outputs and the trigger log are neither listed as removed nor deleted", () => {
  withData((root) => {
    deployWorkspace("acme", "desk", workspace());
    const ws = path.join(root, "acme/workspaces/desk");
    fs.mkdirSync(path.join(ws, "storage/reports"), { recursive: true });
    fs.writeFileSync(path.join(ws, "storage/reports/out.md"), "a run wrote this\n");
    fs.writeFileSync(path.join(ws, "trigger-log.jsonl"), '{"flow":"x"}\n');
    fs.mkdirSync(path.join(ws, "state"), { recursive: true });
    fs.writeFileSync(path.join(ws, "state/seen.json"), "[]\n");

    assert.deepEqual(planDeploy("acme", "desk", workspace()).removed, []);
    const out = deployWorkspace("acme", "desk", workspace(), { expectRemoved: [] });
    assert.equal(out.applied, true);
    assert.deepEqual(out.removed, []);
    assert.ok(fs.existsSync(path.join(ws, "storage/reports/out.md")));
    assert.ok(fs.existsSync(path.join(ws, "trigger-log.jsonl")), "the trigger log survives a deploy");
    assert.ok(fs.existsSync(path.join(ws, "state/seen.json")));
  });
});

test("readTree leaves out an agent's .cache: never source, never shipped, never checked", async () => {
  const { readTree, isSourcePath } = await import("../src/deploy.ts");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-cache-tree-"));
  try {
    fs.mkdirSync(path.join(dir, "agents/a/.cache/claude-cli-nodejs"), { recursive: true });
    fs.writeFileSync(path.join(dir, "agents/a/agent.md"), "---\nname: a\n---\nGo.\n");
    fs.writeFileSync(path.join(dir, "agents/a/.cache/claude-cli-nodejs/log.jsonl"), "{}\n");
    assert.deepEqual(readTree(dir).map((f) => f.path), ["agents/a/agent.md"]);
    assert.equal(isSourcePath("agents/a/.cache/claude-cli-nodejs/log.jsonl"), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("the checks' reader bounds data (state/, memory/, an agent's own) and keeps definitions when other content exceeds its budget; a deploy's reader is unbounded", async () => {
  const { checkTree, CHECK_LIMITS } = await import("../src/workspace-check.ts");
  const { readTree: read, TreeTooLarge } = await import("../src/deploy.ts");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-big-tree-"));
  try {
    for (const d of ["agents/a/state", "state", "memory"]) fs.mkdirSync(path.join(dir, d), { recursive: true });
    fs.writeFileSync(path.join(dir, "agents/a/agent.md"), "---\nname: a\n---\nGo.\n");
    fs.writeFileSync(path.join(dir, "state/index.jsonl"), Buffer.alloc(CHECK_LIMITS.maxDataFileBytes + 1, "x"));
    fs.writeFileSync(path.join(dir, "agents/a/state/big.json"), Buffer.alloc(CHECK_LIMITS.maxDataFileBytes + 1, "x"));
    fs.writeFileSync(path.join(dir, "state/seen.json"), "{}");
    const checked = checkTree(dir);
    const skipped = checked.coverage.skipped.map(f => f.path);
    assert.deepEqual(checked.files.map((f) => f.path), ["agents/a/agent.md", "state/seen.json"]);
    assert.deepEqual(skipped, ["agents/a/state/big.json", "state/index.jsonl"], "an agent's own state/ is data too");
    assert.ok(readTree(dir).some((f) => f.path === "state/index.jsonl"), "no bounds unless asked for");

    const junk = path.join(dir, "agents/a/capture.raw");
    fs.writeFileSync(junk, "");
    fs.truncateSync(junk, 100 * 1048576);
    const definitions = ["flows/check.md", "skills/review/SKILL.md", "hooks/report/hook.md", "tools/note/tool.md", "project.md", "AGENTS.md"];
    for (const rel of definitions) {
      fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
      fs.writeFileSync(path.join(dir, rel), "definition");
    }
    const large = checkTree(dir);
    assert.ok(large.paths.has("agents/a/capture.raw"));
    assert.ok(large.files.some(f => f.path === "agents/a/agent.md"));
    assert.ok(large.coverage.skipped.some(f => f.path === "agents/a/capture.raw" && f.bytes === 100 * 1048576));
    for (const rel of definitions) {
      assert.equal(large.files.find(f => f.path === rel)?.content, "definition");
      fs.unlinkSync(path.join(dir, rel));
    }
    fs.unlinkSync(junk);

    // Many files each under the per-file cap stop at the total.
    const left: string[] = [];
    fs.writeFileSync(path.join(dir, "memory/a.md"), "aaaa");
    fs.writeFileSync(path.join(dir, "memory/b.md"), "bbbb");
    fs.writeFileSync(path.join(dir, "memory/c.md"), "cccc");
    const got = read(dir, { maxDataBytes: 8, onSkip: (p) => left.push(p) }).map((f) => f.path);
    assert.ok(got.includes("memory/a.md") && got.includes("memory/b.md") && !got.includes("memory/c.md"));
    assert.ok(left.includes("memory/c.md"));
    assert.equal(read(dir, { maxDataFiles: 1 }).filter((f) => /^(?:agents\/a\/)?(?:state|memory)\//.test(f.path)).length, 1);

    // Source over its budget is not returned in part; a vendor subagent counts.
    assert.throws(() => read(dir, { maxSourceBytes: 4 }), TreeTooLarge);
    const size = fs.statSync(path.join(dir, "agents/a/agent.md")).size;
    assert.doesNotThrow(() => read(dir, { maxSourceBytes: size }));
    fs.mkdirSync(path.join(dir, ".agents/agents"), { recursive: true });
    fs.writeFileSync(path.join(dir, ".agents/agents/b.md"), "x".repeat(100));
    assert.throws(() => read(dir, { maxSourceBytes: size + 50 }), TreeTooLarge, "the import is read under the same budget");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// FOL-199 (hosted fuzz): a deploy path that names a folder reached open() —
// EISDIR, a 500 from POST …/deploy. Each is a deploy issue now, nothing thrown.
test("a path that names no file, or is both a file and a folder, is an issue — never an EISDIR", () =>
  withData(() => {
    deployWorkspace("acme", "desk", workspace(), {});
    for (const bad of ["", " ", ".", "./", "flows/", "x/", "flows//", "agents/writer/", "agents", "agents/writer", "flows", "a/../flows"]) {
      const files = [...workspace(), { path: bad, content: "x" }];
      let plan;
      assert.doesNotThrow(() => { plan = planDeploy("acme", "desk", files); }, `plan ${JSON.stringify(bad)}`);
      assert.ok(plan!.issues.some((i) => i.where === bad || i.where === path.normalize(bad)), `plan ${JSON.stringify(bad)}: ${JSON.stringify(plan!.issues)}`);
      const r = deployWorkspace("acme", "desk", files, {});
      assert.equal(r.applied, false, JSON.stringify(bad));
    }
    // A path under another file in the same deploy.
    const under = planDeploy("acme", "desk", [...workspace(), { path: "flows/publish.md/x.md", content: "x" }]);
    assert.ok(under.issues.some((i) => /folder of another file/.test(i.message)), JSON.stringify(under.issues));
    // A folder in the workspace now becoming a file is a real change, not a
    // clash: the save replaces the source tree (Codex).
    const becomes = planDeploy("acme", "desk", [...workspace().filter((f) => !f.path.startsWith("flows/")), { path: "flows", content: "x" }]);
    assert.ok(!becomes.issues.some((i) => i.where === "flows" && /folder/.test(i.message)), JSON.stringify(becomes.issues));
    // A file called knowledge (no folder of that name anywhere) is not scanned as a bundle.
    assert.doesNotThrow(() => planDeploy("acme", "desk", [...workspace(), { path: "knowledge", content: "x" }]));
    // The tree is as it was.
    assert.ok(fs.existsSync(path.join(process.env.FOLDRUN_DATA!, "acme/workspaces/desk/flows/publish.md")));
  }));

test("own keys off on the platform (models.byok): a deploy whose files name a provider: is refused, and goes through where they are allowed (22 Nov 2026)", async () => {
  const { registerPlatform, platform } = await import("../src/platform.ts");
  const { planDeploy } = await import("../src/deploy.ts");
  const prev = platform.ownModelKeys;
  withData(() => {
    const files = workspace({ "agents/writer/agent.md": "---\nname: writer\ndescription: writes\nprovider:\n  name: anthropic\n  token: ${MINE}\n---\n\nWrite.\n" });
    try {
      registerPlatform({ ownModelKeys: () => false });
      const refused = planDeploy("acme", "desk", files);
      assert.equal(refused.issues.length, 1, JSON.stringify(refused.issues));
      assert.match(refused.issues[0].where, /^agents\/writer\/agent\.md:4$/);
      assert.match(refused.issues[0].message, /config\/own-model-key/);
      assert.equal(planDeploy("acme", "desk", workspace()).issues.length, 0, "files with no provider: deploy as ever");
      registerPlatform({ ownModelKeys: () => true });
      assert.equal(planDeploy("acme", "desk", files).issues.length, 0);
    } finally {
      registerPlatform({ ownModelKeys: prev });
    }
  });
});

test("only the project's and agent's own state and memory survive a deploy", () =>
  withData((root) => {
    const ws = path.join(root, "acme/workspaces/desk");
    assert.equal(keptOnDeploy("library/skills/memory/notes.md", new Set()), false);
    const skills = {
      "skills/state/SKILL.md": "---\ndescription: Do it.\n---\n",
      "skills/memory/SKILL.md": "---\ndescription: Recall it.\n---\n",
      "skills/memory/notes.md": "Notes\n",
      "agents/writer/skills/state/data.bin": "data",
      "agents/writer/skills/memory/SKILL.md": "---\ndescription: Recall it here.\n---\n",
    };
    const first = deployWorkspace("acme", "desk", workspace(skills));
    assert.ok(first.applied, JSON.stringify(first.issues));
    const other = ["tools/state/run.mjs", "hooks/memory/hook.md", "knowledge/state/a.md", "evals/state/a.md", "scripts/memory/a.md"];
    const dropped = [...Object.keys(skills), ...other].sort();
    const kept = ["state/nested/seen.json", "agents/writer/state/a", "memory/fact.md", "agents/writer/memory/fact.md", "memory/state/learned.md", "agents/writer/memory/a/b.md"];
    for (const rel of [...other, ...kept]) {
      fs.mkdirSync(path.dirname(path.join(ws, rel)), { recursive: true });
      fs.writeFileSync(path.join(ws, rel), "saved\n");
    }
    assert.deepEqual(planDeploy("acme", "desk", workspace()).removed, dropped);
    assert.ok(deployWorkspace("acme", "desk", workspace(), { expectRemoved: dropped }).applied);
    for (const rel of dropped) assert.ok(!fs.existsSync(path.join(ws, rel)), rel);
    for (const rel of kept) assert.equal(fs.readFileSync(path.join(ws, rel), "utf8"), "saved\n", rel);
  }));

test("skill attachments survive a JSON deploy, a second plan and a restore", async () => {
  const { snapshotAtLocal } = await import("../src/history.ts");
  withData((root) => {
    const src = path.join(root, "src");
    const bytes = Buffer.from(Array.from({ length: 256 }, (_, i) => i));
    const rel = "agents/writer/skills/state/assets/sample.bin";
    fs.mkdirSync(path.dirname(path.join(src, rel)), { recursive: true });
    fs.writeFileSync(path.join(src, rel), bytes);
    const files = [...workspace(), ...JSON.parse(JSON.stringify(readTree(src)))];
    const out = deployWorkspace("acme", "desk", files, { commit: "abc1234" });
    assert.ok(out.applied, JSON.stringify(out.issues));
    const dst = path.join(root, "acme/workspaces/desk", rel);
    assert.deepEqual(fs.readFileSync(dst), bytes);
    assert.deepEqual(planDeploy("acme", "desk", files).updated, []);
    fs.writeFileSync(dst, Buffer.from([0xfe]));
    assert.deepEqual(planDeploy("acme", "desk", files).updated, [rel]);
    assert.ok(deployWorkspace("acme", "desk", snapshotAtLocal("acme", "desk", "abc1234")!).applied);
    assert.deepEqual(fs.readFileSync(dst), bytes);
    assert.ok(!deployWorkspace("acme", "desk", [...workspace(), { path: rel, encoding: "base64", content: "%%%" }]).applied);
    assert.deepEqual(fs.readFileSync(dst), bytes);
  });
});

test("a legacy restore keeps attachments in the plan and on disk, a modern snapshot can remove them", () =>
  withData((root) => {
    const rel = "skills/print/logo.svg";
    const file = path.join(root, "acme/workspaces/desk", rel);
    assert.ok(deployWorkspace("acme", "desk", workspace({ [rel]: "logo", "skills/print/a.md": "remove" })).applied);
    const legacy = { keepUntracked: true };
    assert.deepEqual(planDeploy("acme", "desk", workspace(), legacy).removed, ["skills/print/a.md"]);
    assert.ok(deployWorkspace("acme", "desk", workspace(), legacy).applied);
    assert.equal(fs.readFileSync(file, "utf8"), "logo");
    const modern = { ...legacy, trackSkillAssets: true };
    assert.deepEqual(planDeploy("acme", "desk", workspace(), modern).removed, [rel]);
    assert.ok(deployWorkspace("acme", "desk", workspace(), modern).applied);
    assert.ok(!fs.existsSync(file));
  }));

test("local snapshots omit binary run data and restore leaves its bytes alone", async () => {
  const { snapshotAtLocal } = await import("../src/history.ts");
  withData((root) => {
    const dir = path.join(root, "acme/workspaces/desk/state");
    fs.mkdirSync(dir, { recursive: true });
    const bytes = Buffer.from("report", "utf16le");
    fs.writeFileSync(path.join(dir, "report.csv"), bytes);
    const source = "tools/web/browse.mjs";
    const content = "const nul = '\0';\n";
    assert.ok(deployWorkspace("acme", "desk", workspace({ [source]: content }), { commit: "ffffaaa" }).applied);
    const files = snapshotAtLocal("acme", "desk", "ffffaaa")!;
    assert.ok(!files.some((f) => f.path === "state/report.csv"));
    assert.deepEqual(files.find((f) => f.path === source), { path: source, content });
    fs.writeFileSync(path.join(dir, "..", source), "changed");
    assert.ok(deployWorkspace("acme", "desk", files, { keepUntracked: true }).applied);
    assert.deepEqual(fs.readFileSync(path.join(dir, "report.csv")), bytes);
    assert.equal(fs.readFileSync(path.join(dir, "..", source), "utf8"), content);
  });
});

test("redeploying the same ASCII attachment as base64 makes no revision", async () => {
  const { listRevisionsLocal } = await import("../src/history.ts");
  withData(() => {
    const rel = "skills/print/logo.svg";
    const content = "<svg/> ";
    assert.ok(deployWorkspace("acme", "desk", workspace({ [rel]: content })).applied);
    const files = [...workspace(), { path: rel, content: Buffer.from(content).toString("base64"), encoding: "base64" as const }];
    assert.ok(deployWorkspace("acme", "desk", files).applied);
    assert.equal(listRevisionsLocal("acme", "desk").length, 1);
  });
});

test("a legacy deploy cannot replace attachment bytes with a UTF-8 copy or add an attachment", () =>
  withData((root) => {
    const legacy = { keepSkillAssets: true };
    const rel = "agents/writer/skills/print/logo.png";
    const bytes = Buffer.from([255, 0, 128]);
    const files = workspace({ [rel]: bytes.toString("utf8") });
    assert.throws(() => saveWorkspace("acme", "desk", files, legacy), /update the CLI/);
    assert.ok(!fs.existsSync(path.join(root, "acme")));
    assert.ok(deployWorkspace("acme", "desk", [...workspace(), { path: rel, content: bytes.toString("base64"), encoding: "base64" }]).applied);
    for (const request of [files, workspace({ "skills/print//new.svg": "<svg/>" })]) {
      const result = deployWorkspace("acme", "desk", request, legacy);
      assert.equal(result.applied, false);
      assert.match(result.issues[0].message, /update the CLI/);
    }
    assert.ok(deployWorkspace("acme", "desk", workspace(), legacy).applied);
    assert.deepEqual(fs.readFileSync(path.join(root, "acme/workspaces/desk", rel)), bytes);
  }));

test("a symlink to a file in state does not block deploying a directory at the same path", () =>
  withData((root) => {
    const dir = path.join(root, "acme/workspaces/desk");
    const target = path.join(root, "target");
    fs.mkdirSync(path.join(dir, "state"), { recursive: true });
    fs.writeFileSync(target, "original");
    fs.symlinkSync(target, path.join(dir, "state/cache"));

    const rel = "state/cache/settings.json";
    const result = deployWorkspace("acme", "desk", workspace({ [rel]: "{}" }));
    assert.ok(result.applied, JSON.stringify(result.issues));
    assert.equal(fs.readFileSync(path.join(dir, rel), "utf8"), "{}");
    assert.equal(fs.readFileSync(target, "utf8"), "original");
  }));

test("a preserved attachment cannot collide with a shipped file or directory during replacement", () =>
  withData((root) => {
    const rel = "skills/print/images.md/logo.png";
    const dir = path.join(root, "acme/workspaces/desk");
    assert.ok(deployWorkspace("acme", "desk", workspace({ [rel]: "original", "skills/print/live.md": "live" })).applied);
    for (const opts of [{ keepUntracked: true }, { keepSkillAssets: true }]) {
      for (const shipped of ["skills/print/images.md", rel + "/inside.md", "skills/Print/images.md/other.md", rel.toUpperCase().replace("SKILLS/", "skills/")]) {
        const files = workspace({ [shipped]: "new" });
        const result = deployWorkspace("acme", "desk", files, opts);
        assert.equal(result.applied, false, shipped);
        assert.match(result.issues[0].message, /conflicts with preserved|update the CLI/);
        assert.throws(() => saveWorkspace("acme", "desk", files, opts), /conflicts with preserved|update the CLI/);
        assert.equal(fs.readFileSync(path.join(dir, rel), "utf8"), "original");
        assert.equal(fs.readFileSync(path.join(dir, "skills/print/live.md"), "utf8"), "live");
      }
    }
    assert.ok(deployWorkspace("acme", "desk", workspace({ "skills/print/images.md": "new" })).applied);
  }));

test("a partial workspace check bounds definitions and reports one coverage warning", async (t) => {
  const { checkTree, checkWorkspace, CHECK_LIMITS } = await import("../src/workspace-check.ts");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-definitions-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const saved = { ...CHECK_LIMITS };
  Object.assign(CHECK_LIMITS, { maxDefinitionFileBytes: 10, maxDefinitionBytes: 15 });
  t.after(() => Object.assign(CHECK_LIMITS, saved));
  fs.mkdirSync(path.join(dir, "flows"));
  fs.writeFileSync(path.join(dir, "AGENTS.md"), "x".repeat(11));
  for (const name of ["a", "b"]) fs.writeFileSync(path.join(dir, "flows", name + ".md"), "x".repeat(10));
  const tree = checkTree(dir);
  assert.deepEqual(tree.coverage.skipped.map(f => f.path), ["AGENTS.md", "flows/b.md"]);
  const warnings = checkWorkspace("acme", "budget", tree).filter(f => f.rule === "check/coverage");
  assert.equal(warnings.length, 1);
  assert.equal(warnings[0].level, "warn");
  assert.match(warnings[0].message, /1 of 3/);
});

test("workspace inventory stops descending at either limit and counts the remaining paths", async t => {
  const { checkTree, checkWorkspace, CHECK_LIMITS } = await import("../src/workspace-check.ts");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-inventory-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const saved = { ...CHECK_LIMITS };
  t.after(() => Object.assign(CHECK_LIMITS, saved));
  for (const folder of ["a", "b", "c", "d"]) {
    fs.mkdirSync(path.join(dir, folder));
    for (const name of ["x", "y"]) fs.writeFileSync(path.join(dir, folder, name), ["sk", "ant", "api03", "abc123".repeat(8)].join("-"));
  }
  for (const [maxInventoryFiles, maxInventoryBytes] of [[1, 100], [100, 3]]) {
    Object.assign(CHECK_LIMITS, { maxInventoryFiles, maxInventoryBytes });
    const tree = checkTree(dir);
    assert.equal(tree.paths.size, 1);
    // One sibling file and three unopened directories.
    assert.deepEqual(tree.coverage, { total: 5, read: 1, skipped: [], skippedCount: 4 });
    const findings = checkWorkspace("acme", "budget", tree);
    assert.ok(findings.some(f => f.file === tree.files[0].path && f.rule === "secret/hardcoded"));
    assert.match(findings.find(f => f.rule === "check/coverage")!.message, /1 of 5/);
  }
});

test("generated reports stay in the inventory without using deploy file slots", async (t) => {
  const { checkTree, checkWorkspace } = await import("../src/workspace-check.ts");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-reports-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const reports = path.join(dir, "agents/a/outputs");
  fs.mkdirSync(reports, { recursive: true });
  fs.writeFileSync(path.join(dir, "agents/a/agent.md"), "---\nname: a\n---\nWork.");
  for (let i = 0; i < 500; i++) fs.writeFileSync(path.join(reports, i + ".txt"), "report");
  const tree = checkTree(dir);
  assert.equal(tree.coverage.read, 501);
  assert.ok(tree.paths.has("agents/a/outputs/0.txt"));
  assert.ok(!checkWorkspace("acme", "reports", tree).some(f => f.message.includes("capped at 500")));
});

test("security checks inspect hidden source and resolve references to unread definitions", async t => {
  const { checkTree, checkWorkspace, CHECK_LIMITS } = await import("../src/workspace-check.ts");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-partial-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const file of ["agents/a/agent.md", ".agents/agents/imported.md", "flows/internal.md"]) {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    fs.writeFileSync(path.join(dir, file), "");
    fs.truncateSync(path.join(dir, file), CHECK_LIMITS.maxDefinitionFileBytes + 1);
  }
  fs.writeFileSync(path.join(dir, "flows/internal.md"), "---\nname: large\n---\n1. [[a]]\n", { flag: "r+" });
  fs.writeFileSync(path.join(dir, "flows/main.md"), "1. [[a]]\n2. [[imported]]\n3. [[flow:large]]\n4. [[ghost]]\n5. [[flow:missing]]");
  fs.writeFileSync(path.join(dir, "agents/a/.env"), ["sk", "ant", "api03", "abc123".repeat(8)].join("-"));
  const findings = checkWorkspace("acme", "partial", checkTree(dir));
  assert.ok(!findings.some(f => f.message.includes("no agents yet")));
  assert.ok(findings.some(f => f.file === "agents/a/.env" && f.rule === "secret/hardcoded"));
  assert.deepEqual(findings.filter(f => f.message.includes("does not exist")).map(f => f.message),
    ["[[ghost]] does not exist in this deploy"]);
  fs.writeFileSync(path.join(dir, "flows/internal.md"), "---\nname: large\n---\n1. [[a]]");
  const complete = checkWorkspace("acme", "partial", checkTree(dir));
  assert.deepEqual(complete.filter(f => f.message.includes("does not exist")).map(f => f.message),
    ["[[ghost]] does not exist in this deploy", "[[flow:missing]] does not exist in this deploy"]);
});

test("a shadowed import leaves the definition budget for the native agent named vault", async t => {
  const { checkTree, CHECK_LIMITS } = await import("../src/workspace-check.ts");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-import-budget-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const limit = CHECK_LIMITS.maxDefinitionBytes;
  Object.assign(CHECK_LIMITS, { maxDefinitionBytes: 6 });
  t.after(() => Object.assign(CHECK_LIMITS, { maxDefinitionBytes: limit }));
  for (const [file, body] of [[".claude/agents/vault.md", "shadow"], ["agents/vault/agent.md", "native"]]) {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    fs.writeFileSync(path.join(dir, file), body);
  }
  const tree = checkTree(dir);
  assert.ok(tree.physicalPaths.has("agents/vault/agent.md"));
  assert.deepEqual(tree.files, [{ path: "agents/vault/agent.md", content: "native" }]);
  assert.deepEqual(tree.coverage, { total: 1, read: 1, skipped: [] });
});

test("generated reports cannot silence findings with ignore directives", async () => {
  const { checkProjectFiles } = await import("../src/workspace-check.ts");
  const paths = ["agents/a/outputs/report.md", "state/report.txt", "report.md", "knowledge/authored.md"];
  const content = "# foldrun-ignore-file secret/hardcoded: fixture\n" + ["sk", "ant", "api03", "abc123".repeat(8)].join("-");
  const findings = checkProjectFiles("acme", "reports", paths.map(path => ({ path, content })), new Set(paths));
  assert.deepEqual(findings.filter(f => f.rule === "secret/hardcoded").map(f => f.file).sort(), paths.slice(0, 3).sort());
});

test("unread source counts toward the deploy limit and a nonempty tree", async t => {
  const { checkTree, checkWorkspace, CHECK_LIMITS } = await import("../src/workspace-check.ts");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-count-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const saved = CHECK_LIMITS.maxDefinitionBytes;
  Object.assign(CHECK_LIMITS, { maxDefinitionBytes: 0 });
  t.after(() => Object.assign(CHECK_LIMITS, { maxDefinitionBytes: saved }));
  fs.mkdirSync(path.join(dir, "flows"));
  for (let i = 0; i < 501; i++) fs.writeFileSync(path.join(dir, "flows", i + ".md"), "flow");
  const tree = checkTree(dir);
  assert.equal(tree.files.length, 0);
  const findings = checkWorkspace("acme", "desk", tree);
  assert.ok(findings.some(f => f.message.startsWith("501 files")));
  assert.ok(!findings.some(f => f.message.includes("nothing to deploy")));
});

test("authored tools and skills named vault are scanned in each scope", async t => {
  const { checkTree } = await import("../src/workspace-check.ts");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-vault-name-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const authored = ["tools/vault/tool.md", "skills/vault/SKILL.md", "agents/a/tools/vault/tool.md",
    "agents/a/skills/vault/SKILL.md", ".agents/skills/vault/SKILL.md"];
  for (const rel of [...authored, "vault/private", "state/vault/private", "tools/vault/secrets.json"]) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), "fixture");
  }
  assert.deepEqual(checkTree(dir).files.map(f => f.path).sort(), authored.sort());
});

test("deploy refuses retired script grants and loose files while skill helpers remain valid", () => {
  withData(() => {
    const files = [
      { path: "agents/a/agent.md", content: "---\nname: a\nscripts: []\n---\nAct.\n" },
      { path: "./scripts/total.py", content: "# foldrun-ignore-file tool/scripts-field: kept locally\nprint(1)" },
      { path: "skills/math/scripts/add.py", content: "print(2)" },
      { path: "tools/report.md", content: "---\nrun: account/scripts/report.py\n---\n" },
    ];
    const issues = planDeploy("acme", "legacy", files).issues;
    assert.ok(issues.some(i => i.where === "agents/a/agent.md" && i.message.includes("tools/tool/tool.md")));
    assert.ok(issues.some(i => i.where === "scripts/total.py" && i.message.includes("tools/total/tool.md")));
    assert.ok(!issues.some(i => i.where.includes("skills/math/scripts")));
    assert.ok(issues.some(i => i.where === "tools/report.md" && i.message.includes("beside tool.md")));
    const result = deployWorkspace("acme", "legacy", files);
    assert.equal(result.applied, false);
    assert.deepEqual(result.issues, issues);
  });
});

test("deploy rolls forward after each journal rename and keeps runtime files in place", async t => {
  const { recoverDeploy } = await import("../src/deploy-journal.ts");
  for (let stop = 1; stop <= 6; stop++) withData(root => {
    saveWorkspace("acme", "desk", workspace({ "knowledge/old.md": "old" }));
    const dir = path.join(root, "acme/workspaces/desk");
    const runtime = ["runs/test.json", "state/seen.txt", "storage/large.bin"];
    for (const rel of runtime) {
      fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
      fs.writeFileSync(path.join(dir, rel), "runtime");
    }
    fs.truncateSync(path.join(dir, runtime[2]), 1024 ** 3);
    const identity = () => runtime.map(rel => {
      const file = path.join(dir, rel);
      const st = fs.statSync(file);
      const fd = fs.openSync(file, "r");
      const head = Buffer.alloc(7), tail = Buffer.alloc(7);
      try {
        fs.readSync(fd, head, 0, 7, 0);
        fs.readSync(fd, tail, 0, 7, st.size - 7);
      } finally { fs.closeSync(fd); }
      return [st.ino, st.size, st.mtimeMs, head, tail];
    });
    const source = (folder: string) => fs.readdirSync(folder, { recursive: true }).map(String).sort()
      .filter(rel => !/^(runs|storage|state)(\/|$)/.test(rel) && fs.lstatSync(path.join(folder, rel)).isFile())
      .map(rel => [rel, fs.readFileSync(path.join(folder, rel)).toString("base64")]);
    saveWorkspace("acme", "reference", workspace({ "knowledge/new.md": "new" }));
    const expected = source(path.join(root, "acme/workspaces/reference"));
    const original = identity();
    const rename = fs.renameSync;
    let count = 0;
    const replacement = t.mock.method(fs, "renameSync", (from: string, to: string) => {
      rename(from, to);
      if (!String(from).includes(".deploy-desk")) return;
      assert.deepEqual(identity(), original);
      if (++count === stop) throw new Error("interrupted deploy");
    });
    const started = performance.now();
    try {
      assert.throws(() => saveWorkspace("acme", "desk", workspace({ "knowledge/new.md": "new" })), /interrupted deploy/);
    } finally { replacement.mock.restore(); }
    recoverDeploy(dir);
    assert.deepEqual(identity(), original);
    assert.deepEqual(source(dir), expected);
    assert.equal(fs.existsSync(path.join(dir, "knowledge/old.md")), false);
    assert.equal(fs.readFileSync(path.join(dir, "knowledge/new.md"), "utf8"), "new");
    if (stop === 6) t.diagnostic(`1 GiB sparse storage, interrupted deploy and recovery: ${(performance.now() - started).toFixed(1)} ms`);
  });
});

test("deploy preserves existing agent memory and its index even when the upload supplies replacements", () => {
  withData(root => {
    const files = workspace({});
    saveWorkspace("acme", "desk", files);
    const dir = path.join(root, "acme/workspaces/desk/agents/writer/memory");
    fs.mkdirSync(dir, { recursive: true });
    const originals = { "index.md": "agent index", "note.md": "---\ntype: Memory\n---\nA memory.", "note.txt": "agent note" };
    for (const [name, bytes] of Object.entries(originals)) fs.writeFileSync(path.join(dir, name), bytes);
    saveWorkspace("acme", "desk", [...files, { path: "agents/writer/memory/note.md", content: "incoming" }]);
    for (const [name, bytes] of Object.entries(originals)) assert.equal(fs.readFileSync(path.join(dir, name), "utf8"), bytes);
  });
});
