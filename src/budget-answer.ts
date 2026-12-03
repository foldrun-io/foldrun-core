// One answer per budget gate (FOL-669, Codex round 4).
//
// A budget gate can be answered from several places at once: a person on
// the run page, the terminal, the approve_within: expiry sweep. Each of them
// reads the run, decides and writes the whole record, so two answers could
// both pass their checks and the last write won: an approval could undo a
// stop that had already been told to the person who stopped it.
//
// The answer is therefore claimed first, in a place where only one claim can
// ever land: a row inserted only when absent (records port `stepClaim`, the
// run_step_state table), or, without a database, a file linked into place
// only when absent. The claim is the answer; the run record is where it is
// shown. Whoever loses the claim is told the gate was already answered and
// writes nothing. A driver that finds a gate still open on the record reads
// the claim and lays it on, so a record written over by an older copy still
// ends with the answer the person was given.

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { records } from "./records.ts";
import { readRunStamped, workspaceDir, writeRunIfUnchanged, type RunRecord } from "./store.ts";
import { platform } from "./platform.ts";
import { budgetGateOpen, budgetStopText, usd } from "./run-budget.ts";

/** The one answer a budget gate gets. */
export interface BudgetAnswer {
  /** The gate it answers. */
  gate: string;
  /** This answer's own id: whoever wrote it knows it was theirs. */
  id: string;
  decision: "approve" | "reject";
  /** The ceiling a raise sets, USD; absent: continue once (or a stop). */
  raisedTo?: number;
  /** Who, as the gate stores it. */
  who: string;
  /** How the step's history says it ("by a human", "in the terminal"). */
  byText: string;
  /** A stop's reason, when one was given. */
  note?: string;
  at: string;
}

const KIND = "budget-answer";
const SAFE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,120}$/;

function claimFile(tenant: string, workspace: string, runId: string, gate: string): string {
  if (!SAFE.test(runId) || !SAFE.test(gate)) throw new Error("budget answer: unsafe run or gate id");
  return path.join(workspaceDir(tenant, workspace), "runs", runId, "budget-answers", `${gate}.json`);
}

function asAnswer(v: unknown): BudgetAnswer | null {
  if (!v || typeof v !== "object") return null;
  const a = v as BudgetAnswer;
  return typeof a.gate === "string" && typeof a.id === "string" && (a.decision === "approve" || a.decision === "reject") ? a : null;
}

export function newBudgetAnswerId(): string {
  return `ba-${crypto.randomBytes(8).toString("hex")}`;
}

/**
 * Claim the gate's one answer. Returns the answer that holds: `a` itself when
 * this call won, else the one already there. Never two.
 */
