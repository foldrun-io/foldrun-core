// Deciding a run parked at an approval gate.
//
// The run record is the queue: the orchestrator polls it, so flipping a step
// from awaiting-approval to pending (approve) or failed (reject) is the whole
// decision. Nothing in memory has to survive a restart.
//
// Two doors lead here — the dashboard's approve button and the link in a
// notification email — and they must do exactly the same thing to the record,
// or a run approved from a phone would resume differently from one approved
// at a desk. So the decision lives in core and the routes only say who made
// it.

import crypto from "node:crypto";
import { hookGateOpen, readRun, readRunStamped, writeRunAsync, writeRunIfUnchanged, readRunFlow, mayApprove, type FlowInfo, type RunEvent, type RunRecord, type StepGate, type StepRecord } from "./store.ts";
import { platform } from "./platform.ts";
import { approveToken, eventToken, installKey } from "./webhook.ts";
import { budgetAmountProblem, budgetGateOpen, raisedBudget, BUDGET_MAX_USD, usd } from "./run-budget.ts";
import { claimBudgetAnswer, layBudgetAnswer, newBudgetAnswerId, type BudgetAnswer } from "./budget-answer.ts";
import { claimGateAnswer, layGateAnswer, storedGateAnswer, legacyGateMark, legacyGateWaiting, legacyStepGateId, newGateAnswerId, openStepGate, type GateAnswer } from "./gate-answer.ts";

/** A gate id that names one opening of an approval gate (FOL-793), not a
 *  budget gate (bg-…) or a live hook approval (q_…). */
export function isStepGateId(id: string): boolean {
  return /^sg-[0-9a-f]{16}$/.test(id);
}

/** A gate id that names agent.before hooks' ask (FOL-794). */
export function isHookGateId(id: string): boolean {
  return /^hg-[0-9a-f]{16}$/.test(id);
}
import { approvalInput, askApprovalAfter, askApprovalBefore, noteOnRun, type ApprovalHookInput } from "./platform-hooks.ts";

export interface ApprovalDecision {
  decision: "approve" | "reject";
  /** Guidance for the step being approved — rides the record into its prompt. */
  note?: string;
  /** Why a rejection, for the trace. Falls back to `note`, since a form has one box. */
  reason?: string;
  /** Decide only this step index; otherwise every step that is waiting. */
  step?: number;
  /** Who decided, as it reads after the verb: "by a human", "via emailed link". */
  by: string;
  /**
   * The person behind the decision, when a session made it: their email and
   * the role they hold. A link and an external event have neither, and are
   * checked by their token instead — the token IS the authority there.
   *
   * Two rules read this. `approvers:` in the flow file names who may decide
   * that flow's gates at all. And nobody approves a run they started
   * themselves: a gate exists so that a second person looks, and a flow a
   * person kicked off and then waved through is a gate that never happened.
   * Except when there is no second person: `sole` says they are the
   * organization's only member, and then their own approval counts (owner,
   * 29 Dec 2026). The caller says it, because it knows who the members are;
   * absent means "not known to be", and the rule holds.
   */
  actor?: { email?: string | null; role?: string | null; sole?: boolean } | null;
  /**
   * The emailed link's token, when a link is deciding. Read here rather
   * than trusted from the route, because what a link may decide is policy:
   * the step it was minted for, before it expires, once, and never a gate
   * whose flow names its approvers unless the link was minted for one of
   * them. See readApproveLink.
   */
  link?: string;
  /** FOL-793: the deadline the approve_within: sweep found passed — refused
   *  (409) when the run's deadline is another one now: its gates were
   *  answered and new ones opened since. */
  dueBy?: string;
  /**
   * FOL-669: the budget gate this decision answers (BudgetGate.id). A budget
   * gate is decided only by naming it — an answer meant for one opening never
   * lands on another (the ordinary gate that opens after it, a later budget
   * gate) — and a decision that does not name one never decides it.
   */
  gate?: string;
  /** FOL-669: with `gate` and approve, continue with this many USD more:
   *  the budget becomes max(spent at the gate, budget) + raise. Absent:
   *  continue once. */
  raise?: number;
  /** FOL-669: who decided, by name, for the budget gate's record (the
   *  signed-in person, the key). */
  who?: string;
  /** Not a person's decision — a clock's (approve_within:) or an external
   *  event's: the approval hooks are not asked (they are about people). */
  system?: true;
  /** FOL-794: the person at this computer's terminal, running the flow here
   *  (`foldrun run`). Only for an agent.before hook's gate, only when the
   *  flow names no approvers:, and never set by a server's door. */
  local?: true;
}

// ----------------------------------------------------------------- links

/** How long an emailed link decides for when the flow does not say. */
export const APPROVE_LINK_DEFAULT_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/** What a link may decide: one step, until a moment, as somebody or as
 *  nobody. A `run` link is the older kind — bound to the run alone, and
 *  kept working, once, for runs that were already waiting when this
 *  changed. */
export type ApproveLink =
  /** `gate` (FOL-793): the opening the link was minted for; absent on a link
   *  minted before openings had ids, which decides the step's current one. */
  | { kind: "step"; step: number; expiresAt: string; approver: string | null; gate?: string }
  | { kind: "run" };

/** The link's lifetime: the flow's `approve_within:` when it has one —
 *  after that the gate has expired on its own — else a week. */
export function approveLinkTtlMs(flow: Pick<FlowInfo, "approveWithin"> | null | undefined): number {
  return flow?.approveWithin ? flow.approveWithin * 1000 : APPROVE_LINK_DEFAULT_TTL_MS;
}

const b64 = (s: string) => Buffer.from(s, "utf8").toString("base64url");
const unb64 = (s: string) => Buffer.from(s, "base64url").toString("utf8");

