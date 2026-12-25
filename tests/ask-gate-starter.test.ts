// Who may answer an `ask:` step: whoever started the run too, since a
// question is not a sign-off. A gate (`!`, `approve: true`) still needs a
// second person, and no door lets a question carry a gate through.
//
//   node --test tests/ask-gate-starter.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { approveLinkToken, assertMayDecideApproval, decideApproval, isQuestionStep } from "../src/approvals.ts";
import { lintFlow } from "../src/flow-lint.ts";
import { parseFlow, readRun, summarizeRun, writeRun, type RunRecord } from "../src/store.ts";

const T = { tenant: "acme", ws: "desk" };
const STARTER = "ana@example.com";
const actor = { email: STARTER, role: "admin" };

async function withFlow(frontmatter: string, body: () => Promise<void>) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-ask-"));
  const previous = process.env.FOLDRUN_DATA;
  process.env.FOLDRUN_DATA = root;
  try {
    const ws = path.join(root, "acme/workspaces/desk");
    fs.mkdirSync(path.join(ws, "flows"), { recursive: true });
    fs.writeFileSync(path.join(ws, "AGENTS.md"), "---\nname: desk\n---\n");
    fs.writeFileSync(path.join(ws, "flows", "publish.md"), `---\nname: publish\n${frontmatter}\n---\n\n1. [[writer]] — draft it\n`);
    await body();
  } finally {
    if (previous === undefined) delete process.env.FOLDRUN_DATA;
    else process.env.FOLDRUN_DATA = previous;
    fs.rmSync(root, { recursive: true, force: true });
  }
}

type Step = RunRecord["steps"][number];
const waiting = (over: Partial<Step>): Step => ({ agent: "writer", instruction: "do it", group: 1, optional: false, status: "awaiting-approval", events: [], result: null, costUsd: 0, ...over }) as Step;
const run = (id: string, steps: Step[]) =>
  writeRun(T.tenant, T.ws, { id, flow: "publish", status: "awaiting-approval", startedAt: new Date().toISOString(), finishedAt: null, parkedAt: new Date().toISOString(), startedBy: STARTER, steps });
const approve = (id: string, more: object = {}) => decideApproval(T.tenant, T.ws, id, { decision: "approve", by: "by a human", actor, ...more });
const secondPerson = (err: Error & { status?: number }) => err.status === 403 && /you started this run/.test(err.message);
const ASK = { ask: "Which city?" };

test("whoever started the run may answer its ask: step, and the answer reaches the step", () =>
  withFlow("", async () => {
    run("run-ask", [waiting(ASK)]);
    const { steps } = await approve("run-ask", { step: 0, note: "Perth" });
    assert.deepEqual(steps, [0]);
    const after = readRun(T.tenant, T.ws, "run-ask")!.steps[0];
    assert.equal(after.status, "pending");
    assert.equal(after.approvalNote, "Perth");
  }));

test("the same person still cannot approve a gate, named, unnamed or by an emailed link", () =>
  withFlow("approvers: [ana@example.com]", async () => {
    run("run-gate", [waiting({ approve: true })]);
    await assert.rejects(approve("run-gate", { step: 0 }), secondPerson);
    await assert.rejects(approve("run-gate"), secondPerson);
    const link = approveLinkToken(T.tenant, T.ws, "run-gate", { step: 0, expiresAt: Date.now() + 60_000, approver: STARTER });
    await assert.rejects(decideApproval(T.tenant, T.ws, "run-gate", { decision: "approve", by: "via emailed link", link }), secondPerson);
    assert.equal(readRun(T.tenant, T.ws, "run-gate")!.steps[0].status, "awaiting-approval");
  }));

test("a step with both ask: and approval stays a second person's", () =>
  withFlow("", async () => {
    run("run-both", [waiting({ ...ASK, approve: true })]);
    await assert.rejects(approve("run-both", { step: 0, note: "Perth" }), secondPerson);
  }));

test("an unnamed decision never carries a gate through beside a question", () =>
  withFlow("", async () => {
    run("run-mixed", [waiting(ASK), waiting({ approve: true })]);
    await assert.rejects(approve("run-mixed"), secondPerson);
    assert.deepEqual(readRun(T.tenant, T.ws, "run-mixed")!.steps.map((s) => s.status), ["awaiting-approval", "awaiting-approval"]);
    // Named, the question alone is answered and the gate goes on waiting.
    await approve("run-mixed", { step: 0, note: "Perth" });
    assert.deepEqual(readRun(T.tenant, T.ws, "run-mixed")!.steps.map((s) => s.status), ["pending", "awaiting-approval"]);
  }));

test("approvers: that leaves the starter out still refuses their answer", () =>
  withFlow("approvers: [ops@example.com]", async () => {
    run("run-list", [waiting(ASK)]);
    await assert.rejects(approve("run-list", { step: 0 }), (err: Error & { status?: number }) => err.status === 403 && /approvers: list does not include you/.test(err.message));
  }));

test("a hook's hold on an ask: step, before the step or on one call, stays a second person's", () =>
  withFlow("", async () => {
    const gate = { id: "hg-0123456789abcdef", kind: "hook", openedAt: new Date().toISOString(), asks: [{ hook: "money", reason: "it pays" }] } as unknown as Step["gate"];
    run("run-hook", [waiting({ ...ASK, gate })]);
    await assert.rejects(approve("run-hook", { gate: "hg-0123456789abcdef" }), secondPerson);
    assert.throws(() => assertMayDecideApproval(T.tenant, T.ws, readRun(T.tenant, T.ws, "run-hook")!, "approve", actor), secondPerson);
  }));

test("isQuestionStep: only a plain ask:", () => {
  assert.equal(isQuestionStep(waiting(ASK)), true);
  assert.equal(isQuestionStep(waiting({})), false);
  assert.equal(isQuestionStep(waiting({ ask: " " })), false);
  assert.equal(isQuestionStep(waiting({ ...ASK, approve: true })), false);
  assert.equal(isQuestionStep(waiting({ ...ASK, waitFor: "event" })), false);
});

test("a run's summary says which waiting step needs approval", () => {
  const r = { id: "r", flow: "publish", status: "awaiting-approval", startedAt: new Date().toISOString(), finishedAt: null, steps: [waiting(ASK), waiting({ approve: true })] } as RunRecord;
  assert.deepEqual(summarizeRun(r).steps.map((s) => s.approve), [undefined, true]);
});

test("check asks for a preview: on an approval, never on a question", () => {
  const flow = parseFlow("publish.md", "---\nname: publish\n---\n\n1. [[writer]] — draft it\n   ask: Which city?\n2!. [[sender]] — send it\n");
  const nagged = lintFlow(flow).filter((w) => /is a gate with no preview:/.test(w.message)).map((w) => w.step);
  assert.deepEqual(nagged, [1]);
});
