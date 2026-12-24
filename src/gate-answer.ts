// One answer per approval gate opening (FOL-793).
//
// A step parked at `approve` / `!` / `ask:` can be decided from several
// places at once: the run page, the terminal, an emailed link, the
// approve_within: expiry sweep. Until FOL-793 each read the run, decided and
// wrote it whole, so an approve and a reject landing together both reported
// success and the last write won. Now each opening has an id (StepGate), its
// one answer is claimed first (answer-claim.ts, as a budget gate's is), and
// the run record only shows it — written over the copy it was laid on, so a
// stop written meanwhile stands. Whoever loses the claim is told the gate was
// already answered and writes nothing.

import crypto from "node:crypto";
import { claimOnce, storedOnce } from "./answer-claim.ts";
import { readRunStamped, writeRunIfUnchanged, type RunEvent, type RunRecord, type StepGate, type StepRecord } from "./store.ts";
import { platform } from "./platform.ts";

/** The one answer an approval gate opening gets. */
export interface GateAnswer {
  /** The opening it answers (StepGate.id). */
  gate: string;
  /** This answer's own id: whoever wrote it knows it was theirs. */
  id: string;
  decision: "approve" | "reject";
  /** How the step's history says it ("by a human", "via emailed link"). */
  byText: string;
  /** An approval's guidance, carried into the step's prompt. */
  note?: string;
  /** A rejection's reason. */
  reason?: string;
  /** The digest of the emailed link that decided it, written on the run so
   *  the link decides once. */
  link?: string;
  /** The approval.before hooks' lines for the step, laid with the answer by
   *  whoever shows it first: its writer, a driver's read, or the sweep. */
  lines?: RunEvent[];
  at: string;
}

const PLACE = { kind: "gate-answer", folder: "gate-answers" };

function asAnswer(v: unknown): GateAnswer | null {
  if (!v || typeof v !== "object") return null;
  const a = v as GateAnswer;
  return typeof a.gate === "string" && typeof a.id === "string" && (a.decision === "approve" || a.decision === "reject") ? a : null;
}

export function newStepGateId(): string {
  return `sg-${crypto.randomBytes(8).toString("hex")}`;
}

export function newGateAnswerId(): string {
  return `ga-${crypto.randomBytes(8).toString("hex")}`;
}

/** A step gate is open: the step waits at it and nothing was shown for it. */
export function stepGateOpen(s: StepRecord | undefined): boolean {
  return !!s && s.status === "awaiting-approval" && !!s.gate && !s.gate.answer && !(s.budgetGate && !s.budgetGate.answeredAt);
}

/** The id of an opening that parked before openings had ids: derived from
 *  the run, the step and when it parked, so every decider (and a record a
 *  stale write took it off) arrives at the same one, and their claims meet. */
export function legacyStepGateId(runId: string, index: number, parkedAt: string): string {
  return `sg-${crypto.createHash("sha256").update(`legacy-gate:${runId}/${index}/${parkedAt}`).digest("hex").slice(0, 16)}`;
}

/** When a step last parked at a gate: its latest "waiting for…" line, else
 *  the run's park time, else its start — persisted, so stable. */
export function legacyGateMark(run: RunRecord, s: StepRecord): string {
  return [...(s.events ?? [])].reverse().find((e) => /^waiting for (approval|an answer)/.test(e.text ?? ""))?.t ?? run.parkedAt ?? run.startedAt;
}

/** A step waiting at a person's gate that parked before openings had ids. */
export function legacyGateWaiting(s: StepRecord | undefined): boolean {
  return !!s && s.status === "awaiting-approval" && !s.gate && s.waitFor !== "event" && !(s.budgetGate && !s.budgetGate.answeredAt);
}

/** Open a gate on a step that is parking now: a new id each time. */
export function openStepGate(s: StepRecord, at: string, id: string = newStepGateId()): StepGate {
  s.gate = { id, kind: "step", openedAt: at };
  return s.gate;
}

