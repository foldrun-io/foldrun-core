// How long an agent's ask_person may wait, read from its frontmatter. Kept apart from operator.ts (which loads the
// Agent SDK) so the scanner can read it (FOL-698, config/ask-paid-wait).

export const ASK_DEFAULT_SEC = 30 * 60;
export const ASK_MAX_SEC = 24 * 60 * 60;

/** `ask: {timeout: 2h}` in an agent's frontmatter → seconds, clamped. */
export function askTimeoutSec(front: Record<string, unknown>): number {
  const raw = (front.ask as { timeout?: unknown } | undefined)?.timeout;
  const sec = parseDuration(raw);
  return sec === null ? ASK_DEFAULT_SEC : Math.min(Math.max(sec, 30), ASK_MAX_SEC);
}

/** "90s", "30m", "2h", "1d" or a number of seconds; null when unreadable. */
export function parseDuration(raw: unknown): number | null {
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) return raw;
  if (typeof raw !== "string") return null;
  const m = raw.trim().match(/^(\d+(?:\.\d+)?)\s*(s|m|h|d)?$/i);
  if (!m) return null;
  const mult = { s: 1, m: 60, h: 3600, d: 86400 }[(m[2] ?? "s").toLowerCase() as "s" | "m" | "h" | "d"];
  return Math.round(Number(m[1]) * mult);
}
