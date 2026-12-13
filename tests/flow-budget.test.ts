// budget: on a flow — the most one run may spend. A literal in frontmatter,
// checked between groups, stamped on the record.
//
//   node --test tests/flow-budget.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { startFlowRun, waitForRun } from "../src/runner.ts";
import { decideApproval } from "../src/approvals.ts";
import { parseFlow, listAgents, readRun, type FlowStep } from "../src/store.ts";

async function withStubbedRun(
  agents: Record<string, string>,
  flowFile: string,
  body: (run: NonNullable<Awaited<ReturnType<typeof waitForRun>>["run"]>) => void | Promise<void>,
  /** Extra frontmatter lines per agent — `budget: 0.5` and the like. */
  agentFront: Record<string, string> = {},
) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-budget-"));
  const prevData = process.env.FOLDRUN_DATA;
  const prevStub = process.env.FOLDRUN_STUB_STEP;
  process.env.FOLDRUN_DATA = root;
  process.env.FOLDRUN_STUB_STEP = "1";
  try {
    const ws = path.join(root, "acme/workspaces/desk");
    for (const [name, stub] of Object.entries(agents)) {
      const dir = path.join(ws, "agents", name);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, "agent.md"), `---\nname: ${name}\ndescription: stub\n${agentFront[name] ? agentFront[name] + "\n" : ""}---\n\nStub.\n`);
      fs.writeFileSync(path.join(dir, "stub.md"), stub);
    }
    fs.mkdirSync(path.join(ws, "flows"), { recursive: true });
    fs.writeFileSync(path.join(ws, "flows", "capped.md"), flowFile);
    fs.writeFileSync(path.join(ws, "AGENTS.md"), "---\nname: desk\n---\n");
    const flow = parseFlow("capped.md", flowFile);
    const run = startFlowRun("acme", "desk", flow.steps as FlowStep[], flow.name);
    const { run: finished } = await waitForRun("acme", "desk", run.id, 30_000);
    assert.ok(finished);
    await body(finished);
  } finally {
    if (prevData === undefined) delete process.env.FOLDRUN_DATA;
    else process.env.FOLDRUN_DATA = prevData;
    if (prevStub === undefined) delete process.env.FOLDRUN_STUB_STEP;
    else process.env.FOLDRUN_STUB_STEP = prevStub;
    fs.rmSync(root, { recursive: true, force: true });
  }
}

test("budget: parses as a positive number, else null", () => {
  assert.equal(parseFlow("f.md", "---\nname: f\nbudget: 2.5\n---\n1. [[a]] — x\n").budget, 2.5);
  assert.equal(parseFlow("f.md", "---\nname: f\nbudget: lots\n---\n1. [[a]] — x\n").budget, null);
  assert.equal(parseFlow("f.md", "1. [[a]] — x\n").budget, null);
});

test("the group that crosses the cap finishes, and the next one waits at a budget gate (FOL-669)", () =>
  withStubbedRun(
    { a: "cost: 0.60\nfirst", b: "cost: 0.60\nsecond", c: "third" },
    "---\nname: capped\nbudget: 1\n---\n1. [[a]] — one\n2. [[b]] — two\n3. [[c]] — three\n",
    async (run) => {
      // waitForRun returns at the gate: the run is paused, not failed.
      assert.equal(run.budgetUsd, 1);
      assert.equal(run.status, "awaiting-approval");
      const [a, b, c] = run.steps;
      assert.equal(a.status, "completed");
      assert.equal(b.status, "completed");
      assert.equal(c.status, "awaiting-approval");
      assert.ok(c.budgetGate);
      // Its answers are tested in run-budget-gate.test.ts; stop it here.
      await decideApproval("acme", "desk", run.id, { decision: "reject", gate: c.budgetGate!.id, by: "by a test" });
      for (let i = 0; i < 100 && readRun("acme", "desk", run.id)?.status !== "failed"; i++) await new Promise((r) => setTimeout(r, 100));
      assert.equal(readRun("acme", "desk", run.id)?.status, "failed");
    },
  ));

test("under the cap, nothing changes", () =>
  withStubbedRun(
    { a: "cost: 0.10\nfirst", b: "cost: 0.10\nsecond" },
    "---\nname: capped\nbudget: 1\n---\n1. [[a]] — one\n2. [[b]] — two\n",
    (run) => {
      assert.equal(run.status, "completed");
      assert.equal(run.budgetUsd, 1);
    },
  ));

test("no budget: the record says so and the run is unbounded", () =>
  withStubbedRun(
    { a: "cost: 9\nfirst", b: "cost: 9\nsecond" },
    "---\nname: capped\n---\n1. [[a]] — one\n2. [[b]] — two\n",
    (run) => {
      assert.equal(run.status, "completed");
      assert.equal(run.budgetUsd, null);
    },
  ));

test("an agent's own budget: is per run — its next step in the same run is refused when it has spent the cap", () =>
  withStubbedRun(
    { a: "cost: 0.60\nfirst", b: "cost: 0.10\nsecond" },
    "---\nname: capped\n---\n1. [[a]] — one\n2. [[b]] — two\n3. [[a]] — again\n",
    (run) => {
      assert.equal(run.budgetUsd, null, "the flow itself set no cap");
      const [one, two, again] = run.steps;
      assert.equal(one.status, "completed");
      assert.equal(two.status, "completed", "another agent is not bound by a's cap");
      assert.equal(again.status, "failed");
      assert.equal(again.attempts ?? 0, 0, "it was never started");
      assert.match(again.events.at(-1)!.text, /over budget — nothing left to spend before this agent \(budget: on the a agent\)/);
      assert.equal(run.status, "failed");
    },
    { a: "budget: 0.5" },
  ));

test("an agent's budget: is shared across its fan-out copies, not handed whole to each", () =>
  withStubbedRun(
    { maker: "one\ntwo\nthree\nfour", a: "cost: 0.25\nhandled" },
    "---\nname: capped\n---\n1. [[maker]] — list\n2. [[a]] — one\n   each: lines\n",
    (run) => {
      assert.equal(run.status, "completed");
      const copies = run.steps.filter((s) => s.item);
      assert.equal(copies.length, 4);
      // Four copies launched together under a $1 cap: $0.25 each, never $1
      // each — the shares sum to the cap however many copies fan out. (The
      // stub finishes at once, so each later copy also sees the $0.25 the
      // earlier ones spent: still $0.25.)
      for (const c of copies) {
        const line = c.events.find((e) => e.text.startsWith("stub call"))!.text;
        assert.match(line, /\(ceiling \$0\.25\)/);
      }
    },
    { a: "budget: 1" },
  ));

test("an agent's budget: written with a period is not a cap — the lint names it, the run ignores it", () =>
  withStubbedRun(
    { a: "cost: 0.60\nfirst" },
    "---\nname: capped\n---\n1. [[a]] — one\n2. [[a]] — again\n",
    (run) => {
      assert.equal(run.status, "completed");
      const a = listAgents("acme", "desk").find((x) => x.name === "a")!;
      assert.equal(a.budget, null);
      assert.match(a.budgetProblem!, /per run/);
    },
    { a: "budget: 0.5/day" },
  ));
