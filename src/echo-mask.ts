// Masking what a far end sends back (FOL-679, FOL-681): an endpoint that
// echoes the header it was sent, a token endpoint whose error repeats the
// refresh token, a WebSocket server that says the key back in a frame. Every
// secret the tool was sent is masked in what comes back, raw and in the
// encodings it travels in, before the text reaches a person or a model.

import { encodedForms, redactionsFor, scrubWith } from "./capture.ts";
import { isRecipeValue } from "./secrets.ts";

/** Every string inside a recipe's JSON (redactionsFor applies its own floor). */
function recipeStrings(value: string): string[] {
  const at = value.indexOf(" ");
  let parsed: unknown;
  try {
    parsed = JSON.parse(value.slice(at + 1));
  } catch {
    return [];
  }
  const out: string[] = [];
  const walk = (v: unknown) => {
    if (typeof v === "string") {
      if (v.trim()) out.push(v);
    } else if (v && typeof v === "object") for (const x of Object.values(v)) walk(x);
  };
  walk(parsed);
  return out;
}

/** What came back, with every secret the tool was sent masked: an endpoint
 *  that echoes a header must not hand the key to whoever pressed Test. */
export function scrubber(env: Record<string, string>, names: readonly string[]): (text: string) => string {
  return scrubberOf([redactionList(env, names)]);
}

/** Several sets of values masked as one, longest first across all of them:
 *  applied one after the other, a stored recipe field found inside a fresh
 *  token would break the token's own match (Codex r9). */
export function scrubberOf(lists: readonly (readonly [string, string])[][]): (text: string) => string {
  const red = lists
    .flat()
    .filter(([x], i, all) => all.findIndex(([y]) => y === x) === i)
    .sort((x, y) => y[0].length - x[0].length);
  return (text) => (red.length ? scrubWith(red as [string, string][], text) : text);
}

/** What `scrubber` masks for these values, as [text, name] pairs. */
export function redactionList(env: Record<string, string>, names: readonly string[]): [string, string][] {
  const values: Record<string, string> = {};
  for (const n of names.filter((n) => n in env)) {
    values[n] = env[n];
    // A stored recipe (@oauth2 {…}: a refresh token, a client secret) is
    // masked field by field too: a token endpoint's error may echo one of
    // them alone (Codex r4).
    if (isRecipeValue(env[n])) recipeStrings(env[n]).forEach((v, i) => (values[`${n}#${i}`] = v));
  }
  // One entry at a time: a field that happens to start like a recipe
  // (`@api …`) and does not parse must not throw while an error is shown.
  const red = Object.entries(values).flatMap(([name, v]) => {
    const n = name.replace(/#\d+$/, "");
    // Also as a JSON body escapes it and a form post (a token request)
    // encodes it: a token endpoint's error echoes what it was sent.
    const extra = (x: string) => [JSON.stringify(x).slice(1, -1), new URLSearchParams({ x }).toString().slice(2)];
    try {
      const out = redactionsFor({ [n]: v });
      return out.length ? [...out, ...extra(v).map((x) => [x, n] as [string, string])] : out;
    } catch {
      // A field that starts like a recipe and does not parse: masked as a
      // literal secret, raw and in every encoded form.
      return v.trim() ? [v, ...extra(v), ...encodedForms(v)].map((x) => [x, n] as [string, string]) : [];
    }
  })
    .filter(([x], i, all) => all.findIndex(([y]) => y === x) === i)
    .sort((x, y) => y[0].length - x[0].length); // longest first, as redactionsFor orders them
  return red as [string, string][];
}

