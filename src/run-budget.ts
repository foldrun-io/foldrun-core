// A run's budget pauses and asks (FOL-669, plan: foldrun-infra
// docs/run-budget-plan.md).
//
// A flow's `budget:` — or a start's own `budget` — is a checkpoint before the
// next group: when the run has spent it, the steps about to start wait at a
// budget gate until a person continues (once, or with more) or stops. Never
// a share per step, never a stop mid-turn: the even split this replaced
// starved the last steps of a flow (21 Sep 2026), and a step in flight is
// money already committed.
//
// Pure helpers the runner, the approval decision and the routes share.

import type { BudgetGate, RunRecord, StepRecord } from "./store.ts";
import { capRefusal, resolveCaps } from "./caps.ts";
import { platform } from "./platform.ts";
import { creditsRateOf, formatMoney } from "./credits.ts";

/** The largest budget a run may have, USD — a raise included. A typo's guard, not a price. */
export const BUDGET_MAX_USD = 100_000;

/** Whole cents: money is compared in cents (lessons, FOL-413). */
export const toCents = (usd: number): number => Math.round(usd * 100) / 100;

/** What is wrong with a budget amount from a person (a start's `budget`, a
 *  gate's `raise`), or null when it is fine. `null` is "none" only where
 *  `allowNull`. */
export function budgetAmountProblem(v: unknown, what: "budget" | "raise", allowNull = false): string | null {
  if (v === null && allowNull) return null;
  if (typeof v !== "number" || !Number.isFinite(v)) return `${what} is an amount in USD${allowNull ? ", or null for none" : ""}`;
  if (toCents(v) < 0.01) return `${what} is at least $0.01`;
  if (v > BUDGET_MAX_USD) return `${what} is at most $${BUDGET_MAX_USD.toLocaleString("en")}`;
  return null;
}

/** Validate a budget at launch. Approval of a later budget gate is a distinct decision. */
export function runBudgetOverride(raw: unknown, ceiling: number | null): number | undefined {
  if (raw === undefined) return undefined;
  const budget = raw === null || typeof raw === "number" && Number.isFinite(raw) ? raw : undefined;
  const { raised } = resolveCaps([
    { source: "configuration", values: { budget: ceiling } },
    { source: "run", values: { budget } },
  ]);
  const maximum = ceiling === null ? undefined : `$${ceiling.toLocaleString("en", { minimumFractionDigits: 2, maximumFractionDigits: 6, useGrouping: false })}`;
  if (budget === null || raised.length) throw capRefusal("budget", maximum);
  const problem = budgetAmountProblem(raw, "budget");
  if (problem || budget === undefined || budget < 0.01) {
    throw Object.assign(new Error(problem ?? "budget is at least $0.01"), { status: 400, code: "cap_override", cap: "budget", ceiling: maximum });
  }
  // Currency metering uses cents. Preserve a fractional request when rounding
  // it to cents would move the launch cap above the amount the caller set.
  return Math.min(toCents(budget), budget);
}

/** The steps' own spend: tokens at the list price whoever paid, and the
 *  second model's — whatever each step's status is now (a loop that winds
 *  a step back does not make spend fall). A carried step spent in another run. */
export function budgetTokenSpend(run: Pick<RunRecord, "steps">): number {
  return run.steps.reduce((sum, s) => sum + (s.carriedFrom ? 0 : (s.costUsd ?? 0) + (s.sideCostUsd ?? 0)), 0);
}

/** Spent reaches the budget — compared in whole micro-dollars, the meter's
 *  precision, so $0.70 + $0.10 against $0.80 is at it (floating point made
 *  the sum 0.7999999999999999 and let one more group start). */
export function budgetReached(spentUsd: number, budgetUsd: number): boolean {
  return Math.round(spentUsd * 1e6) >= Math.round(budgetUsd * 1e6);
}

/** What the run has spent, as its budget reads it (platform.budgetSpend). */
export function runBudgetSpent(run: RunRecord): number {
  return platform.budgetSpend ? platform.budgetSpend(run) : budgetTokenSpend(run);
}

/** Recover the launch ceiling from records written before launchBudgetUsd.
 * A gate records what the ceiling was before a run-specific approval. */
export function launchBudgetOf(run: Pick<RunRecord, "launchBudgetUsd" | "budgetAsked" | "budgetFrom" | "budgetUsd" | "steps">): number | null {
  if (run.launchBudgetUsd !== undefined) return run.launchBudgetUsd;
  if (run.budgetAsked !== undefined) return run.budgetAsked;
  if (run.budgetFrom !== "flow") return null;
  const gates = run.steps.flatMap(step => !step.carriedFrom && step.budgetGate ? [step.budgetGate.ceilingUsd] : []);
  return gates.length ? Math.min(...gates) : run.budgetUsd ?? null;
}

/** The budget now: the record's, or a later raise a save from memory has
 *  not caught up with — a raise is never lost to an older copy. */
export function effectiveBudget(run: Pick<RunRecord, "budgetUsd" | "steps">): number | null {
  let b = run.budgetUsd ?? null;
  for (const s of run.steps) {
    // A carried step's raise was another run's answer (a re-run's prefix).
    const r = s.budgetGate?.answeredAt && !s.carriedFrom ? s.budgetGate.raisedTo : undefined;
    if (typeof r === "number" && (b === null || r > b)) b = r;
  }
  return b !== null && b > 0 ? b : null;
}

/** The budget a raise sets: from what had been spent at the gate (or the
 *  budget, if more), plus the raise, in whole cents. */
export function raisedBudget(gate: Pick<BudgetGate, "spentUsd" | "ceilingUsd">, raise: number): number {
  return toCents(Math.max(gate.spentUsd, gate.ceilingUsd) + raise);
}

/** A step held by a budget gate nobody has answered yet. */
export function budgetGateOpen(s: Pick<StepRecord, "status" | "budgetGate">): boolean {
  return s.status === "awaiting-approval" && !!s.budgetGate && !s.budgetGate.answeredAt;
}

/** The console's credits-per-USD (platform), or null: dollars. */
export function creditsRate(): number | null {
  try {
    return creditsRateOf(platform.creditsPerUsd?.() ?? null);
  } catch {
    return null;
  }
}

/** An amount as people see it: "240 credits" at the console's rate (or the
 *  rate given, a gate's own), else "$2.40". */
export const usd = (n: number, rate: number | null = creditsRate()): string => formatMoney(n, rate);

/** The line a held step's trail gets when the gate opens. */
export function budgetPauseText(spent: number, ceiling: number, steps: number, rate: number | null = creditsRate()): string {
  return `paused: the run has spent ${usd(spent, rate)} of its ${usd(ceiling, rate)} budget — waiting for a person to continue (once, or with more) or stop before ${steps === 1 ? "this agent starts" : `these ${steps} agents start`}`;
}

/** The error a stop writes: "over budget" is what failure.ts reads as kind `budget`. */
export function budgetStopText(spent: number, ceiling: number, by: string, reason?: string, rate: number | null = creditsRate()): string {
  return `over budget — ${usd(spent, rate)} spent of the run's ${usd(ceiling, rate)} budget; stopped at the budget gate ${by}${reason ? `: ${reason.slice(0, 200)}` : ""}`;
}

/** A new gate's id. */
export function newBudgetGateId(): string {
  return `bg-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}
