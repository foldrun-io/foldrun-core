import { budgetProblem, parseBudget } from "./budget.ts";
import { type CapLayer } from "./caps.ts";
import { parseDuration } from "./flow-option-values.ts";
import { callCapLayer } from "./limits.ts";
import { readCompute } from "./resources.ts";

export const MAX_TURNS_CAP = 500;
export const SIZES = ["small", "large", "heavy"] as const;

export function turnCap(raw: unknown): number | undefined {
  if (typeof raw !== "number" && (typeof raw !== "string" || !/^\d+$/.test(raw.trim()))) return undefined;
  const turns = Number(raw);
  return Number.isInteger(turns) && turns >= 1 && turns <= MAX_TURNS_CAP ? turns : undefined;
}

export function sizeCap(raw: unknown): number | undefined {
  return SIZES.findIndex((size) => size === raw) + 1 || undefined;
}

/** The shared frontmatter caps used by the runner and check. Budget keys
 *  carry their window so a daily pool and a per-run allowance remain distinct. */
export function configCapLayer(
  source: string,
  front: Record<string, unknown> | undefined,
  budgetPeriod: "run" | "month" = "run",
  computeScope: "pool" | "agent" = "pool",
): CapLayer {
  const raw = front ?? {};
  const budget = parseBudget(raw.budget, budgetPeriod);
  const values = {
    ...callCapLayer(source, raw.limits, "limits.").values,
    timeout: raw.timeout === null ? null : typeof raw.timeout === "string" || typeof raw.timeout === "number" ? parseDuration(String(raw.timeout)) : undefined,
    max_turns: raw.max_turns === null ? null : turnCap(raw.max_turns),
    size: raw.size === null ? null : sizeCap(raw.size),
    network_enforce: typeof raw.network_enforce === "boolean" ? (raw.network_enforce ? 0 : 1) : undefined,
    ...(budget ? { [`budget (${budget.period})`]: budget.usd }
      : raw.budget !== undefined && !budgetProblem(raw.budget, [budgetPeriod]) ? { [`budget (${budgetPeriod})`]: null } : {}),
    ...Object.fromEntries(Object.entries(readCompute(raw.compute, computeScope).value).map(([key, value]) => [`compute.${key}`, value])),
  };
  return { source, values };
}

