// A model's list price, from the one list the wallet charge is made from
// (platform.modelPrice, the operator's console): before the margin, whoever
// pays: whatever charges from it adds the margin, once. Null when the list does not name the model, or there is no list (the
// CLI). Never a guess: a rate guessed from a model's name may stop a runaway
// step (step-exec.ts knownPrice), but is not a cost to record.
import type { TokenPrice } from "./catalog.ts";
import { isSupplyProvider, supplyModelId } from "./model-supply.ts";
import { spendCost, type ModelSpend } from "./model-spend.ts";
import { platform } from "./platform.ts";

export function listedPrice(provider: string | null | undefined, model: string): TokenPrice | null {
  if (!platform.modelPrice) return null;
  const at = model.indexOf("/");
  const named = at > 0 && isSupplyProvider(model.slice(0, at)) ? model.slice(0, at) : null;
  // The model's own prefix says whose it is, over the step's provider.
  const from = named ?? provider ?? "anthropic";
  const p = platform.modelPrice(from, supplyModelId(model)) ?? platform.modelPrice(from, model);
  return p && Number.isFinite(p.input) && Number.isFinite(p.output) && p.input >= 0 && p.output >= 0 ? p : null;
}

/** A session's cost at list price, else the SDK's own figure, marked as the estimate it is. */
export function listedCost(spend: ModelSpend[], sentAs: string | null, sdkCost: number): { costUsd: number; estimated?: true } {
  const known = spend.length ? spendCost(spend, sentAs, (m) => listedPrice(null, m)) : null;
  return known ? { costUsd: known.usd, ...(known.estimated ? { estimated: true as const } : {}) } : { costUsd: sdkCost, ...(sdkCost > 0 ? { estimated: true as const } : {}) };
}
