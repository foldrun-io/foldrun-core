// A run's budget pauses and asks (FOL-669): a checkpoint before each group,
// one gate per group, answered by naming it — continue once, continue with
// more, or stop. Never a share per step, never a stop mid-turn.
//
//   node --test tests/run-budget-gate.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseEval, runEval } from "../src/evals.ts";
import { startFlowRun, adoptBudgetAnswers } from "../src/runner.ts";
import { decideApproval } from "../src/approvals.ts";
import { parseFlow, readRun, runFilePath, readRunStamped, writeRun, writeRunIfUnchanged, runFailure, type FlowStep, type RunRecord } from "../src/store.ts";
import { showClaimedBudgetAnswers, applyBudgetAnswer, claimBudgetAnswer, layBudgetAnswer, recoverBudgetAnswers, CLAIM_RECOVER_AFTER_MS } from "../src/budget-answer.ts";
import { raisedBudget, effectiveBudget, budgetAmountProblem, budgetTokenSpend, budgetReached } from "../src/run-budget.ts";

const T = "acme";
const W = "desk";

async function until(pred: (r: RunRecord) => boolean, id: string, ms = 30_000): Promise<RunRecord> {
  const deadline = Date.now() + ms;
  for (;;) {
    const r = readRun(T, W, id);
    if (r && pred(r)) return r;
    if (Date.now() > deadline) throw new Error(`timed out; last status ${r?.status}: ${JSON.stringify(r?.steps.map((s) => [s.agent, s.status]))}`);
    await new Promise((res) => setTimeout(res, 100));
  }
}
const parked = (r: RunRecord) => r.status === "awaiting-approval" && r.steps.some((s) => s.status === "awaiting-approval");
const done = (r: RunRecord) => r.finishedAt != null && r.status !== "running" && r.status !== "awaiting-approval";

async function withDesk(
  agents: Record<string, string>,
  flowFile: string,
  body: (start: (opts?: { startedBy?: string; budget?: number | null }) => RunRecord) => Promise<void>,
  agentFront: Record<string, string> = {},
) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-run-budget-"));
  const prevData = process.env.FOLDRUN_DATA;
  const prevStub = process.env.FOLDRUN_STUB_STEP;
  process.env.FOLDRUN_DATA = root;
  process.env.FOLDRUN_STUB_STEP = "1";
  try {
    const ws = path.join(root, T, "workspaces", W);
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
    await body((opts = {}) => startFlowRun(T, W, flow.steps as FlowStep[], flow.name, null, [], null, opts.startedBy ?? null, {}, opts.budget));
  } finally {
    if (prevData === undefined) delete process.env.FOLDRUN_DATA;
    else process.env.FOLDRUN_DATA = prevData;
    if (prevStub === undefined) delete process.env.FOLDRUN_STUB_STEP;
    else process.env.FOLDRUN_STUB_STEP = prevStub;
    fs.rmSync(root, { recursive: true, force: true });
  }
}

const THREE = "---\nname: capped\nbudget: 1\n---\n1. [[a]] — one\n2. [[b]] — two\n3. [[c]] — three\n";
const COSTS = { a: "cost: 0.60\nfirst", b: "cost: 0.60\nsecond", c: "cost: 0.10\nthird" };

test("crossing the budget pauses the run before the next group instead of failing it", () =>
  withDesk(COSTS, THREE, async (start) => {
    const run = start();
    const r = await until(parked, run.id);
    const [a, b, c] = r.steps;
    assert.equal(a.status, "completed");
    assert.equal(b.status, "completed", "the group that crossed it finished — nothing is cut");
    assert.equal(c.status, "awaiting-approval");
    assert.ok(c.budgetGate, "the gate is the budget's");
    assert.equal(c.budgetGate!.spentUsd, 1.2);
    assert.equal(c.budgetGate!.ceilingUsd, 1);
    assert.equal(c.budgetGate!.steps, 1);
    assert.equal(c.approvedAt, undefined);
    assert.match(c.events.at(-1)!.text, /^paused: the run has spent \$1\.20 of its \$1\.00 budget/);
    assert.equal(r.budgetFrom, "flow");
    // Stop it so the in-process driver ends.
    await decideApproval(T, W, run.id, { decision: "reject", gate: c.budgetGate!.id, by: "by a human" });
    await until(done, run.id);
  }));

