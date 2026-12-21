// FOL-793: one decision path for an approval gate. Each opening has an id,
// its one answer is claimed before the record shows it, so an approve and a
// reject (or a person and the approve_within: clock) landing together never
// both win, and an answer survives a stale write or a writer that died.
//
//   node --test tests/gate-answer.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { decideApproval, expireStaleGate, isStepGateId } from "../src/approvals.ts";
import { claimGateAnswer, newGateAnswerId, newStepGateId, recoverGateAnswers, showClaimedGateAnswers, storedGateAnswer, GATE_CLAIM_RECOVER_AFTER_MS } from "../src/gate-answer.ts";
import { adoptGateAnswers } from "../src/runner.ts";
import { readRun, runFilePath, writeRun, type RunRecord, type StepRecord } from "../src/store.ts";

async function withData(body: () => Promise<void>) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-gate-answer-"));
  const previous = process.env.FOLDRUN_DATA;
  process.env.FOLDRUN_DATA = root;
  try {
    const ws = path.join(root, "acme/workspaces/desk");
    fs.mkdirSync(path.join(ws, "flows"), { recursive: true });
    fs.writeFileSync(path.join(ws, "AGENTS.md"), "---\nname: desk\n---\n");
    fs.writeFileSync(path.join(ws, "flows", "publish.md"), "---\nname: publish\napprove_within: 1h\n---\n\n1! [[writer]] — draft it\n2! [[sender]] — send it\n");
    await body();
  } finally {
    if (previous === undefined) delete process.env.FOLDRUN_DATA;
    else process.env.FOLDRUN_DATA = previous;
    fs.rmSync(root, { recursive: true, force: true });
  }
}

const T = { tenant: "acme", ws: "desk" };

const step = (agent: string, status: StepRecord["status"], extra: Partial<StepRecord> = {}): StepRecord => ({
  agent,
  instruction: "do it",
  group: 1,
  optional: false,
  approve: true,
  status,
  events: status === "awaiting-approval" ? [{ t: "2026-12-16T00:00:00.000Z", type: "info", text: "waiting for approval before running" }] : [],
  result: null,
  costUsd: 0,
  ...extra,
});

const gated = (agent: string, extra: Partial<StepRecord> = {}): StepRecord =>
  step(agent, "awaiting-approval", { gate: { id: newStepGateId(), kind: "step", openedAt: new Date().toISOString() }, ...extra });

const parked = (id: string, steps: StepRecord[], extra: Partial<RunRecord> = {}): RunRecord => ({
  id,
  flow: "publish",
  status: "awaiting-approval",
  startedAt: new Date().toISOString(),
  finishedAt: null,
  parkedAt: new Date().toISOString(),
  steps,
  ...extra,
});

const status = (e: unknown) => (e as { status?: number }).status;

test("a gate id is sg- and 16 hex characters; budget and hook ids are not step gates", () => {
  assert.ok(isStepGateId(newStepGateId()));
  assert.equal(isStepGateId("bg-0123456789abcdef"), false);
  assert.equal(isStepGateId("q_abc"), false);
  assert.equal(isStepGateId("sg-xyz"), false);
});

test("an approve and a reject at once: exactly one wins, the other is told 409, and the record shows the winner", () =>
  withData(async () => {
    for (let n = 0; n < 8; n++) {
      const id = `run-race-${n}`;
      writeRun(T.tenant, T.ws, parked(id, [gated("writer"), step("sender", "pending")]));
      const out = await Promise.allSettled([
        decideApproval(T.tenant, T.ws, id, { decision: "approve", by: "by a human" }),
        decideApproval(T.tenant, T.ws, id, { decision: "reject", by: "by another human", reason: "no" }),
      ]);
      const ok = out.filter((o) => o.status === "fulfilled");
      const no = out.filter((o) => o.status === "rejected") as PromiseRejectedResult[];
      assert.equal(ok.length, 1, "one decision wins");
      assert.equal(no.length, 1);
      assert.equal(status(no[0].reason), 409);
      assert.match(String(no[0].reason.message), /already answered/);
      const run = readRun(T.tenant, T.ws, id)!;
      const s = run.steps[0];
      const claim = await storedGateAnswer(T.tenant, T.ws, id, s.gate!.id);
      assert.ok(claim, "the answer is claimed");
      assert.equal(s.gate!.answer, claim!.id, "the record shows the claimed answer");
      assert.equal(s.gate!.decision, claim!.decision);
      assert.equal(s.status, claim!.decision === "approve" ? "pending" : "failed");
      assert.equal(!!s.approvedAt, claim!.decision === "approve");
    }
  }));