/** A hook gate's id (FOL-794): its own prefix, so no door that takes an
 *  approval gate's id (an emailed link, an unnamed decision) ever reaches it. */
export function newHookGateId(): string {
  return `hg-${crypto.randomBytes(8).toString("hex")}`;
}

/** Open the gate agent.before hooks asked for: a new id each time. */
export function openHookGate(s: StepRecord, at: string, asks: NonNullable<StepGate["asks"]>): StepGate {
  s.gate = { id: newHookGateId(), kind: "hook", openedAt: at, asks };
  return s.gate;
}

/** A hook gate was answered yes and its agent has not started since. */
export function startApproved(s: Pick<StepRecord, "status" | "gate">): boolean {
  return s.status === "pending" && s.gate?.kind === "hook" && s.gate.decision === "approve";
}

/** Claim the opening's one answer. Returns the answer that holds: `a` itself
 *  when this call won, else the one already there. Never two. */
export function claimGateAnswer(tenant: string, workspace: string, runId: string, a: GateAnswer): Promise<GateAnswer> {
  return claimOnce(tenant, workspace, runId, PLACE, a.gate, a, asAnswer);
}

/** The answer claimed for an opening, or null: nobody has answered it. */
export function storedGateAnswer(tenant: string, workspace: string, runId: string, gate: string): Promise<GateAnswer | null> {
  return storedOnce(tenant, workspace, runId, PLACE, gate, asAnswer);
}

/**
 * Lay an answer on the run: the step whose open gate it answers. Returns the
 * step's index, or null (already shown, or the gate is not open on this
 * record). `lines` are the approval.before hooks' lines for that step.
 * Approve: the step goes back to pending with `approvedAt` (and the note);
 * reject: it fails, as a person's no always did.
 */
export function applyGateAnswer(run: RunRecord, a: GateAnswer, lines: RunEvent[] = []): number | null {
  // A legacy park (no id on the record, perhaps taken off by a stale write)
  // is matched by the id derived from it, and given it now.
  const i = run.steps.findIndex((s, n) => (stepGateOpen(s) && s.gate!.id === a.gate) || (legacyGateWaiting(s) && legacyStepGateId(run.id, n, legacyGateMark(run, s)) === a.gate));
  if (i < 0) return null;
  const s = run.steps[i]!;
  if (!s.gate) s.gate = { id: a.gate, kind: "step", openedAt: legacyGateMark(run, s) };
  if (lines.length) s.events.push(...lines);
  s.status = a.decision === "approve" ? "pending" : "failed";
  s.gate = { ...s.gate!, answer: a.id, answeredAt: a.at, decision: a.decision, by: a.byText };
  // The decision itself, not only its effect on status: `pending` is also
  // what a step looks like before anyone was asked.
  // A hook gate's yes is its own receipt (FOL-794), never `approvedAt`: that
  // answers the flow's `!` / ask: and opens configuration writes.
  if (a.decision === "approve" && s.gate.kind === "hook") {
    s.startApprovals = [
      ...(s.startApprovals ?? []),
      { gate: a.gate, run: run.id, hooks: (s.gate.asks ?? []).map(({ hook, digest }) => ({ hook, digest })), by: a.byText, at: a.at, ...(a.note ? { note: a.note.slice(0, 4000) } : {}) },
    ];
  } else if (a.decision === "approve") {
    s.approvedAt = a.at;
    if (a.note) s.approvalNote = a.note.slice(0, 4000);
  }
  s.events.push({
    t: a.at,
    type: a.decision === "approve" ? "info" : "error",
    text:
      a.decision === "approve"
        ? `approved ${a.byText} — continuing${a.note ? ` (with guidance: ${a.note.slice(0, 200)})` : ""}`
        : `rejected ${a.byText}${a.reason ? `: ${a.reason.slice(0, 200)}` : ""}`,
  });
  // The deadline belonged to the gate that closed; a later gate gets its own.
  if (run.steps.every((x) => x.status !== "awaiting-approval")) run.approveBy = null;
  // A link decides once: its digest on the record, so a step that parks
  // again (a loop, a rerun from the gate) is not decided by the same mail.
  if (a.link && !(run.approvalLinksUsed ?? []).includes(a.link)) run.approvalLinksUsed = [...(run.approvalLinksUsed ?? []), a.link].slice(-50);
  return i;
}

