// A new top-level command needs the owner: related options belong in the
// command that already does that job (decision 0002). The list of commands
// is a file the CLI and its tests read; a name that appears in it and was not
// there before is a new command. Moving or reformatting names is not.
import { under, verdict } from "./lib.mjs";

export const id = "top-level-commands";
export const policy = "knowledge/decisions/0002-one-command-per-job.md";

/** Every command name on these lines: quoted strings, else bare words. */
function commandNames(lines) {
  const out = new Set();
  for (const l of lines) {
    const quoted = [...l.matchAll(/["']([^"']+)["']/g)].map((m) => m[1]);
    const found = quoted.length ? quoted : l.split(/[\s,\[\]{}]+/);
    for (const n of found) if (n.trim() && !n.trim().startsWith("#") && !n.trim().startsWith("//")) out.add(n.trim());
  }
  return out;
}

export function check(files, config) {
  const reasons = [];
  for (const f of files.filter((x) => under(x, config.commandLists))) {
    const before = commandNames(f.removed);
    for (const n of commandNames(f.added)) if (!before.has(n)) reasons.push(`${f.path}: new top-level command ${n}`);
  }
  return verdict(reasons, "owner");
}