test("a named gate decides that opening only; an old opening's id is refused once the step parks again", () =>
  withData(async () => {
    const first = gated("writer");
    writeRun(T.tenant, T.ws, parked("run-named", [first, gated("sender")]));
    const out = await decideApproval(T.tenant, T.ws, "run-named", { decision: "approve", by: "by a human", gate: first.gate!.id });
    assert.deepEqual(out.steps, [0]);
    let run = readRun(T.tenant, T.ws, "run-named")!;
    assert.equal(run.steps[1].status, "awaiting-approval", "the other gate still waits");
    // The same id again: already answered.
    await assert.rejects(decideApproval(T.tenant, T.ws, "run-named", { decision: "reject", by: "x", gate: first.gate!.id }), (e) => status(e) === 409 && /already answered/.test((e as Error).message));
    // The step parks again (a loop): a new opening, a new id; the old id decides nothing.
    run.steps[0] = gated("writer");
    writeRun(T.tenant, T.ws, run);
    await assert.rejects(decideApproval(T.tenant, T.ws, "run-named", { decision: "approve", by: "x", gate: first.gate!.id }), (e) => status(e) === 409);
    run = readRun(T.tenant, T.ws, "run-named")!;
    assert.equal(run.steps[0].status, "awaiting-approval");
    // An id no gate of the run ever had: nothing waits under it.
    await assert.rejects(decideApproval(T.tenant, T.ws, "run-named", { decision: "approve", by: "x", gate: newStepGateId() }), (e) => status(e) === 409);
    // raise goes with a budget gate only.
    await assert.rejects(decideApproval(T.tenant, T.ws, "run-named", { decision: "approve", by: "x", gate: run.steps[0].gate!.id, raise: 5 }), (e) => status(e) === 400);
  }));

test("a step that parked before gates had ids gets one by a conditional write, and two deciders still meet on one claim", () =>
  withData(async () => {
    writeRun(T.tenant, T.ws, parked("run-legacy", [step("writer", "awaiting-approval"), step("sender", "pending")]));
    const out = await Promise.allSettled([
      decideApproval(T.tenant, T.ws, "run-legacy", { decision: "approve", by: "by a human" }),
      decideApproval(T.tenant, T.ws, "run-legacy", { decision: "reject", by: "by a human" }),
    ]);
    assert.equal(out.filter((o) => o.status === "fulfilled").length, 1);
    const s = readRun(T.tenant, T.ws, "run-legacy")!.steps[0];
    assert.ok(s.gate && isStepGateId(s.gate.id), "the legacy step got an id");
    assert.equal(s.gate!.openedAt, "2026-12-16T00:00:00.000Z", "its opening is when it parked");
    assert.ok(s.gate!.answer);
  }));

test("the approve_within: clock loses to a person who answered first, and writes nothing", () =>
  withData(async () => {
    const run = parked("run-clock", [gated("writer")], { approveBy: new Date(Date.now() - 1000).toISOString() });
    writeRun(T.tenant, T.ws, run);
    await decideApproval(T.tenant, T.ws, "run-clock", { decision: "approve", by: "by a human" });
    // The sweep read the run before the person's write (it still sees the gate open).
    assert.equal(await expireStaleGate(T.tenant, T.ws, run), false);
    const s = readRun(T.tenant, T.ws, "run-clock")!.steps[0];
    assert.equal(s.status, "pending");
    assert.equal(s.gate!.decision, "approve");
  }));

