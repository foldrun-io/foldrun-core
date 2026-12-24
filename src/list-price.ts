// A model's list price, from the one list the wallet charge is made from
// (platform.modelPrice, the operator's console): before the margin, whoever
// pays: whatever charges from it adds the margin, once. Null when the list
// does not name the model, or there is no list (the CLI). Never a guess: a
// rate guessed from a model's name (step-exec.ts knownPrice) only fills in
// for a helper model beside listed ones, and the cost then says it is an estimate.
import type { TokenPrice } from "./catalog.ts";
import { isSupplyProvider, supplyModelId } from "./model-supply.ts";
import { spendCost, type ModelSpend } from "./model-spend.ts";
import { platform, type ServedRoute } from "./platform.ts";
import { knownPrice } from "./step-exec.ts";

/** `route`: who served it. A session on no named supply runs on the operator's
 *  own credential, which goes to the provider itself. */
export function listedPrice(provider: string | null | undefined, model: string, route: ServedRoute | undefined = provider ? undefined : "api"): TokenPrice | null {
  if (!platform.modelPrice) return null;
  const at = model.indexOf("/");
  const named = at > 0 && isSupplyProvider(model.slice(0, at)) ? model.slice(0, at) : null;
  // The model's own prefix says whose it is, over the step's provider.
  const from = named ?? provider ?? "anthropic";
  const p = platform.modelPrice(from, supplyModelId(model), route) ?? platform.modelPrice(from, model, route);
  return p && Number.isFinite(p.input) && Number.isFinite(p.output) && p.input >= 0 && p.output >= 0 ? p : null;
}

/** The list for one session: a price once read stands to its end, so a list
 *  that cannot be read later neither changes its cost nor lifts its budget. */
export function sessionPrices(): (model: string) => TokenPrice | null {
  const read = new Map<string, TokenPrice>();
  return (model) => {
    const price = read.get(model) ?? listedPrice(null, model);
    if (price) read.set(model, price);
    return price;
  };
}

/** A session's cost at list price, else the SDK's own figure, marked as the estimate it is. */
export function listedCost(spend: ModelSpend[], sentAs: string | null, sdkCost: number, priceOf = (m: string) => listedPrice(null, m), guess: (model: string) => TokenPrice | null = knownPrice): { costUsd: number; estimated?: true } {
  const known = spend.length ? spendCost(spend, sentAs, priceOf, undefined, guess) : null;
  return known ? { costUsd: known.usd, ...(known.estimated ? { estimated: true as const } : {}) } : { costUsd: sdkCost, ...(sdkCost > 0 ? { estimated: true as const } : {}) };
}
