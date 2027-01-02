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

const WAIT_FIELD_RE = /^[A-Za-z_][\w-]*(?:\.[\w-]+)*$/;
const DATE_TIME_RE = /^(\d{4})-(\d\d)-(\d\d)[T ](\d\d):(\d\d)(?::(\d\d)(\.\d+)?)?\s*(Z|[+-]\d\d:?\d\d)?$/i;

/** A written date and time: the wall clock as if it were UTC, and the offset in minutes, or null when none was
 *  written. Undefined for anything else: a date alone, 30 February, 25:00. */
export function parseDateTime(text: string): { wall: number; offset: number | null } | undefined {
  const m = text.trim().match(DATE_TIME_RE);
  if (!m) return undefined;
  const [y, mo, d, h, mi, s] = m.slice(1, 7).map((x) => Number(x ?? 0));
  // A part of a second rounds up to the millisecond: never early.
  const wall = Date.UTC(y, mo - 1, d, h, mi, s) + Number((m[7] ?? ".0").slice(1, 4).padEnd(3, "0")) + (/[1-9]/.test((m[7] ?? "").slice(4)) ? 1 : 0);
  const back = new Date(Date.UTC(y, mo - 1, d, h, mi, s));
  // Date.UTC rolls 30 February over to March: refused instead.
  if (h > 23 || mi > 59 || s > 59 || back.getUTCMonth() !== mo - 1 || back.getUTCDate() !== d || back.getUTCFullYear() !== y) return undefined;
  if (!m[8]) return { wall, offset: null };
  if (/^z$/i.test(m[8])) return { wall, offset: 0 };
  const hh = Number(m[8].slice(1, 3));
  const mm = Number(m[8].slice(-2));
  if (hh > 14 || mm > 59 || (hh === 14 && mm > 0)) return undefined;
  return { wall, offset: (m[8][0] === "-" ? -1 : 1) * (hh * 60 + mm) };
}

/** `wait: until <when>`: a date and time, or the field of the previous agent's JSON that holds one. Null when the
 *  value is not an `until`; a problem when it is one that cannot be read. */
export function parseWaitUntil(value: string): { at: string } | { field: string } | { problem: string } | null {
  const m = value.trim().match(/^until(?:\s+(.*))?$/i);
  if (!m) return null;
  const when = (m[1] ?? "").trim().replace(/^(["'])(.*)\1$/, "$2").trim();
  if (parseDateTime(when)) return { at: when };
  if (WAIT_FIELD_RE.test(when)) return { field: when };
  return { problem: "until is followed by a date and time (2027-01-03T19:00), or the field of the previous agent's JSON that holds one (publish_at)" };
}

/** Can an agent of `group` read a time (or a list) from the JSON of one before it? */
export const dataBefore = (steps: { group: number; output?: string; subflow?: string }[], group: number): boolean =>
  steps.some((s) => s.group < group && (s.output === "json" || !!s.subflow));

/** What a `wait:` value may be, in one line. */
export const WAIT_VALUES = "event, or a duration: 90s, 30m, 4h, 3d, or until a time: until 2027-01-03T19:00, until publish_at";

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