test("an answer written over by an older copy is shown again from its claim", () =>
  withData(async () => {
    const before = parked("run-stale", [gated("writer")]);
    writeRun(T.tenant, T.ws, before);
    const stale = structuredClone(before);
    await decideApproval(T.tenant, T.ws, "run-stale", { decision: "reject", by: "by a human", reason: "not this one" });
    // Simulate a pre-CAS driver writing its older copy directly: the answer is gone from the record.
    fs.writeFileSync(runFilePath(T.tenant, T.ws, stale.id), JSON.stringify(stale));
    assert.equal(readRun(T.tenant, T.ws, "run-stale")!.steps[0].status, "awaiting-approval");
    // A later answer is refused: the claim holds.
    await assert.rejects(decideApproval(T.tenant, T.ws, "run-stale", { decision: "approve", by: "by a human" }), (e) => status(e) === 409);
    // The driver's read shows it again.
    assert.equal(await showClaimedGateAnswers(T.tenant, T.ws, readRun(T.tenant, T.ws, "run-stale")!), true);
    const s = readRun(T.tenant, T.ws, "run-stale")!.steps[0];
    assert.equal(s.status, "failed");
    assert.equal(s.gate!.decision, "reject");
    assert.ok(s.events.some((e) => /rejected by a human: not this one/.test(e.text)));
  }));

test("a claim whose writer died is shown by the sweep only once it is old enough", () =>
  withData(async () => {
    const g = gated("writer");
    writeRun(T.tenant, T.ws, parked("run-dead", [g]));
    const at = new Date().toISOString();
    await claimGateAnswer(T.tenant, T.ws, "run-dead", { gate: g.gate!.id, id: newGateAnswerId(), decision: "approve", byText: "by a human", at });
    const run = readRun(T.tenant, T.ws, "run-dead")!;
    assert.equal(await recoverGateAnswers(T.tenant, T.ws, run, Date.parse(at) + 1000), false, "a writer may still be at work");
    assert.equal(await recoverGateAnswers(T.tenant, T.ws, run, Date.parse(at) + GATE_CLAIM_RECOVER_AFTER_MS + 1), true);
    const s = readRun(T.tenant, T.ws, "run-dead")!.steps[0];
    assert.equal(s.status, "pending");
    assert.ok(s.approvedAt);
  }));

test("a run stopped before the answer is laid stays stopped", () =>
  withData(async () => {
    const g = gated("writer");
    writeRun(T.tenant, T.ws, parked("run-stop", [g], { stopRequested: true }));
    await assert.rejects(decideApproval(T.tenant, T.ws, "run-stop", { decision: "approve", by: "by a human" }), (e) => status(e) === 409 && /stopped/.test((e as Error).message));
    assert.equal(readRun(T.tenant, T.ws, "run-stop")!.steps[0].status, "awaiting-approval");
  }));

test("an unnamed decision leaves a wait: event step to its event; the gate beside it is decided", () =>
  withData(async () => {
    writeRun(T.tenant, T.ws, parked("run-mixed", [gated("writer"), step("listener", "awaiting-approval", { approve: undefined, waitFor: "event" })]));
    const out = await decideApproval(T.tenant, T.ws, "run-mixed", { decision: "approve", by: "by a human" });
    assert.deepEqual(out.steps, [0]);
    const run = readRun(T.tenant, T.ws, "run-mixed")!;
    assert.equal(run.steps[1].status, "awaiting-approval");
    assert.equal(run.steps[1].gate, undefined, "an event wait has no gate id");
    // Released by hand, by naming it: its own path, as before.
    await decideApproval(T.tenant, T.ws, "run-mixed", { decision: "approve", by: "by a human", step: 1 });
    assert.equal(readRun(T.tenant, T.ws, "run-mixed")!.steps[1].status, "pending");
  }));

test("a driver's save keeps an answer that landed on disk while it held the run", () => {
  const mem = parked("run-adopt", [gated("writer")]);
  const disk = structuredClone(mem);
  disk.steps[0].status = "pending";
  disk.steps[0].approvedAt = "2026-12-16T01:00:00.000Z";
  disk.steps[0].gate = { ...disk.steps[0].gate!, answer: "ga-1", answeredAt: "2026-12-16T01:00:00.000Z", decision: "approve", by: "by a human" };
  adoptGateAnswers(mem, disk);
  assert.equal(mem.steps[0].status, "pending");
  assert.equal(mem.steps[0].gate!.answer, "ga-1");
  // Another opening's answer on disk is not this one's.
  const mem2 = parked("run-adopt-2", [gated("writer")]);
  const other = structuredClone(disk);
  adoptGateAnswers(mem2, other);
  assert.equal(mem2.steps[0].status, "awaiting-approval");
});