export async function claimBudgetAnswer(tenant: string, workspace: string, runId: string, a: BudgetAnswer): Promise<BudgetAnswer> {
  const port = records(tenant, workspace);
  if (port?.async?.stepClaim) {
    if (!SAFE.test(runId) || !SAFE.test(a.gate)) throw new Error("budget answer: unsafe run or gate id");
    const held = asAnswer(await port.async.stepClaim(tenant, workspace, runId, KIND, a.gate, a));
    if (!held) throw new Error("budget answer: the stored claim cannot be read");
    return held;
  }
  const file = claimFile(tenant, workspace, runId, a.gate);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  // Written whole first, then linked into place: link() refuses an existing
  // name, so exactly one claim lands, and a reader never sees half of one.
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(a), { flag: "wx" });
  try {
    fs.linkSync(tmp, file);
    return a;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    const held = asAnswer(JSON.parse(fs.readFileSync(file, "utf8")));
    if (!held) throw new Error("budget answer: the stored claim cannot be read");
    return held;
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

/** The answer claimed for a gate, or null: nobody has answered it. */
export async function storedBudgetAnswer(tenant: string, workspace: string, runId: string, gate: string): Promise<BudgetAnswer | null> {
  if (!SAFE.test(runId) || !SAFE.test(gate)) return null;
  const port = records(tenant, workspace);
  if (port?.async?.stepClaim && port.async.stepGet) return asAnswer(await port.async.stepGet(tenant, workspace, runId, KIND, gate));
  try {
    return asAnswer(JSON.parse(fs.readFileSync(claimFile(tenant, workspace, runId, gate), "utf8")));
  } catch {
    return null;
  }
}

/**
 * Lay an answer on the run: every step its gate holds and that is still
 * open. Returns the steps it answered (none: already shown, or the gate is
 * not on this record any more). A raise lifts the run's budget; a stop is
 * terminal (`budgetStop`, the held steps skipped, never on-fail or retry).
 */
export function applyBudgetAnswer(run: RunRecord, a: BudgetAnswer): number[] {
  const held = run.steps.map((s, i) => ({ s, i })).filter(({ s }) => budgetGateOpen(s) && s.budgetGate!.id === a.gate);
  if (held.length === 0) return [];
  const gate = held[0].s.budgetGate!;
  const rate = gate.creditsPerUsd ?? null;
  run.budgetAnswers = [...(run.budgetAnswers ?? []).filter((x) => x !== a.id), a.id].slice(-50);
  if (a.decision === "approve") {
    for (const { s } of held) {
      s.status = "pending";
      s.budgetGate = { ...s.budgetGate!, answeredAt: a.at, by: a.who, answer: a.id, ...(a.raisedTo !== undefined ? { raisedTo: a.raisedTo } : {}) };
      s.events.push({
        t: a.at,
        type: "info",
        text: a.raisedTo !== undefined
          ? `continued ${a.byText} — the run's budget is now ${usd(a.raisedTo, rate)} (was ${usd(gate.ceilingUsd, rate)})`
          : `continued once ${a.byText} — the budget stays ${usd(gate.ceilingUsd, rate)}; the run asks again before its next group if it is still over`,
      });
    }
    if (a.raisedTo !== undefined && (run.budgetUsd ?? 0) < a.raisedTo) run.budgetUsd = a.raisedTo;
  } else {
    run.budgetStop ??= { at: a.at, by: a.who, spentUsd: gate.spentUsd, ceilingUsd: gate.ceilingUsd };
    held.forEach(({ s }, n) => {
      s.status = "skipped";
      s.skipReason = "stopped at the budget gate";
      s.budgetGate = { ...s.budgetGate!, by: a.who, answer: a.id };
      s.events.push(n === 0
        ? { t: a.at, type: "error", text: budgetStopText(gate.spentUsd, gate.ceilingUsd, a.byText, a.note, rate) }
        : { t: a.at, type: "info", text: `stopped at the budget gate ${a.byText}` });
    });
  }
  if (run.steps.every((s) => s.status !== "awaiting-approval")) run.approveBy = null;
  return held.map(({ i }) => i);
}

/**
 * Show every claimed answer for the run's open gates on its record — each
 * through layBudgetAnswer's conditional write, never a save from memory, so
 * a stop written meanwhile stands. True when one was shown; the caller then
 * reads the run again (the record is the truth, not its copy).
 */
export async function showClaimedBudgetAnswers(tenant: string, workspace: string, run: RunRecord): Promise<boolean> {
  const gates = new Set(run.steps.filter((s) => budgetGateOpen(s)).map((s) => s.budgetGate!.id));
  let any = false;
  for (const g of gates) {
    const a = await storedBudgetAnswer(tenant, workspace, run.id, g);
    if (a && (await layBudgetAnswer(tenant, workspace, run.id, a)).steps.length) any = true;
  }
  return any;
}

/**
 * Show a claimed answer on the run record, written only over the copy it was
 * laid on (writeRunIfUnchanged): a stop, a park or anything else written in
 * between makes it read again and decide again, so it never puts back what
 * another writer wrote — a run stopped meanwhile stays stopped. Lines the
 * run up again when it was parked and nothing still asks.
 */
export async function layBudgetAnswer(
  tenant: string,
  workspace: string,
  runId: string,
  a: BudgetAnswer,
): Promise<{ run: RunRecord | null; steps: number[]; shown: number[]; held?: boolean; stopped: boolean }> {
  for (let i = 0; i < 20; i++) {
    const got = await readRunStamped(tenant, workspace, runId);
    if (!got) return { run: null, steps: [], shown: [], stopped: false };
    const run = got.run;
    const shownOf = () => run.steps.map((s, n) => ({ s, n })).filter(({ s }) => s.budgetGate?.id === a.gate && s.budgetGate?.answer === a.id).map(({ n }) => n);
    // Already shown (a driver laid it on, and may have finished the run
    // since): this answer held, whatever the run did after it.
    const already = shownOf();
    if (already.length || run.budgetAnswers?.includes(a.id)) return { run, steps: [], shown: already.length ? already : [], held: true, stopped: false };
    if (run.stopRequested || run.status === "completed" || run.status === "failed") return { run, steps: [], shown: [], stopped: true };
    const steps = applyBudgetAnswer(run, a);
    const shown = shownOf();
    if (steps.length === 0) return { run, steps, shown, stopped: false };
    if (!(await writeRunIfUnchanged(tenant, workspace, run, got.stamp))) continue;
    // The parked run's driver gave its slot back: line it up again — to go
    // on, or to finish the stop (it skips the rest and fails the run).
    if (run.parkedAt && run.steps.every((s) => s.status !== "awaiting-approval")) await platform.enqueueResume(tenant, workspace, run.id);
    return { run, steps, shown, stopped: false };
  }
  throw new Error("the run kept changing while its budget answer was written — try again");
}

/** How long a claim may sit unshown before the sweep shows it: its own
 *  writer normally does within milliseconds. */
export const CLAIM_RECOVER_AFTER_MS = 60_000;

/**
 * The sweep's half (reconcileRuns): a parked run whose budget gate has a
 * claimed answer the record never showed — its writer died between the
 * claim and the write — gets it shown and is lined up again. Without this
 * the claim refused every later answer and the run waited for ever.
 */
export async function recoverBudgetAnswers(tenant: string, workspace: string, run: RunRecord, now = Date.now()): Promise<boolean> {
  const gates = new Set(run.steps.filter((s) => budgetGateOpen(s)).map((s) => s.budgetGate!.id));
  let any = false;
  for (const g of gates) {
    const a = await storedBudgetAnswer(tenant, workspace, run.id, g);
    if (!a || now - Date.parse(a.at) < CLAIM_RECOVER_AFTER_MS) continue;
    if ((await layBudgetAnswer(tenant, workspace, run.id, a)).steps.length) any = true;
  }
  return any;
}