/** Where a claimed answer stands on the record after laying it. */
export interface Laid {
  run: RunRecord | null;
  /** The step it was shown on now, or null. */
  step: number | null;
  /** Already shown on the record (by this writer or another). */
  held: boolean;
  /** The run was stopped or finished first: the answer reaches no step. */
  stopped: boolean;
}

/**
 * Show a claimed answer on the run record, written only over the copy it was
 * laid on (writeRunIfUnchanged): anything written in between is read again
 * and decided again, never written over — a run stopped meanwhile stays
 * stopped. Lines a parked run up again when nothing still asks, unless
 * `enqueue: false` (the caller asks its approval.after hooks first).
 */
export async function layGateAnswer(tenant: string, workspace: string, runId: string, a: GateAnswer, lines: RunEvent[] = a.lines ?? [], opts: { enqueue?: boolean } = {}): Promise<Laid> {
  for (let n = 0; n < 20; n++) {
    const got = await readRunStamped(tenant, workspace, runId);
    if (!got) return { run: null, step: null, held: false, stopped: false };
    const run = got.run;
    if (run.steps.some((s) => s.gate?.id === a.gate && s.gate.answer === a.id)) return { run, step: null, held: true, stopped: false };
    if (run.stopRequested || run.status === "completed" || run.status === "failed") return { run, step: null, held: false, stopped: true };
    const step = applyGateAnswer(run, a, lines);
    if (step === null) return { run, step: null, held: false, stopped: false };
    if (!(await writeRunIfUnchanged(tenant, workspace, run, got.stamp))) continue;
    // The parked run's driver gave its slot back at the gate: line it up.
    if (opts.enqueue !== false && run.parkedAt && run.steps.every((s) => s.status !== "awaiting-approval")) await platform.enqueueResume(tenant, workspace, run.id);
    return { run, step, held: false, stopped: false };
  }
  throw new Error("the run kept changing while its approval was written — try again");
}

/** How long a claim may sit unshown before the sweep shows it: its own
 *  writer normally does within milliseconds. */
export const GATE_CLAIM_RECOVER_AFTER_MS = 60_000;

/**
 * Show every claimed answer for the run's open step gates — each through
 * layGateAnswer's conditional write. `olderThanMs`: only claims at least that
 * old (the sweep's half: a writer that died between the claim and the
 * write). True when one was shown; the caller then reads the run again.
 */
export async function showClaimedGateAnswers(tenant: string, workspace: string, run: RunRecord, olderThanMs = 0, now = Date.now(), opts: { enqueue?: boolean } = {}): Promise<boolean> {
  const gates = new Set(run.steps.flatMap((s, i) => (stepGateOpen(s) ? [s.gate!.id] : legacyGateWaiting(s) ? [legacyStepGateId(run.id, i, legacyGateMark(run, s))] : [])));
  let any = false;
  for (const g of gates) {
    const a = await storedGateAnswer(tenant, workspace, run.id, g);
    if (!a || (olderThanMs > 0 && now - Date.parse(a.at) < olderThanMs)) continue;
    if ((await layGateAnswer(tenant, workspace, run.id, a, a.lines ?? [], opts)).step !== null) any = true;
  }
  return any;
}

/** The sweep's half (reconcileRuns): a parked run whose gate has a claimed
 *  answer the record never showed gets it shown and is lined up again.
 *  Without this the claim refused every later answer and the run waited. */
export function recoverGateAnswers(tenant: string, workspace: string, run: RunRecord, now = Date.now()): Promise<boolean> {
  return showClaimedGateAnswers(tenant, workspace, run, GATE_CLAIM_RECOVER_AFTER_MS, now);
}