function signLink(tenant: string, workspace: string, runId: string, step: number, expires: number, approver: string, gate = ""): string {
  return crypto
    .createHmac("sha256", installKey())
    .update(`approve-link:${tenant}/${workspace}/${runId}/${step}/${expires}/${approver}${gate ? `/${gate}` : ""}`)
    .digest("hex")
    .slice(0, 32);
}

/**
 * The token an emailed link carries. Bound to one step of one run and to
 * a moment, and — when the notification went to a named approver — to
 * that person, so the link decides as them. A link that was only bound
 * to the run approved every later gate of that run for as long as it ran,
 * and a forwarded one let anyone past `approvers:`.
 *
 * `step.expires.approver.signature`; the signature covers all of it plus
 * the run's identity, under the install key, so rotating the key kills
 * every link at once, the way it kills every hook.
 */
export function approveLinkToken(
  tenant: string,
  workspace: string,
  runId: string,
  link: { step: number; expiresAt: number; approver?: string | null; gate?: string | null },
): string {
  const approver = (link.approver ?? "").trim().toLowerCase();
  const expires = Math.floor(link.expiresAt);
  // FOL-793: bound to the opening it was sent for, so a link left unused
  // while that opening was answered elsewhere never decides a later one.
  const gate = link.gate && isStepGateId(link.gate) ? link.gate : "";
  return `${link.step}.${expires}.${approver ? b64(approver) : "-"}.${gate ? `${gate}.` : ""}${signLink(tenant, workspace, runId, link.step, expires, approver, gate)}`;
}

/** The path an emailed link opens — absolute when the caller prefixes the
 *  install's public origin. `decision=reject` pre-selects; a GET never
 *  decides. */
export function approveLinkPath(
  tenant: string,
  workspace: string,
  runId: string,
  link: { step: number; expiresAt: number; approver?: string | null; gate?: string | null },
): string {
  return `/v1/approve/${tenant}/${workspace}/${runId}?token=${approveLinkToken(tenant, workspace, runId, link)}`;
}

const same = (a: string, b: string) => a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));

/**
 * What a presented token is, or why it is nothing. 401 for a token that
 * was never minted for this run, 410 for one that was and has expired —
 * the second deserves a sentence, because the person holding it did
 * nothing wrong.
 */
export function readApproveLink(
  tenant: string,
  workspace: string,
  runId: string,
  presented: string,
  now = Date.now(),
): { link: ApproveLink } | { error: string; status: 401 | 410 } {
  const invalid = { error: "invalid token", status: 401 as const };
  if (!presented) return invalid;
  const parts = presented.split(".");
  if (parts.length === 4 || parts.length === 5) {
    const [stepText, expText, approverText] = parts;
    const gate = parts.length === 5 ? parts[3] : "";
    const sig = parts[parts.length - 1];
    if (!/^\d+$/.test(stepText) || !/^\d+$/.test(expText)) return invalid;
    if (parts.length === 5 && !isStepGateId(gate)) return invalid;
    let approver = "";
    try {
      approver = approverText === "-" ? "" : unb64(approverText);
    } catch {
      return invalid;
    }
    const step = Number(stepText);
    const expires = Number(expText);
    if (!same(sig, signLink(tenant, workspace, runId, step, expires, approver, gate))) return invalid;
    if (now >= expires) return { error: "this link has expired — open the run in the dashboard to decide it", status: 410 };
    return { link: { kind: "step", step, expiresAt: new Date(expires).toISOString(), approver: approver || null, ...(gate ? { gate } : {}) } };
  }
  if (same(presented, approveToken(tenant, workspace, runId))) return { link: { kind: "run" } };
  return invalid;
}

/** A used link is written on the run as a digest, never the token. */
const linkDigest = (token: string) => crypto.createHash("sha256").update(token).digest("hex").slice(0, 24);

/**
 * Everything a link has to pass before it decides anything, answered the
 * same way for the page that shows the gate and the POST that decides it.
 * Returns which waiting steps the link may decide and who it decides as.
 */
export function checkApproveLink(
  tenant: string,
  workspace: string,
  run: RunRecord,
  presented: string,
  now = Date.now(),
): { ok: true; link: ApproveLink; steps: number[]; approver: string | null } | { ok: false; status: number; message: string } {
  const read = readApproveLink(tenant, workspace, run.id, presented, now);
  if ("error" in read) return { ok: false, status: read.status, message: read.error };
  const { link } = read;
  if (run.approvalLinksUsed?.includes(linkDigest(presented))) {
    return { ok: false, status: 409, message: "this link was already used — a link decides once" };
  }
  // The older, run-bound link: kept for runs already waiting, but not for
  // longer than a new link would have been.
  if (link.kind === "run") {
    const since = Date.parse(run.parkedAt ?? run.startedAt);
    if (Number.isFinite(since) && now - since > APPROVE_LINK_DEFAULT_TTL_MS) {
      return { ok: false, status: 410, message: "this link has expired — open the run in the dashboard to decide it" };
    }
  }
  const waiting = run.steps
    .map((s, i) => ({ s, i }))
    .filter(({ s, i }) => s.status === "awaiting-approval" && s.waitFor !== "event" && !hookGateOpen(s) && (link.kind === "run" || i === link.step))
    // FOL-793: a link minted for one opening decides only it.
    .filter(({ s, i }) => link.kind !== "step" || !link.gate || (s.gate ? s.gate.id === link.gate && !s.gate.answer : legacyGateWaiting(s) && legacyStepGateId(run.id, i, legacyGateMark(run, s)) === link.gate))
    .map(({ i }) => i);
  const approver = link.kind === "step" ? link.approver : null;
  // A flow that names its approvers is asking for a person; a link is a
  // possession. Only a link minted for one of the named approvers carries
  // enough of an identity to be checked against the list.
  const flow = readRunFlow(tenant, workspace, run, true);
  if (flow?.approvers?.length && !approver) {
    return {
      ok: false,
      status: 403,
      message: `this flow names who may approve it (${flow.approvers.join(", ")}), and an emailed link carries no identity — sign in to the dashboard to decide it`,
    };
  }
  return { ok: true, link, steps: waiting, approver };
}

