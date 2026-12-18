/** A wait uses the common duration syntax and is capped at 30 days. */
export function parseWait(value: string): number | undefined {
  const secs = parseDuration(value);
  return secs === undefined ? undefined : Math.min(secs, 30 * 86400);
}

/** Parse a number of seconds or a duration such as 90s, 30m, 4h, or 3d. */
export function parseDuration(value: string): number | undefined {
  const m = value.trim().match(/^(\d+(?:\.\d+)?)\s*([smhd]?)$/i);
  if (!m) return undefined;
  const mult = { "": 1, s: 1, m: 60, h: 3600, d: 86400 }[m[2].toLowerCase() as "" | "s" | "m" | "h" | "d"];
  return wholeSeconds(Number(m[1]) * mult);
}

/** Round a finite positive duration to whole seconds, with a minimum of one. */
export function wholeSeconds(secs: number): number | undefined {
  return Number.isFinite(secs) && secs > 0 ? Math.max(1, Math.round(secs)) : undefined;
}

/** The path of a `when: rows of <path>` condition, or null for a result marker. */
export function whenRowsPath(when: string): string | null {
  const m = when.trim().match(/^rows\s+of\s+(\S.*)$/i);
  return m ? m[1].trim() : null;
}

/** Commas separating inputs, excluding commas inside glob braces. */
export function* inputSeparators(value: string): Generator<number> {
  let depth = 0;
  for (let i = 0; i < value.length; i++) {
    const ch = value[i];
    if (ch === "{") depth++;
    else if (ch === "}") depth = Math.max(0, depth - 1);
    else if (ch === "," && depth === 0) yield i;
  }
}

/** Keep empty entries so the check can name them. */
export function splitInputs(value: string): string[] {
  if (!value.trim()) return [];
  const out: string[] = [];
  let start = 0;
  for (const end of inputSeparators(value)) {
    out.push(value.slice(start, end).trim());
    start = end + 1;
  }
  return [...out, value.slice(start).trim()];
}