test("stop: the held steps are skipped, the run fails with kind budget, nothing is rescued", () =>
  withDesk(
    { ...COSTS, fixer: "fixed it" },
    "---\nname: capped\nbudget: 1\n---\n1. [[a]] — one\n2. [[b]] — two\n3. [[c]] — three\n   on-fail: [[fixer]]\n",
    async (start) => {
      const run = start();
      const r = await until(parked, run.id);
      const gate = r.steps[2].budgetGate!;
      await decideApproval(T, W, run.id, { decision: "reject", gate: gate.id, by: "by a human", who: "ana@example.com" });
      const end = await until(done, run.id);
      assert.equal(end.status, "failed");
      assert.equal(end.steps[2].status, "skipped");
      assert.equal(end.steps[2].skipReason, "stopped at the budget gate");
      assert.ok(!end.steps.some((s) => s.agent === "fixer"), "a stop is not a failure to rescue");
      assert.equal(end.budgetStop?.by, "ana@example.com");
      const why = runFailure(end)!;
      assert.equal(why.kind, "budget");
      assert.match(why.reason, /^over budget — \$1\.20 spent of the run's \$1\.00 budget; stopped at the budget gate by a human/);
    },
  ));

test("continue with more: the budget becomes what was spent plus the raise, and the run finishes", () =>
  withDesk(COSTS, THREE, async (start) => {
    const run = start();
    const r = await until(parked, run.id);
    const gate = r.steps[2].budgetGate!;
    await decideApproval(T, W, run.id, { decision: "approve", gate: gate.id, raise: 2, by: "by a human" });
    const end = await until(done, run.id);
    assert.equal(end.status, "completed");
    assert.equal(end.steps[2].status, "completed");
    assert.equal(end.budgetUsd, 3.2, "max(spent $1.20, budget $1) + $2");
    assert.equal(end.steps[2].budgetGate!.raisedTo, 3.2);
    assert.ok(end.steps[2].budgetGate!.answeredAt);
  }));

test("continue once: this group runs, and the next group asks again with a new gate; a stale answer is refused", () =>
  withDesk(
    { ...COSTS, d: "fourth" },
    "---\nname: capped\nbudget: 1\n---\n1. [[a]] — one\n2. [[b]] — two\n3. [[c]] — three\n4. [[d]] — four\n",
    async (start) => {
      const run = start();
      const first = (await until(parked, run.id)).steps[2].budgetGate!;
      await decideApproval(T, W, run.id, { decision: "approve", gate: first.id, by: "by a human" });
      const again = await until((r) => parked(r) && r.steps[3].status === "awaiting-approval", run.id);
      assert.equal(again.steps[2].status, "completed");
      const second = again.steps[3].budgetGate!;
      assert.notEqual(second.id, first.id);
      assert.equal(second.ceilingUsd, 1, "once leaves the budget as it was");
      assert.equal(second.spentUsd, 1.3);
      await assert.rejects(
        decideApproval(T, W, run.id, { decision: "approve", gate: first.id, by: "by a human" }),
        (err: { status?: number }) => err.status === 409,
        "an answer to the first gate does not open the second",
      );
      await decideApproval(T, W, run.id, { decision: "reject", gate: second.id, by: "by a human" });
      await until(done, run.id);
    },
  ));

test("a budget gate is answered only by naming it; a plain approve or an emailed-link style decision does not release it", () =>
  withDesk(COSTS, THREE, async (start) => {
    const run = start();
    const r = await until(parked, run.id);
    await assert.rejects(decideApproval(T, W, run.id, { decision: "approve", by: "by a human" }), (err: { status?: number; message?: string }) => err.status === 409 && /budget gate/.test(err.message ?? ""));
    await assert.rejects(decideApproval(T, W, run.id, { decision: "approve", step: 2, by: "by a human" }), (err: { status?: number }) => err.status === 409);
    await assert.rejects(decideApproval(T, W, run.id, { decision: "approve", gate: r.steps[2].budgetGate!.id, raise: 0, by: "by a human" }), (err: { status?: number }) => err.status === 400);
    await assert.rejects(decideApproval(T, W, run.id, { decision: "reject", gate: r.steps[2].budgetGate!.id, raise: 1, by: "by a human" }), (err: { status?: number }) => err.status === 400);
    assert.equal(readRun(T, W, run.id)!.steps[2].status, "awaiting-approval", "still waiting");
    await decideApproval(T, W, run.id, { decision: "reject", gate: r.steps[2].budgetGate!.id, by: "by a human" });
    await until(done, run.id);
  }));

test("a gated step over budget is asked twice — money first, then its own gate — and the starter may answer the money", () =>
  withDesk(
    COSTS,
    "---\nname: capped\nbudget: 1\n---\n1. [[a]] — one\n2. [[b]] — two\n3!. [[c]] — three\n",
    async (start) => {
      const run = start({ startedBy: "ana@example.com" });
      const r = await until(parked, run.id);
      const gate = r.steps[2].budgetGate!;
      assert.ok(gate, "the budget asks first");
      // The starter's own cap: no second person needed for the money.
      await decideApproval(T, W, run.id, { decision: "approve", gate: gate.id, by: "by a human", actor: { email: "ana@example.com", role: "admin" } });
      const next = await until((x) => parked(x) && x.steps[2].budgetGate?.answeredAt !== undefined, run.id);
      assert.equal(next.steps[2].status, "awaiting-approval", "then its own approval gate");
      assert.equal(next.steps[2].approvedAt, undefined, "answering the money did not approve the step");
      // The ordinary gate keeps its rule: the starter cannot approve it.
      await assert.rejects(
        decideApproval(T, W, run.id, { decision: "approve", by: "by a human", actor: { email: "ana@example.com", role: "admin" } }),
        (err: { status?: number }) => err.status === 403,
      );
      await decideApproval(T, W, run.id, { decision: "approve", by: "by a human", actor: { email: "bo@example.com", role: "admin" } });
      const end = await until(done, run.id);
      assert.equal(end.status, "completed");
    },
  ));

test("the run's budget gives no step a share: no step runs under a ceiling from the flow's budget", () =>
  withDesk(
    { a: "cost: 0.10\none", b: "cost: 0.10\ntwo" },
    "---\nname: capped\nbudget: 1\n---\n1. [[a]] — one\n1. [[b]] — two\n",
    async (start) => {
      const run = start();
      const end = await until(done, run.id);
      assert.equal(end.status, "completed");
      for (const s of end.steps) {
        const line = s.events.find((e) => e.text.startsWith("stub call"))!.text;
        assert.doesNotMatch(line, /ceiling/, `${s.agent} ran with a share of the run's budget: ${line}`);
      }
    },
  ));

test("a start can add a budget to a flow with no budget", () =>
  withDesk(COSTS, THREE.replace("budget: 1\n", ""), async (start) => {
    const capped = start({ budget: 0.5 });
    const r = await until(parked, capped.id);
    assert.equal(r.budgetFrom, "run");
    assert.equal(r.budgetAsked, 0.5);
    assert.equal(r.steps[1].status, "awaiting-approval", "a ($0.60) crossed $0.50: b waits");
    await decideApproval(T, W, capped.id, { decision: "reject", gate: r.steps[1].budgetGate!.id, by: "by a human" });
    await until(done, capped.id);
  }));

test("a start cannot remove or raise a flow budget", () =>
  withDesk(COSTS, THREE, async (start) => {
    for (const budget of [null, 1.01]) {
      assert.throws(() => start({ budget }), (err: Error & { status?: number }) =>
        err.status === 400 && /budget.*\$1\.00/.test(err.message));
    }
    const run = start({ budget: 0.5 });
    const held = await until(parked, run.id);
    assert.equal(held.budgetUsd, 0.5);
    await decideApproval(T, W, run.id, { decision: "reject", gate: held.steps[1].budgetGate!.id, by: "by a human" });
    await until(done, run.id);
  }));

test("a last group that crosses the budget finishes, and the run says it ended over", () =>
  withDesk(
    { a: "cost: 0.60\none", b: "cost: 0.60\ntwo" },
    "---\nname: capped\nbudget: 1\n---\n1. [[a]] — one\n2. [[b]] — two\n",
    async (start) => {
      const run = start();
      const end = await until(done, run.id);
      assert.equal(end.status, "completed");
      assert.ok(end.steps[1].events.some((e) => /^the run finished over its budget: \$1\.20 of \$1\.00/.test(e.text)));
    },
  ));

test("helpers: raise arithmetic in whole cents, amounts, the effective budget and the spend figure", () => {
  assert.equal(raisedBudget({ spentUsd: 1.2, ceilingUsd: 1 }, 2), 3.2);
  assert.equal(raisedBudget({ spentUsd: 0.5, ceilingUsd: 1 }, 1), 2, "from the budget when under it");
  assert.equal(budgetAmountProblem(0.001, "raise"), "raise is at least $0.01");
  assert.equal(budgetAmountProblem(2, "raise"), null);
  assert.equal(budgetAmountProblem(null, "budget", true), null);
  assert.match(budgetAmountProblem("2", "budget", true)!, /amount in USD/);
  assert.match(budgetAmountProblem(1e9, "budget")!, /at most/);
  const steps = [
    { budgetGate: { id: "g", at: "", steps: 1, spentUsd: 1, ceilingUsd: 1, answeredAt: "x", raisedTo: 4 } },
  ] as unknown as RunRecord["steps"];
  assert.equal(effectiveBudget({ budgetUsd: 1, steps }), 4, "a raise is never lost to an older copy");
  assert.equal(effectiveBudget({ budgetUsd: null, steps: [] }), null);
  // Spend never falls when a loop winds a step back, and a carried step spent elsewhere.
  assert.equal(
    budgetTokenSpend({ steps: [{ status: "pending", costUsd: 0.5, sideCostUsd: 0.1 }, { status: "completed", costUsd: 9, carriedFrom: "r" }] as unknown as RunRecord["steps"] }),
    0.6,
  );
});

test("a carried step's raise is another run's answer: it never lifts a re-run's budget", () => {
  const gate = { id: "bg-old", at: "t", spentUsd: 1, ceilingUsd: 1, steps: 1, answeredAt: "t", raisedTo: 50 };
  const steps = [{ agent: "a", instruction: "", group: 1, optional: false, status: "completed", events: [], carriedFrom: "run-src", budgetGate: gate }] as unknown as RunRecord["steps"];
  assert.equal(effectiveBudget({ budgetUsd: 2, steps }), 2);
  assert.equal(effectiveBudget({ budgetUsd: 2, steps: steps.map((s) => ({ ...s, carriedFrom: undefined })) }), 50);
});

test("a save while the gate is open keeps an answer that landed meanwhile, for that gate only", () => {
  const open = { id: "bg-1", at: "t", spentUsd: 3, ceilingUsd: 2, steps: 1 };
  const mem = { budgetUsd: 2, approveBy: "x", steps: [{ status: "awaiting-approval", events: [], budgetGate: open }] } as unknown as RunRecord;
  const other = { budgetUsd: 2, steps: [{ status: "pending", events: [], budgetGate: { ...open, id: "bg-0", answeredAt: "t", raisedTo: 9 } }] } as unknown as RunRecord;
  adoptBudgetAnswers(mem, other);
  assert.equal(mem.steps[0].status, "awaiting-approval", "another gate's answer is not this gate's");
  const raised = { budgetUsd: 4, steps: [{ status: "pending", events: [{ t: "t", type: "info", text: "continued" }], budgetGate: { ...open, answeredAt: "t", raisedTo: 4 } }] } as unknown as RunRecord;
  adoptBudgetAnswers(mem, raised);
  assert.equal(mem.steps[0].status, "pending");
  assert.equal(mem.budgetUsd, 4);
  assert.equal(mem.approveBy, null);
  const mem2 = { budgetUsd: 2, steps: [{ status: "awaiting-approval", events: [], budgetGate: open }] } as unknown as RunRecord;
  adoptBudgetAnswers(mem2, { budgetStop: { at: "t", by: "ana", spentUsd: 3, ceilingUsd: 2 }, steps: [{ status: "skipped", skipReason: "stopped at the budget gate", events: [], budgetGate: { ...open, by: "ana" } }] } as unknown as RunRecord);
  assert.equal(mem2.steps[0].status, "skipped");
  assert.equal(mem2.budgetStop?.by, "ana");
});

test("people see the budget in credits at the console's rate; unset, in dollars (owner, 3 Dec 2026)", async () => {
  const { formatMoney } = await import("../src/credits.ts");
  const { budgetPauseText, budgetStopText, creditsRate } = await import("../src/run-budget.ts");
  const { registerPlatform, platform } = await import("../src/platform.ts");
  assert.equal(formatMoney(2.4, null), "$2.40");
  assert.equal(formatMoney(2.4, 100), "240 credits");
  assert.equal(formatMoney(12.345, 1000), "12,345 credits");
  assert.equal(formatMoney(0.01, 100), "1 credit");
  const prev = platform.creditsPerUsd;
  try {
    registerPlatform({ creditsPerUsd: () => null });
    assert.equal(creditsRate(), null);
    assert.match(budgetPauseText(2.4, 2, 1), /spent \$2\.40 of its \$2\.00 budget/);
    registerPlatform({ creditsPerUsd: () => 100 });
    assert.match(budgetPauseText(2.4, 2, 1), /spent 240 credits of its 200 credits budget/);
    assert.match(budgetStopText(2.4, 2, "by ana"), /^over budget — 240 credits spent of the run's 200 credits budget; stopped at the budget gate by ana/);
  } finally {
    registerPlatform({ creditsPerUsd: prev });
  }
});

// Codex round 4 (FOL-669): one answer per gate, whatever the record says.
test("a gate answered once refuses a second answer even when an older copy of the record shows it open", () =>
  withDesk(COSTS, THREE, async (start) => {
    const run = start();
    const before = await until(parked, run.id);
    const gate = before.steps[2].budgetGate!;
    await decideApproval(T, W, run.id, { decision: "reject", gate: gate.id, by: "by a human" });
    await until(done, run.id);
    // A copy read before the stop is written back (a worker's save, an
    // expiry sweep's write): the record shows the gate open again.
    fs.writeFileSync(runFilePath(T, W, before.id), JSON.stringify(before));
    await assert.rejects(
      decideApproval(T, W, run.id, { decision: "approve", gate: gate.id, raise: 5, by: "by a human" }),
      (e: { status?: number }) => e.status === 409,
      "the stop the person was told about stands",
    );
    assert.equal(readRun(T, W, run.id)!.budgetUsd, 1, "no raise was laid on");
  }));

test("a claimed answer the record lost is laid on when the run is picked up", () =>
  withDesk(COSTS, THREE, async () => {
    const at = new Date().toISOString();
    const rec = {
      id: "run-claim-1",
      flow: "capped",
      status: "awaiting-approval",
      budgetUsd: 1,
      approveBy: at,
      steps: [
        { agent: "a", instruction: "one", status: "completed", costUsd: 1.2, events: [] },
        { agent: "c", instruction: "three", status: "awaiting-approval", events: [], budgetGate: { id: "bg-claim", at, spentUsd: 1.2, ceilingUsd: 1, steps: 1 } },
      ],
    } as unknown as RunRecord;
    writeRun(T, W, rec);
    assert.equal(await showClaimedBudgetAnswers(T, W, rec), false, "nothing claimed, nothing laid on");
    const won = await claimBudgetAnswer(T, W, rec.id, { gate: "bg-claim", id: "ba-1", decision: "reject", who: "ana@example.com", byText: "by a human", at });
    assert.equal(won.id, "ba-1");
    const lost = await claimBudgetAnswer(T, W, rec.id, { gate: "bg-claim", id: "ba-2", decision: "approve", raisedTo: 9, who: "bo@example.com", byText: "by a human", at });
    assert.equal(lost.id, "ba-1", "the first claim holds; the second is told so");
    assert.equal(await showClaimedBudgetAnswers(T, W, rec), true);
    const shown = readRun(T, W, rec.id)!;
    assert.equal(shown.steps[1].status, "skipped");
    assert.equal(shown.budgetStop?.by, "ana@example.com");
    assert.equal(shown.approveBy, null);
    assert.equal(shown.budgetUsd, 1);
  }));

test("spend that adds up to the budget exactly is at it: $0.70 + $0.10 against $0.80 asks", () =>
  withDesk(
    { a: "cost: 0.70\nfirst", b: "cost: 0.10\nsecond", c: "cost: 0.10\nthird" },
    "---\nname: capped\nbudget: 0.8\n---\n1. [[a]] — one\n2. [[b]] — two\n3. [[c]] — three\n",
    async (start) => {
      assert.equal(budgetReached(0.7 + 0.1, 0.8), true);
      assert.equal(budgetReached(0.799999, 0.8), false, "sub-cent spend below it is still below");
      const run = start();
      const r = await until((x) => parked(x) || done(x), run.id);
      assert.equal(r.steps[2].status, "awaiting-approval", "the third group waits at the gate");
      await decideApproval(T, W, run.id, { decision: "reject", gate: r.steps[2].budgetGate!.id, by: "by a human" });
      await until(done, run.id);
    },
  ));

// Codex round 5: the winning answer is written only over the copy it read.
const parkedRecord = (id: string, at: string) =>
  ({
    id,
    flow: "capped",
    status: "awaiting-approval",
    startedAt: at,
    finishedAt: null,
    parkedAt: at,
    budgetUsd: 1,
    steps: [
      { agent: "a", instruction: "one", group: 1, status: "completed", costUsd: 1.2, events: [] },
      { agent: "c", instruction: "three", group: 2, status: "awaiting-approval", events: [], budgetGate: { id: "bg-r5", at, spentUsd: 1.2, ceilingUsd: 1, steps: 1 } },
    ],
  }) as unknown as RunRecord;

test("a stop written between a budget answer's read and its write stands: the stale copy is refused", () =>
  withDesk(COSTS, THREE, async () => {
    const at = new Date().toISOString();
    writeRun(T, W, parkedRecord("run-r5-a", at));
    const read = (await readRunStamped(T, W, "run-r5-a"))!;
    // The person stops the whole run meanwhile.
    writeRun(T, W, { ...read.run, status: "failed", stopRequested: true, parkedAt: null, steps: read.run.steps.map((s) => (s.status === "awaiting-approval" ? { ...s, status: "skipped", skipReason: "run stopped" } : s)) } as RunRecord);
    applyBudgetAnswer(read.run, { gate: "bg-r5", id: "ba-x", decision: "approve", raisedTo: 9, who: "ana", byText: "by a human", at });
    assert.equal(await writeRunIfUnchanged(T, W, read.run, read.stamp), false, "the approval's copy is older than the stop");
    const now = readRun(T, W, "run-r5-a")!;
    assert.equal(now.stopRequested, true);
    assert.equal(now.steps[1].status, "skipped");
    // And the answer itself, laid on the newest copy, sees the stop and writes nothing.
    const laid = await layBudgetAnswer(T, W, "run-r5-a", { gate: "bg-r5", id: "ba-y", decision: "approve", who: "ana", byText: "by a human", at });
    assert.equal(laid.stopped, true);
    assert.equal(readRun(T, W, "run-r5-a")!.budgetUsd, 1);
  }));

test("a claim whose writer died before the write is shown by the sweep, once it is old enough", () =>
  withDesk(COSTS, THREE, async () => {
    const at = new Date().toISOString();
    writeRun(T, W, parkedRecord("run-r5-b", at));
    await claimBudgetAnswer(T, W, "run-r5-b", { gate: "bg-r5", id: "ba-z", decision: "reject", who: "ana", byText: "by a human", at });
    // The record never got it: every later answer is refused...
    await assert.rejects(decideApproval(T, W, "run-r5-b", { decision: "approve", gate: "bg-r5", by: "by a human" }), (e: { status?: number }) => e.status === 409);
    // ...and the sweep shows it — not while its writer may still be at work.
    assert.equal(await recoverBudgetAnswers(T, W, readRun(T, W, "run-r5-b")!, Date.parse(at) + 1_000), false);
    assert.equal(await recoverBudgetAnswers(T, W, readRun(T, W, "run-r5-b")!, Date.parse(at) + CLAIM_RECOVER_AFTER_MS + 1), true);
    const r = readRun(T, W, "run-r5-b")!;
    assert.equal(r.steps[1].status, "skipped");
    assert.equal(r.budgetStop?.by, "ana");
  }));

test("files: every writer takes the run's write lock, so a stop cannot land between a conditional write's check and its rename", () =>
  withDesk(COSTS, THREE, async () => {
    const at = new Date().toISOString();
    writeRun(T, W, parkedRecord("run-r6", at));
    const read = (await readRunStamped(T, W, "run-r6"))!;
    const lock = path.join(process.env.FOLDRUN_DATA!, T, "workspaces", W, "runs", "run-r6.json.lock");
    // Someone holds the lock: the conditional write waits for it.
    fs.writeFileSync(lock, "");
    applyBudgetAnswer(read.run, { gate: "bg-r5", id: "ba-l", decision: "approve", who: "ana", byText: "by a human", at });
    const pending = writeRunIfUnchanged(T, W, read.run, read.stamp);
    await new Promise((r) => setTimeout(r, 30));
    // The holder lets go and a stop is written at once, under the same lock.
    fs.rmSync(lock);
    writeRun(T, W, { ...read.run, status: "failed", stopRequested: true } as RunRecord);
    assert.equal(await pending, false, "the conditional write sees the stop under the lock and writes nothing");
    assert.equal(readRun(T, W, "run-r6")!.stopRequested, true);
    assert.equal(fs.existsSync(lock), false, "no lock is left behind");
  }));

test("files: the conditional write never holds the lock across an await, and never frees another holder's lock (Codex r7)", () =>
  withDesk(COSTS, THREE, async () => {
    const at = new Date().toISOString();
    writeRun(T, W, parkedRecord("run-r7", at));
    const read = (await readRunStamped(T, W, "run-r7"))!;
    const started = Date.now();
    const pending = writeRunIfUnchanged(T, W, read.run, read.stamp);
    // A synchronous writer in the same turn does not wait on it.
    writeRun(T, W, { ...read.run, tags: ["after"] } as RunRecord);
    assert.equal(await pending, true, "it compared and wrote in the turn it was called");
    assert.ok(Date.now() - started < 1_000, "nobody spun on a lock its holder could not release");
    assert.deepEqual(readRun(T, W, "run-r7")!.tags, ["after"]);
    // A lock someone else holds is waited for, and left in place: only its holder frees it.
    const lock = path.join(process.env.FOLDRUN_DATA!, T, "workspaces", W, "runs", "run-r7.json.lock");
    fs.writeFileSync(lock, "someone-else");
    const again = (await readRunStamped(T, W, "run-r7"))!;
    const waiting = writeRunIfUnchanged(T, W, again.run, again.stamp);
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(fs.readFileSync(lock, "utf8"), "someone-else");
    fs.rmSync(lock);
    assert.equal(await waiting, true);
  }));

test("an answer a loop wound back is still reported as held, not as a stopped run (Codex r7)", () =>
  withDesk(COSTS, THREE, async () => {
    const at = new Date().toISOString();
    // Shown, ran, wound back: the gate is gone from the step, the answer id is on the run.
    writeRun(T, W, { ...parkedRecord("run-r7b", at), status: "running", parkedAt: null, budgetAnswers: ["ba-w"], steps: parkedRecord("run-r7b", at).steps.map((s) => ({ ...s, status: "pending", budgetGate: undefined })) } as RunRecord);
    const laid = await layBudgetAnswer(T, W, "run-r7b", { gate: "bg-r5", id: "ba-w", decision: "approve", who: "ana", byText: "by a human", at });
    assert.equal(laid.held, true);
    assert.equal(laid.stopped, false);
  }));

test("the answer ids a run showed survive the driver's later saves (Codex r8)", () =>
  withDesk(COSTS, THREE, async (start) => {
    const run = start();
    const r = await until(parked, run.id);
    await decideApproval(T, W, run.id, { decision: "approve", gate: r.steps[2].budgetGate!.id, by: "by a human" });
    const end = await until(done, run.id);
    assert.equal(end.status, "completed");
    assert.equal(end.budgetAnswers?.length, 1, "kept through every save after the answer");
    assert.equal(end.budgetAnswers![0], end.steps[2].budgetGate!.answer);
  }));

test("files: a lock its holder left behind is taken over; a fresh one is not", () =>
  withDesk(COSTS, THREE, async () => {
    const at = new Date().toISOString();
    writeRun(T, W, parkedRecord("run-r8", at));
    const lock = path.join(process.env.FOLDRUN_DATA!, T, "workspaces", W, "runs", "run-r8.json.lock");
    fs.writeFileSync(lock, "dead-holder");
    const old = new Date(Date.now() - 60_000);
    fs.utimesSync(lock, old, old);
    writeRun(T, W, { ...readRun(T, W, "run-r8")!, tags: ["after-crash"] } as RunRecord);
    assert.deepEqual(readRun(T, W, "run-r8")!.tags, ["after-crash"]);
    assert.equal(fs.existsSync(lock), false);
    assert.deepEqual(fs.readdirSync(path.dirname(lock)).filter((f) => f.includes(".stale")), [], "nothing moved aside is left");
  }));


test("an eval case inherits its target flow's caps and can tighten them", () =>
  withDesk({ a: "first" }, "---\nname: capped\nbudget: 2\nmax_turns: 8\n---\n1. [[a]] — answer\n", async () => {
    const info = parseEval("quality.md", "---\nflow: capped\n---\n\n## one\ntask: say first\nexpect:\n  - contains: first\n");
    await assert.rejects(runEval(T, W, info, { budget: 3 }), /budget.*\$2\.00/);
    await assert.rejects(runEval(T, W, info, { caps: { max_turns: null } }), /max_turns.*8/);
    const result = await runEval(T, W, info, { budget: 1, caps: { max_turns: 4 } });
    assert.equal(result.passed, 1, result.cases[0]?.error ?? "case failed");
    const run = readRun(T, W, result.cases[0].runId!)!;
    assert.equal(run.policyFlow, "capped");
    assert.equal(run.budgetUsd, 1);
    assert.deepEqual(run.runCaps, { max_turns: 4 });
    assert.equal(run.steps[0].maxTurns, undefined, "the attempt cap does not overwrite flow-line options");
  }));


test("a flow eval's budget gate uses the target flow's approvers and deadline", () =>
  withDesk(COSTS, THREE.replace("budget: 1", "budget: 1\napprovers: [ana@example.com]\napprove_within: 10m"), async () => {
    const info = parseEval("quality.md", "---\nflow: capped\n---\n\n## one\ntask: write\nexpect:\n  - contains: third\n");
    const result = await runEval(T, W, info);
    const run = readRun(T, W, result.cases[0].runId!)!;
    const gate = run.steps[2].budgetGate!;
    assert.equal(run.policyFlow, "capped");
    const delay = Date.parse(run.approveBy!) - Date.parse(gate.at);
    assert.ok(delay >= 600_000 && delay < 601_000, String(delay));
    const decision = { decision: "reject" as const, gate: gate.id, by: "a reviewer" };
    await assert.rejects(decideApproval(T, W, run.id, { ...decision, actor: { email: "other@example.com", role: "admin" } }), { status: 403 });
    await decideApproval(T, W, run.id, { ...decision, actor: { email: "ana@example.com", role: "editor" } });
    await until(done, run.id);
  }));