/** An error the HTTP layer can map straight to a status — see errorResponse. */
class ApprovalError extends Error {
  status: number;
  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

/**
 * Apply a decision to every step the run is waiting on, and line the run up
 * again if a worker had parked it. Returns the record as written and which
 * step indexes were decided.
 *
 * Throws with `status` 404 when the run does not exist and 409 when nothing
 * is waiting — an emailed link is clicked twice, or after someone else
 * already answered, and the second click must not be reported as success.
 */
export async function decideApproval(
  tenant: string,
  workspace: string,
  runId: string,
  d: ApprovalDecision,
): Promise<{ run: RunRecord; steps: number[] }> {
  const run = readRun(tenant, workspace, runId);
  if (!run) throw new ApprovalError("run not found", 404);
  if (d.dueBy !== undefined && run.approveBy !== d.dueBy) throw new ApprovalError("the gates that were due were answered meanwhile", 409);

  // A link decides what it was minted for, as whom it was minted for.
  let allowed: number[] | null = null;
  if (d.link !== undefined) {
    const check = checkApproveLink(tenant, workspace, run, d.link);
    if (!check.ok) throw new ApprovalError(check.message, check.status);
    allowed = check.steps;
    d = { ...d, actor: check.approver ? { email: check.approver, role: null } : null };
  }
  // FOL-669: a budget gate is its own question, answered only by naming it.
  // FOL-793: a gate id may also name one opening of an approval gate (sg-…).
  // FOL-794: hg-… is an agent.before hook's ask, decided the same way under stricter rules.
  const hookGate = typeof d.gate === "string" && isHookGateId(d.gate);
  if (hookGate && allowed !== null) throw new ApprovalError("an emailed link does not answer a hook's question — open the run page, or name the gate as yourself", 409);
  const stepGate = typeof d.gate === "string" && (hookGate || isStepGateId(d.gate)) ? d.gate : null;
  if (stepGate === null && (d.gate !== undefined || d.raise !== undefined)) return decideBudget(tenant, workspace, run, d, allowed);
  if (d.raise !== undefined) throw new ApprovalError("raise answers a budget gate — this gate is an approval gate", 400);
  if (d.local && !hookGate) throw new ApprovalError("an answer at the terminal is for a hook's question", 400);

  // With no step named, a decision is for the gates waiting on a person: a
  // `wait: event` step waits on its event, and is approved by its payload or
  // rejected by name (5 Nov 2026: an unnamed reject failed it too).
  // A step held by an open budget gate is never decided here (FOL-669).
  // A named gate decides that opening only, and only while it waits.
  const waiting = run.steps
    .map((s, i) => ({ s, i }))
    .filter(({ s, i }) =>
      s.status === "awaiting-approval" &&
      !budgetGateOpen(s) &&
      // A hook's question is never decided without naming it (FOL-794).
      (stepGate !== null ? s.gate?.id === stepGate && !s.gate.answer : !hookGateOpen(s)) &&
      (d.step === undefined ? stepGate !== null || s.waitFor !== "event" : d.step === i) &&
      (allowed === null || allowed.includes(i)),
    );
  if (waiting.length === 0) {
    if (stepGate !== null) {
      const was = run.steps.find((s) => s.gate?.id === stepGate);
      // The record keeps the current opening of each step, not every old
      // one: an id it does not show is an opening that closed (or never was).
      if (!was) throw new ApprovalError("no approval gate of this run is waiting under that id — it was answered, or the step has opened again since under a new id", 409);
      throw new ApprovalError(was.gate!.answer ? `that approval gate was already answered (${was.gate!.decision ?? "decided"} ${was.gate!.by ?? ""})`.trim() : "that approval gate is not waiting any more", 409);
    }
    const held = run.steps.find((s) => budgetGateOpen(s))?.budgetGate;
    const asked = held ? [] : run.steps.flatMap((s, i) => (hookGateOpen(s) && (d.step === undefined || d.step === i) ? [s.gate!.id] : []));
    if (asked.length) throw new ApprovalError(`the run is waiting on a hook's question — answer it by naming it (gate: ${asked.map((g) => `"${g}"`).join(" or ")})`, 409);
    throw new ApprovalError(
      held ? `the run is waiting at a budget gate — answer it by naming it (gate: "${held.id}"), with raise: <usd> to continue with more, or decision "reject" to stop` : "nothing is awaiting approval",
      409,
    );
  }
  if (hookGate) assertMayDecideHookGate(tenant, workspace, run, d);
  // One real gate among those this decision closes makes it an approval: an
  // unnamed decision never carries a gate through beside a question.
  else assertMayDecide(tenant, workspace, run, d, { question: waiting.every(({ s }) => isQuestionStep(s)) });

  const note = typeof d.note === "string" ? d.note.trim() : "";
  const reason = (typeof d.reason === "string" ? d.reason.trim() : "") || note;

  // approval.before: the project's own code may refuse this decision (a
  // second approver, a reason required) — after who may decide was checked,
  // before anything is written. Every gate the decision closes is asked
  // with its own agent's hooks (Codex, 13 Dec 2026: an unnamed approval
  // decides several); each gate's lines go on its own agent.
  const gateInput = (s: RunRecord["steps"][number], i: number): ApprovalHookInput => approvalInput(tenant, workspace, run, {
    gate: hookGateOpen(s)
      ? { kind: "hook", agent: s.agent ?? null, at: i + 1, question: startAskText(s.gate!).slice(0, 1000), id: s.gate!.id }
      : { kind: s.ask ? "ask" : "approve", agent: s.agent ?? null, at: i + 1, ...(s.ask ? { question: s.ask.slice(0, 1000) } : {}), ...(s.gate ? { id: s.gate.id } : {}) },
    decision: d.decision,
    by: { email: d.actor?.email ?? null, role: d.actor?.role ?? null, via: d.by },
    ...(note || reason ? { note: d.decision === "approve" ? note : reason } : {}),
  });
  const asked = d.system ? null : await askEveryGate(tenant, workspace, run, d.decision, waiting.map(({ s, i }) => ({ i, input: gateInput(s, i) })));

  // `wait: event` keeps its own path (released by its payload, or by hand);
  // every gate a person is asked at is decided by its one claimed answer.
  if (!hookGate && waiting.every(({ s }) => s.waitFor === "event")) return decideEventByHand(tenant, workspace, runId, run, d, waiting, asked, note, reason);

  // The openings this decision saw before the hooks: only they are decided
  // (an opening answered and replaced meanwhile is not this decision's).
  const gates = await gateIdsFor(tenant, workspace, runId, waiting.map(({ s, i }) => ({ i, gate: s.gate?.id ?? null, parked: legacyGateMark(run, s) })), d.link, d.dueBy);
  const at = new Date().toISOString();
  const won: { i: number; a: GateAnswer }[] = [];
  let lost: GateAnswer | null = null;
  // Several openings at once (an unnamed decision) are claimed in one fixed
  // order, and a decision that loses its first stops there: two opposite
  // decisions over the same openings never each win some (Codex r2). One it
  // loses later was named on its own by someone, and stays theirs.
  const ordered = [...gates].sort((x, y) => (x.gate < y.gate ? -1 : 1));
  if (ordered.length > 1) {
    for (const { gate } of ordered) {
      const held = await storedGateAnswer(tenant, workspace, runId, gate);
      if (held) throw new ApprovalError(`the run moved on — one of those gates was already answered (${held.decision === "approve" ? "approved" : "rejected"} ${held.byText}); nothing was changed`, 409);
    }
  }
  for (const { i, gate } of ordered) {
    const mine: GateAnswer = {
      gate,
      id: newGateAnswerId(),
      decision: d.decision,
      // A hook's question is answered by a person, and the record says who.
      byText: hookGate && d.actor?.email ? `by ${d.actor.email.trim().toLowerCase()}` : d.by,
      ...(d.decision === "approve" && note ? { note: note.slice(0, 4000) } : {}),
      ...(d.decision === "reject" && reason ? { reason: reason.slice(0, 4000) } : {}),
      ...(d.link !== undefined ? { link: linkDigest(d.link) } : {}),
      ...(asked?.lines.get(i)?.length ? { lines: asked.lines.get(i)!.slice(0, 50) } : {}),
      at,
    };
    // One answer per opening, across every process: the claim decides, the
    // record shows it. A loser writes nothing — an approval never undoes a
    // rejection (or an expiry) that won, and the second click is told so.
    const held = await claimGateAnswer(tenant, workspace, runId, mine);
    if (held.id === mine.id) won.push({ i, a: mine });
    else {
      lost = held;
      if (won.length === 0) break;
    }
  }
  if (won.length === 0) {
    throw new ApprovalError(`that gate was already answered${lost ? ` — ${lost.decision === "approve" ? "approved" : "rejected"} ${lost.byText}` : ""}`, 409);
  }
  const decided: number[] = [];
  let written: RunRecord | null = null;
  let stopped = false;
  // Lines the run up only when this decision's own write left nothing
  // waiting (Codex r2): never a decider whose write left a gate open.
  let closedLast = false;
  for (const { i, a } of won) {
    // The approval.after hooks are asked before a parked run is lined up
    // again (enqueue false), so their lines land on a record no worker is
    // driving yet.
    const laid = await layGateAnswer(tenant, workspace, runId, a, a.lines ?? [], { enqueue: false });
    if (laid.run) written = laid.run;
    if (laid.step !== null && laid.run) closedLast = laid.run.steps.every((s) => s.status !== "awaiting-approval");
    if (laid.stopped) stopped = true;
    if (laid.step !== null) decided.push(laid.step);
    else if (laid.held) decided.push(i);
  }
  if (decided.length === 0) {
    throw new ApprovalError(stopped ? "the run was stopped — its approval gate no longer waits" : "that gate is not waiting any more — it was answered, or the run moved on", 409);
  }
  if (asked) {
    for (const { i, input } of asked.inputs) {
      if (decided.includes(i)) await noteOnRun(tenant, workspace, runId, await askApprovalAfter(tenant, workspace, written ?? run, input), i);
    }
  }
  const latest = readRun(tenant, workspace, runId) ?? written ?? run;
  // A parked run has no process polling for this decision — the worker
  // that was driving it gave its slot back at the gate. Line it up again.
  // Runs without the marker still have their starter polling the file, and
  // enqueueing those too would put two drivers on one record.
  if (closedLast && latest.parkedAt && !latest.stopRequested && latest.status !== "failed" && latest.status !== "completed" && latest.steps.every((s) => s.status !== "awaiting-approval")) {
    await platform.enqueueResume(tenant, workspace, runId);
  }
  // In the run's order, whatever order the openings were claimed in.
  return { run: latest, steps: decided.sort((x, y) => x - y) };
}

/**
 * The gate ids of the steps a decision closes (FOL-793). A step that parked
 * before gates had ids (a run waiting across the release) is given one here
 * by a conditional write — two deciders racing both end on the same id, so
 * their claims meet. Only steps still waiting at a gate are returned.
 */
async function gateIdsFor(tenant: string, workspace: string, runId: string, seen: { i: number; gate: string | null; parked: string }[], link?: string, dueBy?: string): Promise<{ i: number; gate: string }[]> {
  for (let n = 0; n < 20; n++) {
    const got = await readRunStamped(tenant, workspace, runId);
    if (!got) throw new ApprovalError("run not found", 404);
    const fresh = got.run;
    if (dueBy !== undefined && fresh.approveBy !== dueBy) throw new ApprovalError("the gates that were due were answered meanwhile", 409);
    const expected = new Map(seen.map((x) => [x.i, x]));
    const indexes = seen.map(({ i }) => i);
    if (link !== undefined) {
      const check = checkApproveLink(tenant, workspace, fresh, link);
      if (!check.ok) throw new ApprovalError(check.message, check.status);
    }
    const still = indexes.filter((i) => {
      const s = fresh.steps[i];
      if (!s || s.status !== "awaiting-approval" || budgetGateOpen(s) || s.gate?.answer) return false;
      // An opening seen with an id must still be that one; one seen without
      // (a legacy park) may be given its id now, but never one opened since.
      const want = expected.get(i)!;
      if (want.gate) return s.gate?.id === want.gate;
      return legacyGateMark(fresh, s) === want.parked && (!s.gate || s.gate.id === legacyStepGateId(runId, i, want.parked));
    });
    if (still.length === 0) throw new ApprovalError("the run moved on — that gate is not waiting any more; nothing was changed", 409);
    // A decision over several openings decides none when one was answered
    // meanwhile: someone else decided part of it (Codex r4). One a person
    // names on its own in the instant between this read and the claims
    // stays theirs, and the answer says which this decision decided.
    if (seen.length > 1 && still.length < seen.length) throw new ApprovalError("the run moved on — one of those gates was answered meanwhile; nothing was changed", 409);
    const missing = still.filter((i) => !fresh.steps[i]!.gate);
    if (missing.length === 0) return still.map((i) => ({ i, gate: fresh.steps[i]!.gate!.id }));
    for (const i of missing) {
      const s = fresh.steps[i]!;
      // Derived, not random: every decider of this legacy park reaches the
      // same id, even after a stale write took it off the record (Codex r2).
      const mark = legacyGateMark(fresh, s);
      openStepGate(s, mark, legacyStepGateId(runId, i, mark));
    }
    await writeRunIfUnchanged(tenant, workspace, fresh, got.stamp);
  }
  throw new ApprovalError("the run kept changing while this decision was written — try again", 409);
}

/**
 * A `wait: event` step decided by hand (a person names it, or its payload
 * was stored by deliverEvent): its own path, as before FOL-793 — a machine
 * holds its key, and the release is not a person's gate answer.
 */
async function decideEventByHand(
  tenant: string,
  workspace: string,
  runId: string,
  run: RunRecord,
  d: ApprovalDecision,
  waiting: { s: RunRecord["steps"][number]; i: number }[],
  asked: { lines: Map<number, RunEvent[]>; inputs: { i: number; input: ApprovalHookInput }[] } | null,
  note: string,
  reason: string,
): Promise<{ run: RunRecord; steps: number[] }> {
  const decide = (target: RunRecord, gates: { s: RunRecord["steps"][number]; i: number }[]) => {
    const now = new Date().toISOString();
    for (const { s, i } of gates) {
      if (asked) s.events.push(...(asked.lines.get(i) ?? []));
      s.status = d.decision === "approve" ? "pending" : "failed";
      if (d.decision === "approve") {
        s.approvedAt = now;
        if (note) s.approvalNote = note.slice(0, 4000);
      }
      s.events.push({
        t: now,
        type: d.decision === "approve" ? "info" : "error",
        text:
          d.decision === "approve"
            ? `approved ${d.by} — continuing${note ? ` (with guidance: ${note.slice(0, 200)})` : ""}`
            : `rejected ${d.by}${reason ? `: ${reason.slice(0, 200)}` : ""}`,
      });
    }
    if (target.steps.every((s) => s.status !== "awaiting-approval")) target.approveBy = null;
  };

  let written = run;
  let done = false;
  for (let attempt = 0; attempt < 5 && !done; attempt++) {
    const got = await readRunStamped(tenant, workspace, runId);
    if (!got) throw new ApprovalError("run not found", 404);
    const fresh = got.run;
    const still = waiting.map(({ i }) => ({ s: fresh.steps[i]!, i }));
    if (still.some(({ s }) => !s || s.status !== "awaiting-approval" || budgetGateOpen(s) || hookGateOpen(s))) {
      throw new ApprovalError("the run moved on — that step is not waiting any more; nothing was changed", 409);
    }
    decide(fresh, still);
    if (await writeRunIfUnchanged(tenant, workspace, fresh, got.stamp)) {
      written = fresh;
      done = true;
    }
  }
  if (!done) throw new ApprovalError("the run kept changing while this decision was written — try again", 409);
  if (asked) {
    for (const { i, input } of asked.inputs) {
      await noteOnRun(tenant, workspace, runId, await askApprovalAfter(tenant, workspace, written, input), i);
    }
  }
  if (written.parkedAt && written.steps.every((s) => s.status !== "awaiting-approval")) {
    await platform.enqueueResume(tenant, workspace, runId);
  }
  return { run: written, steps: waiting.map(({ i }) => i) };
}

/**
 * approval.before for every gate one decision closes, each with its own
 * agent's hooks, in order; the first refusal refuses the whole decision
 * (its lines written on that gate's agent) and nothing is decided.
 */
async function askEveryGate(
  tenant: string,
  workspace: string,
  run: RunRecord,
  decision: ApprovalHookInput["decision"],
  gates: { i: number; input: ApprovalHookInput }[],
): Promise<{ lines: Map<number, RunEvent[]>; inputs: { i: number; input: ApprovalHookInput }[] }> {
  const lines = new Map<number, RunEvent[]>();
  for (const { i, input } of gates) {
    const v = await askApprovalBefore(tenant, workspace, run, input);
    if (!v.allow) {
      await noteOnRun(tenant, workspace, run.id, v.events, i);
      const who = gates.length > 1 && input.gate.agent ? ` (at ${input.gate.agent})` : "";
      throw new ApprovalError(`${v.refuse?.failed ? (v.refuse.hook ? `the approval.before hook ${v.refuse.hook} failed${who}, so the decision was not taken` : `the approval.before hooks could not be read${who}, so the decision was not taken`) : `hook ${v.refuse?.hook} refused the ${decision === "approve" ? "approval" : decision === "answer" ? "answer" : "rejection"}${who}`}: ${v.refuse?.reason ?? ""}`, 403);
    }
    if (v.events.length) lines.set(i, v.events);
  }
  return { lines, inputs: gates };
}

/**
 * Answer a budget gate (FOL-669): every step it holds at once — one raise,
 * one "once", one stop — and only while that opening is the one waiting.
 */
async function decideBudget(
  tenant: string,
  workspace: string,
  run: RunRecord,
  d: ApprovalDecision,
  allowed: number[] | null,
): Promise<{ run: RunRecord; steps: number[] }> {
  // A link decides a step it was minted for, never a gate (the mail for a
  // budget gate carries none); an event delivery names no gate either.
  if (allowed !== null) throw new ApprovalError("an emailed link does not answer a budget gate — open the run page, or `foldrun approve <run-id> --raise <usd>`", 409);
  if (typeof d.gate !== "string" || !d.gate) throw new ApprovalError("raise answers a budget gate — name it with gate", 400);
  if (d.raise !== undefined) {
    if (d.decision !== "approve") throw new ApprovalError("raise goes with approve — a reject stops the run", 400);
    const problem = budgetAmountProblem(d.raise, "raise");
    if (problem) throw new ApprovalError(problem, 400);
  }
  const held = run.steps.map((s, i) => ({ s, i })).filter(({ s }) => budgetGateOpen(s) && s.budgetGate!.id === d.gate);
  if (held.length === 0) throw new ApprovalError("that budget gate is not waiting any more — it was answered, or the run moved on", 409);
  if (d.step !== undefined && !held.some(({ i }) => i === d.step)) throw new ApprovalError(`${run.steps[d.step]?.agent ?? `entry ${d.step} of the run`} is not held by that budget gate`, 409);
  const gate = held[0].s.budgetGate!;
  const raisedTo = d.decision === "approve" && d.raise !== undefined ? raisedBudget(gate, d.raise) : undefined;
  if (raisedTo !== undefined && raisedTo > BUDGET_MAX_USD) throw new ApprovalError(`the budget would be ${usd(raisedTo)}, past the most a run may have (${usd(BUDGET_MAX_USD)})`, 400);
  // The starter's own cap: no second person needed. A flow's approvers: still holds.
  assertMayDecide(tenant, workspace, run, d, { budget: true });

  const note = (typeof d.reason === "string" && d.reason.trim()) || (typeof d.note === "string" ? d.note.trim() : "");
  // approval.before / approval.after, as at any gate (a clock's stop
  // excepted). One gate may hold several agents (a parallel group): each is
  // asked with its own agent's hooks (Codex, 13 Dec 2026).
  const asked = d.system ? null : await askEveryGate(tenant, workspace, run, d.decision, held.map(({ s, i }) => ({
    i,
    input: approvalInput(tenant, workspace, run, {
      gate: { kind: "budget", agent: s.agent ?? null, at: i + 1, id: gate.id },
      decision: d.decision,
      by: { email: d.actor?.email ?? null, role: d.actor?.role ?? null, via: d.by },
      ...(note ? { note } : {}),
      ...(d.raise !== undefined ? { raise: d.raise } : {}),
    }),
  })));
  if (asked) for (const [i, lines] of asked.lines) await noteOnRun(tenant, workspace, run.id, lines, i);
  const mine: BudgetAnswer = {
    gate: d.gate,
    id: newBudgetAnswerId(),
    decision: d.decision,
    ...(raisedTo !== undefined ? { raisedTo } : {}),
    who: (d.who ?? "").trim() || d.by,
    byText: d.by,
    ...(note ? { note } : {}),
    at: new Date().toISOString(),
  };
  // One answer per gate, across every process (budget-answer.ts): the claim
  // decides, the record shows it. A loser writes nothing — a stop the person
  // was told about is never undone by an approval that raced it.
  const won = await claimBudgetAnswer(tenant, workspace, run.id, mine);
  if (won.id !== mine.id) throw new ApprovalError("that budget gate was already answered", 409);
  // Shown on the record only over the copy it was laid on: a stop (or
  // anything else) written in between is read again, never written over.
  const laid = await layBudgetAnswer(tenant, workspace, run.id, mine);
  if (laid.stopped) throw new ApprovalError("the run was stopped — its budget gate no longer waits", 409);
  if (!laid.run || (laid.steps.length === 0 && laid.shown.length === 0 && !laid.held)) throw new ApprovalError("that budget gate is not waiting any more — it was answered, or the run moved on", 409);
  if (asked) for (const { i, input } of asked.inputs) await noteOnRun(tenant, workspace, run.id, await askApprovalAfter(tenant, workspace, laid.run, input), i);
  return { run: laid.run, steps: laid.steps.length ? laid.steps : laid.shown };
}

/**
 * Is this step a question (`ask:`) and nothing more? Its answer informs the
 * step; it does not sign anything off, so whoever started the run may give it.
 * A step that also asks for approval (`!`, `approve: true`), waits on an
 * event, or is held by a hook or by the run's budget is not one.
 */
export function isQuestionStep(s: Pick<StepRecord, "status" | "ask" | "approve" | "waitFor" | "gate" | "budgetGate">): boolean {
  return !!s.ask?.trim() && !s.approve && s.waitFor !== "event" && !hookGateOpen(s) && !budgetGateOpen(s);
}

/**
 * The two rules a person's decision has to pass. A token-bearing door — the
 * emailed link, an external event — carries no actor and is not checked
 * here: possession of a token derived from the run is its own authority,
 * and the link was mailed to whoever the account told us to ask.
 *
 * Throws 403, which the routes surface verbatim: a refusal that does not say
 * which rule refused sends someone to the wrong settings page.
 */
function assertMayDecide(tenant: string, workspace: string, run: RunRecord, d: ApprovalDecision, kind: { budget?: boolean; question?: boolean } = {}): void {
  if (!d.actor) return;
  const email = (d.actor.email ?? "").trim().toLowerCase();
  // Rejecting your own run is always allowed: stopping something you started
  // needs no second opinion, and the gate's whole purpose is that it does
  // not proceed. Only approval needs someone else — except at a budget gate
  // (FOL-669), the starter's own cap on their own run, and at a question
  // (`ask:`), which the starter often knows best, and in an organization of
  // one, where there is nobody else to ask. approvers: holds for all of them.
  if (d.decision === "approve" && !kind.budget && !kind.question && d.actor.sole !== true && email && run.startedBy && run.startedBy === email) {
    throw new ApprovalError(
      "you started this run — an approval gate asks a second person, so someone else has to answer it",
      403,
    );
  }
  const flow = readRunFlow(tenant, workspace, run, true);
  if (!mayApprove(flow, d.actor)) {
    throw new ApprovalError(
      `this flow's approvers: list does not include you (${flow?.approvers?.join(", ")})`,
      403,
    );
  }
}

/**
 * May this person decide a tool.before hook's approval (FOL-167)? The same two
 * rules as a gate — the flow's `approvers:`, and nobody approves a run they
 * started (unless they are the only member) — and one more: there must be a person. A gate's token-bearing
 * doors (an emailed link, an event) carry no actor and pass assertMayDecide;
 * an approval has no such door, so a decision with no address is refused
 * here rather than waved through. Throws 403 with the rule that refused.
 */
export function assertMayDecideApproval(
  tenant: string,
  workspace: string,
  run: RunRecord,
  decision: "approve" | "reject",
  actor: { email?: string | null; role?: string | null; sole?: boolean } | null | undefined,
): void {
  const email = (actor?.email ?? "").trim().toLowerCase();
  if (!email || !email.includes("@")) {
    throw new ApprovalError("an approval is decided by a person — signed in, or with their own `foldrun login` — not by an API key made by hand", 403);
  }
  assertMayDecide(tenant, workspace, run, { decision, by: "", actor: { email, role: actor?.role ?? null, sole: actor?.sole === true } });
}

/** Who may answer an agent.before hook's question (FOL-794): a person foldrun
 *  can name, under the flow's approvers: and the second-person rule — or the
 *  approve_within: clock (always a no), or whoever runs the flow at this
 *  computer's own terminal, when the flow names no approvers. */
function assertMayDecideHookGate(tenant: string, workspace: string, run: RunRecord, d: ApprovalDecision): void {
  if (d.system) {
    if (d.decision !== "reject") throw new ApprovalError("only a person approves a hook's question", 403);
    return;
  }
  if (d.local && !d.actor) {
    const approvers = readRunFlow(tenant, workspace, run, true)?.approvers;
    if (d.decision === "approve" && run.startedBy) throw new ApprovalError("this run was started by a named person, and nobody approves a run they started — an answer at this terminal could be theirs; decide it on the platform", 403);
    if (d.decision === "approve" && approvers?.length) throw new ApprovalError(`this flow names who may approve it (${approvers.join(", ")}), and an answer at this terminal carries no identity to check — run it on the platform`, 403);
    return;
  }
  assertMayDecideApproval(tenant, workspace, run, d.decision, d.actor);
}

/** What agent.before hooks ask, one line each: `name: why`. */
export function startAskText(gate: Pick<StepGate, "asks">): string {
  return (gate.asks ?? []).map((a) => `${a.hook}: ${a.reason}`).join("\n");
}

/**
 * A gate that ran out of time. `approve_within:` in the flow file stamps a
 * deadline when the run parks; past it, the gate is rejected and the run
 * fails, exactly as if a person had said no.
 *
 * Rejection, not approval, is the only safe way for a clock to answer a
 * question a person was asked. The whole reason the step is parked is that
 * someone wanted to look at it first.
 *
 * Returns whether it acted. Called from the same sweep that closes abandoned
 * runs, so an expiry needs nothing running of its own.
 */
export async function expireStaleGate(
  tenant: string,
  workspace: string,
  run: RunRecord,
  now = Date.now(),
): Promise<boolean> {
  if (run.status !== "awaiting-approval" || !run.approveBy) return false;
  if (now < new Date(run.approveBy).getTime()) return false;
  // A step waiting on `wait: event` is not waiting on a person and is not
  // this deadline's business.
  // A budget gate (FOL-669) expires as a stop, by the id this read saw: a
  // gate answered and another opened since is not this deadline's.
  const budget = run.steps.find((s) => budgetGateOpen(s))?.budgetGate;
  if (budget) {
    try {
      await decideApproval(tenant, workspace, run.id, {
        decision: "reject",
        gate: budget.id,
        system: true,
        by: "automatically — nobody answered in time",
        reason: `no decision within the flow's approve_within: (due ${run.approveBy})`,
      });
    } catch (err) {
      if ((err as { status?: number }).status === 409) return false;
      throw err;
    }
    return true;
  }
  // A hook's question (FOL-794) is answered only by name, the clock's no
  // included: each one this deadline was for. One opened later in the same
  // group carries its own, and the run's is the latest of them.
  const asked = run.steps.filter((s) => hookGateOpen(s)).map((s) => s.gate!.id);
  if (asked.length) {
    let any = false;
    for (const gate of asked) {
      try {
        await decideApproval(tenant, workspace, run.id, {
          decision: "reject",
          gate,
          dueBy: run.approveBy,
          system: true,
          by: "automatically — nobody answered in time",
          reason: `no decision within the flow's approve_within: (due ${run.approveBy})`,
        });
        any = true;
      } catch (err) {
        if ((err as { status?: number }).status !== 409) throw err;
      }
    }
    return any;
  }
  if (!run.steps.some((s) => s.status === "awaiting-approval" && s.waitFor !== "event")) return false;
  try {
    await decideApproval(tenant, workspace, run.id, {
      decision: "reject",
      // FOL-793: only the gates this deadline was for — gates answered and
      // replaced since carry a deadline of their own.
      dueBy: run.approveBy,
      system: true,
      by: "automatically — nobody answered in time",
      reason: `no decision within the flow's approve_within: (due ${run.approveBy})`,
    });
  } catch (err) {
    // FOL-793: a person's answer claimed first wins; the clock writes nothing.
    if ((err as { status?: number }).status === 409) return false;
    throw err;
  }
  return true;
}

/**
 * Release a run parked on `wait: event` with what arrived. The payload is
 * stored on the step — not as an approval note, which is a person's
 * guidance and capped as such — and the release itself is an approval
 * "by an external event", so the record reads the same way whichever door
 * a park was opened through.
 *
 * Only steps waiting on an event are released: a run that is also asking a
 * person a question keeps asking.
 *
 * `by` names who delivered it when that is known — a signed-in person or a
 * key through the dashboard's approve route — and `step` releases one
 * waiting step rather than all of them.
 */
const EVENT_WAIT_LINE = "waiting for an external event — release it with POST ";

/**
 * What a presented event token opens on a run (30 Oct 2026): `known` when
 * it is a real token of this run — one of its parks, or the old per-run
 * form — and `steps`, the waiting steps it releases now (none: a 409, the
 * gate it was for is no longer waiting).
 *
 * With `step` (the `&step=` every URL printed since carries), the token is
 * that step's, bound to the moment it parked: the `t` of its "waiting for an
 * external event" line. It releases that step only while that park is the
 * step's current one — a released step is no longer waiting, and a step
 * parked again (a loop) has a new `t` — so a URL handed out for one gate
 * opens neither a later gate nor a later park.
 *
 * Without `step`, the per-run token URLs carried before then. It releases
 * only a step still waiting under such a URL — its park line has no
 * `step=` — so a run parked when this shipped can still be released, and
 * nothing parked since can be released by the old form.
 */
export function eventGatesFor(
  tenant: string,
  workspace: string,
  run: RunRecord,
  presented: string,
  step: number | null,
): { known: boolean; steps: number[] } {
  const none = { known: false, steps: [] as number[] };
  if (!presented) return none;
  const same = (want: string) => {
    const a = Buffer.from(presented), b = Buffer.from(want);
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  };
  const parks = (i: number) => (run.steps[i]?.events ?? []).filter((e) => e?.text?.startsWith(EVENT_WAIT_LINE));
  const waiting = (i: number) => {
    const s = run.steps[i];
    return !!s && s.status === "awaiting-approval" && s.waitFor === "event" && !budgetGateOpen(s) && !hookGateOpen(s);
  };
  if (step !== null) {
    const lines = parks(step);
    const hit = lines.findIndex((e) => same(eventToken(tenant, workspace, run.id, { step, at: e.t })));
    if (hit < 0) return none;
    // Only the step's latest park is open, and only while it waits.
    return { known: true, steps: hit === lines.length - 1 && waiting(step) ? [step] : [] };
  }
  if (!same(eventToken(tenant, workspace, run.id))) return none;
  const legacy: number[] = [];
  for (let i = 0; i < run.steps.length; i++) {
    const last = parks(i).at(-1);
    if (last && waiting(i) && !/[?&]step=\d/.test(last.text)) legacy.push(i);
  }
  return { known: true, steps: legacy };
}

export async function deliverEvent(
  tenant: string,
  workspace: string,
  runId: string,
  payload: string,
  opts: { by?: string; step?: number } = {},
): Promise<{ run: RunRecord; steps: number[] }> {
  const run = readRun(tenant, workspace, runId);
  if (!run) throw new ApprovalError("run not found", 404);
  const waiting = run.steps
    .map((s, i) => ({ s, i }))
    .filter(({ s, i }) => s.status === "awaiting-approval" && s.waitFor === "event" && !budgetGateOpen(s) && !hookGateOpen(s) && (opts.step === undefined || opts.step === i));
  if (waiting.length === 0) {
    throw new ApprovalError(opts.step === undefined ? "this run is not waiting for an event" : `${run.steps[opts.step]?.agent ?? `entry ${opts.step} of the run`} is not waiting for an event`, 409);
  }
  for (const { s } of waiting) s.eventPayload = payload.slice(0, 20_000);
  await writeRunAsync(tenant, workspace, run);
  let decided: number[] = [];
  for (const { i } of waiting) {
    const out = await decideApproval(tenant, workspace, runId, { decision: "approve", step: i, system: true, by: opts.by ?? "by an external event" });
    decided = decided.concat(out.steps);
  }
  return { run: readRun(tenant, workspace, runId) ?? run, steps: decided };
}