test("Codex r1: an emailed link minted for one opening decides only it; an old 4-part link still decides the current one", () =>
  withData(async () => {
    const { approveLinkToken, readApproveLink } = await import("../src/approvals.ts");
    const first = gated("writer");
    writeRun(T.tenant, T.ws, parked("run-link", [first]));
    const bound = approveLinkToken(T.tenant, T.ws, "run-link", { step: 0, expiresAt: Date.now() + 60_000, gate: first.gate!.id });
    const read = readApproveLink(T.tenant, T.ws, "run-link", bound);
    assert.ok("link" in read && read.link.kind === "step" && read.link.gate === first.gate!.id);
    // A changed gate segment fails the signature.
    const forged = bound.replace(first.gate!.id, newStepGateId());
    assert.ok("error" in readApproveLink(T.tenant, T.ws, "run-link", forged));
    // The opening is answered elsewhere, and the agent parks again.
    await decideApproval(T.tenant, T.ws, "run-link", { decision: "approve", by: "by a human" });
    const run = readRun(T.tenant, T.ws, "run-link")!;
    run.steps[0] = gated("writer");
    writeRun(T.tenant, T.ws, run);
    await assert.rejects(decideApproval(T.tenant, T.ws, "run-link", { decision: "approve", by: "via emailed link", link: bound }), (e) => status(e) === 409);
    assert.equal(readRun(T.tenant, T.ws, "run-link")!.steps[0].status, "awaiting-approval", "the new opening still waits");
    // A link minted before openings had ids decides the opening that waits now.
    const old = approveLinkToken(T.tenant, T.ws, "run-link", { step: 0, expiresAt: Date.now() + 60_000 });
    await decideApproval(T.tenant, T.ws, "run-link", { decision: "approve", by: "via emailed link", link: old });
    assert.equal(readRun(T.tenant, T.ws, "run-link")!.steps[0].status, "pending");
  }));

test("Codex r1: the approve_within: sweep rejects only the gates whose deadline passed, never ones opened since", () =>
  withData(async () => {
    const due = new Date(Date.now() - 1000).toISOString();
    const snapshot = parked("run-due", [gated("writer"), step("sender", "pending")], { approveBy: due });
    writeRun(T.tenant, T.ws, snapshot);
    // Answered, and the run moves on to a new gate with a later deadline, before the sweep acts.
    await decideApproval(T.tenant, T.ws, "run-due", { decision: "approve", by: "by a human" });
    const moved = readRun(T.tenant, T.ws, "run-due")!;
    moved.steps[0].status = "completed";
    moved.steps[1] = gated("sender");
    moved.approveBy = new Date(Date.now() + 3_600_000).toISOString();
    writeRun(T.tenant, T.ws, moved);
    assert.equal(await expireStaleGate(T.tenant, T.ws, snapshot), false);
    assert.equal(readRun(T.tenant, T.ws, "run-due")!.steps[1].status, "awaiting-approval");
  }));

test("Codex r1: an opening answered and replaced while the hooks ran is not decided by the request that saw the old one", () =>
  withData(async () => {
    const ws = path.join(process.env.FOLDRUN_DATA!, "acme/workspaces/desk");
    fs.writeFileSync(path.join(ws, "AGENTS.md"), "---\nname: desk\nhooks: [slow]\n---\n");
    fs.mkdirSync(path.join(ws, "hooks/slow"), { recursive: true });
    fs.writeFileSync(path.join(ws, "hooks/slow/hook.md"), "---\nname: slow\non: approval.before\n---\n");
    fs.writeFileSync(path.join(ws, "hooks/slow/run.mjs"), "export default async () => { await new Promise((r) => setTimeout(r, 150)); return { note: 'looked' }; }\n");
    const first = gated("writer");
    writeRun(T.tenant, T.ws, parked("run-swap", [first]));
    const pending = decideApproval(T.tenant, T.ws, "run-swap", { decision: "reject", by: "by a human", gate: first.gate!.id });
    // Meanwhile the opening is answered (by its claim) and the agent parks again.
    await claimGateAnswer(T.tenant, T.ws, "run-swap", { gate: first.gate!.id, id: newGateAnswerId(), decision: "approve", byText: "by someone else", at: new Date().toISOString() });
    const run = readRun(T.tenant, T.ws, "run-swap")!;
    const second = gated("writer");
    run.steps[0] = second;
    writeRun(T.tenant, T.ws, run);
    await assert.rejects(pending, (e) => status(e) === 409);
    const s = readRun(T.tenant, T.ws, "run-swap")!.steps[0];
    assert.equal(s.gate!.id, second.gate!.id);
    assert.equal(s.status, "awaiting-approval", "the new opening still waits");
    assert.equal(await storedGateAnswer(T.tenant, T.ws, "run-swap", second.gate!.id), null);
  }));

