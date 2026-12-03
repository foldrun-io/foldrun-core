// Money as people see it (owner, 3 Dec 2026: credits, not dollars). The
// wallet and every stored figure stay in USD; a surface converts at the
// console's rate, `billing.credits_per_usd` (100 when 1 credit = $0.01),
// read by the platform and handed here. No rate in code: unset, an amount
// shows in dollars as before. Pure, no imports — the dashboard's client
// components and the CLI use the same functions.

/** A rate a surface may use: a positive finite number, else null. */
export function creditsRateOf(rate: unknown): number | null {
  return typeof rate === "number" && Number.isFinite(rate) && rate > 0 ? rate : null;
}

/** USD as whole credits at `rate` (rounded to the nearest credit). */
export function usdToCredits(usd: number, rate: number): number {
  return Math.round(usd * rate);
}

/** Credits typed by a person back to USD at `rate`. */
export function creditsToUsd(credits: number, rate: number): number {
  return credits / rate;
}

/** "1,240 credits" at a rate, else "$12.40". */
export function formatMoney(usd: number, rate?: number | null): string {
  const r = creditsRateOf(rate);
  if (r === null) return `$${usd.toFixed(2)}`;
  const n = usdToCredits(usd, r);
  return `${n.toLocaleString("en-US")} ${n === 1 ? "credit" : "credits"}`;
}
