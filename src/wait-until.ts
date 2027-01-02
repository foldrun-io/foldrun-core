// `wait: until <when>`: when the agent may start.
//
// The time is written in the flow, or is a field of what the agent before
// returned (`output: json`), so "post this tomorrow at 7 pm" is one parked
// run that wakes at 7 pm, not a flow that looks every few minutes. A time
// that is missing or unreadable is a problem, never "now": what waits is
// usually outward (a post, a mail), and early cannot be taken back.

import { instantOf } from "./clock.ts";
import { parseDateTime, parseWaitUntil } from "./flow-option-values.ts";

/** As far ahead as a `wait:` goes: a parked run is kept this long. */
export const WAIT_UNTIL_MAX_DAYS = 30;

const shown = (v: unknown) => (v === undefined ? "nothing" : JSON.stringify(v).slice(0, 80));

/** The moment `waitTill` names, in ms, or why there is none. `data` is the previous group's JSON; a time with no
 *  offset is on `timeZone`'s clock. */
export function resolveWaitUntil(waitTill: string, data: unknown, timeZone: string, now = Date.now()): { at: number } | { problem: string } {
  const read = parseWaitUntil(`until ${waitTill}`);
  if (!read || "problem" in read) return { problem: `wait: until ${waitTill} — ${read?.problem ?? "cannot be read"}` };
  const written = parseDateTime(waitTill) !== undefined;
  let value: unknown = waitTill;
  if (!written) {
    if (data === undefined) return { problem: `wait: until ${waitTill} — no agent before this one returned JSON (output: json)` };
    value = data;
    for (const key of waitTill.split(".")) {
      value = value !== null && typeof value === "object" && !Array.isArray(value) && Object.hasOwn(value, key) ? (value as Record<string, unknown>)[key] : undefined;
    }
  }
  const at = typeof value === "string" ? instantOf(value, timeZone) : undefined;
  if (at === undefined) return { problem: `wait: until ${waitTill} — it holds ${shown(value)}, not a date and time like 2027-01-03T19:00 or 2027-01-03T19:00+03:30` };
  if (at > now + WAIT_UNTIL_MAX_DAYS * 86_400_000) return { problem: `wait: until ${waitTill} — ${new Date(at).toISOString()} is more than ${WAIT_UNTIL_MAX_DAYS} days away` };
  return { at };
}