test("Codex r1: the hooks' lines ride the claim, so whoever shows the answer lays them", () =>
  withData(async () => {
    const g = gated("writer");
    writeRun(T.tenant, T.ws, parked("run-lines", [g]));
    await claimGateAnswer(T.tenant, T.ws, "run-lines", { gate: g.gate!.id, id: newGateAnswerId(), decision: "approve", byText: "by a human", lines: [{ t: new Date().toISOString(), type: "info", text: "hook said: looked" }], at: new Date(Date.now() - 2 * GATE_CLAIM_RECOVER_AFTER_MS).toISOString() });
    assert.equal(await recoverGateAnswers(T.tenant, T.ws, readRun(T.tenant, T.ws, "run-lines")!), true);
    assert.ok(readRun(T.tenant, T.ws, "run-lines")!.steps[0].events.some((e) => e.text === "hook said: looked"));
  }));

test("Codex r2: an approve-all and a reject-all over the same gates: one wins whole, the other is refused", () =>
  withData(async () => {
    for (let n = 0; n < 6; n++) {
      const id = `run-bulk-${n}`;
      writeRun(T.tenant, T.ws, parked(id, [gated("writer"), gated("sender")]));
      const out = await Promise.allSettled([
        decideApproval(T.tenant, T.ws, id, { decision: "approve", by: "by a human" }),
        decideApproval(T.tenant, T.ws, id, { decision: "reject", by: "by another human" }),
      ]);
      assert.equal(out.filter((o) => o.status === "fulfilled").length, 1);
      const statuses = readRun(T.tenant, T.ws, id)!.steps.map((s) => s.status);
      assert.ok(statuses.every((x) => x === statuses[0]), `never split: ${statuses}`);
    }
  }));

test("Codex r2: a legacy opening keeps one id even when a stale write takes it off the record", () =>
  withData(async () => {
    const legacy = parked("run-legacy-stale", [step("writer", "awaiting-approval")]);
    writeRun(T.tenant, T.ws, legacy);
    await decideApproval(T.tenant, T.ws, "run-legacy-stale", { decision: "reject", by: "by a human" });
    // A stale copy (no id, still waiting) is written back over it.
    fs.writeFileSync(runFilePath(T.tenant, T.ws, legacy.id), JSON.stringify(legacy));
    await assert.rejects(decideApproval(T.tenant, T.ws, "run-legacy-stale", { decision: "approve", by: "by a human" }), (e) => status(e) === 409 && /already answered/.test((e as Error).message));
  }));

test("Codex r2: only the decision whose write closes the last gate lines a parked run up", () =>
  withData(async () => {
    const { registerPlatform } = await import("../src/platform.ts");
    const queued: string[] = [];
    registerPlatform({ enqueueResume: async (_t: string, _w: string, id: string) => { queued.push(id); } } as never);
    const a = gated("writer");
    const b = gated("sender");
    writeRun(T.tenant, T.ws, parked("run-enq", [a, b]));
    await decideApproval(T.tenant, T.ws, "run-enq", { decision: "approve", by: "by a human", gate: a.gate!.id });
    assert.deepEqual(queued, [], "one gate still waits");
    await decideApproval(T.tenant, T.ws, "run-enq", { decision: "approve", by: "by a human", gate: b.gate!.id });
    assert.deepEqual(queued, ["run-enq"]);
  }));

test("Codex r3: a legacy opening with no park line still gets one stable id; a stale write cannot buy a second answer", () =>
  withData(async () => {
    const legacy = parked("run-legacy-bare", [{ ...step("writer", "awaiting-approval"), events: [] }]);
    writeRun(T.tenant, T.ws, legacy);
    await decideApproval(T.tenant, T.ws, "run-legacy-bare", { decision: "approve", by: "by a human" });
    fs.writeFileSync(runFilePath(T.tenant, T.ws, legacy.id), JSON.stringify(legacy));
    await assert.rejects(decideApproval(T.tenant, T.ws, "run-legacy-bare", { decision: "reject", by: "by a human" }), (e) => status(e) === 409);
  }));

test("Codex r3: a legacy opening's claim is recovered even after a stale write took its id off the record", () =>
  withData(async () => {
    const { legacyStepGateId, legacyGateMark } = await import("../src/gate-answer.ts");
    const legacy = parked("run-legacy-rec", [step("writer", "awaiting-approval")]);
    writeRun(T.tenant, T.ws, legacy);
    const id = legacyStepGateId("run-legacy-rec", 0, legacyGateMark(legacy, legacy.steps[0]));
    await claimGateAnswer(T.tenant, T.ws, "run-legacy-rec", { gate: id, id: newGateAnswerId(), decision: "reject", byText: "by a human", at: new Date(Date.now() - 2 * GATE_CLAIM_RECOVER_AFTER_MS).toISOString() });
    assert.equal(await recoverGateAnswers(T.tenant, T.ws, readRun(T.tenant, T.ws, "run-legacy-rec")!), true);
    const s = readRun(T.tenant, T.ws, "run-legacy-rec")!.steps[0];
    assert.equal(s.status, "failed");
    assert.equal(s.gate!.id, id);
  }));

test("Codex r4: a decision over several gates decides none when one of them was answered meanwhile", () =>
  withData(async () => {
    const a = gated("writer");
    const b = gated("sender");
    writeRun(T.tenant, T.ws, parked("run-part", [a, b]));
    const ws = path.join(process.env.FOLDRUN_DATA!, "acme/workspaces/desk");
    fs.writeFileSync(path.join(ws, "AGENTS.md"), "---\nname: desk\nhooks: [slow]\n---\n");
    fs.mkdirSync(path.join(ws, "hooks/slow"), { recursive: true });
    fs.writeFileSync(path.join(ws, "hooks/slow/hook.md"), "---\nname: slow\non: approval.before\n---\n");
    fs.writeFileSync(path.join(ws, "hooks/slow/run.mjs"), "export default async () => { await new Promise((r) => setTimeout(r, 150)); return {}; }\n");
    const bulk = decideApproval(T.tenant, T.ws, "run-part", { decision: "reject", by: "by a human", all: true } as never);
    // Meanwhile gate a is answered and shown.
    await claimGateAnswer(T.tenant, T.ws, "run-part", { gate: a.gate!.id, id: newGateAnswerId(), decision: "approve", byText: "by someone else", at: new Date().toISOString() });
    await showClaimedGateAnswers(T.tenant, T.ws, readRun(T.tenant, T.ws, "run-part")!);
    await assert.rejects(bulk, (e) => status(e) === 409);
    assert.deepEqual(readRun(T.tenant, T.ws, "run-part")!.steps.map((s) => s.status), ["pending", "awaiting-approval"]);
  }));

test("Codex r4: a link sent for a legacy park is bound to its derived opening, and decides nothing once that opening is gone", () =>
  withData(async () => {
    const { approvalLinks } = await import("../src/notify.ts");
    const was = process.env.FOLDRUN_PUBLIC_URL;
    process.env.FOLDRUN_PUBLIC_URL = "https://dash.example.test";
    try {
      const legacy = parked("run-legacy-link", [step("writer", "awaiting-approval")]);
      writeRun(T.tenant, T.ws, legacy);
      const links = approvalLinks(T.tenant, T.ws, legacy)!;
      const token = new URL(links.links[0].approveUrl).searchParams.get("token")!;
      assert.equal(token.split(".").length, 5, "the link names an opening");
      // Answered elsewhere; the agent parks again under a new opening.
      await decideApproval(T.tenant, T.ws, "run-legacy-link", { decision: "approve", by: "by a human" });
      const run = readRun(T.tenant, T.ws, "run-legacy-link")!;
      run.steps[0] = gated("writer");
      writeRun(T.tenant, T.ws, run);
      await assert.rejects(decideApproval(T.tenant, T.ws, "run-legacy-link", { decision: "approve", by: "via emailed link", link: token }), (e) => status(e) === 409);
      assert.equal(readRun(T.tenant, T.ws, "run-legacy-link")!.steps[0].status, "awaiting-approval");
    } finally {
      if (was === undefined) delete process.env.FOLDRUN_PUBLIC_URL;
      else process.env.FOLDRUN_PUBLIC_URL = was;
    }
  }));
