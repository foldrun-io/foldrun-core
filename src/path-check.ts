import path from "node:path";
import { GLOB_ALTERNATIVES, globMatcher } from "./engine-tools.ts";
import { whenRowsPath } from "./flow-option-values.ts";
import { nearestField } from "./nearest-field.ts";
import type { FlowStep } from "./store.ts";

const PREFIX = /^(?:project|workspace)\//;

function tokens(text: string) {
  return Array.from(text.matchAll(/(?:^|[\s(`;|&<>])(?:"((?:project|workspace)\/[^"\r\n]+)"|'((?:project|workspace)\/[^'\r\n]+)'|`((?:project|workspace)\/[^\x60\r\n]+)`|((?:project|workspace)\/[^\s"'\x60,;()|&<>]+))/g),
    m => m[1] ?? m[2] ?? m[3] ?? m[4]);
}

function commandPaths(text: string): string[] {
  return Array.from(text.matchAll(/(?:^|[\s()\x60;|&<>])(?:"((?:project|workspace)\/(?:\\[^\r\n]|[^"\\\r\n])+)"|'((?:project|workspace)\/[^'\r\n]+)'|\x60((?:project|workspace)\/[^\x60\r\n]+)\x60|((?:project|workspace)\/[^\s"'\x60;()|&<>]+))/g),
    m => m[1]?.replace(/\\(["\\$\x60])/g, "$1") ?? m[2] ?? m[3] ?? m[4]);
}

export function projectPathReferences(text: string): string[] {
  return tokens(text).map(token => token.replace(/[.:!?]+$/, ""));
}

export function stepPathReferences(step: FlowStep, optionLine?: (key: string) => number | undefined) {
  const ref = (value: string, target: string, key?: string, patterns = true) => ({
    value, patterns, target: path.posix.normalize(target), line: (key ? optionLine?.(key) : undefined) ?? step.line,
  });
  const resolve = (value: string, key?: string, base = "", patterns = true) =>
    ref(value, PREFIX.test(value) ? value.replace(PREFIX, "") : base + value, key, patterns);
  const agent = `agents/${step.agent}/`;
  const verify = /^file:\s*(.+)$/i.exec(step.verify ?? "")?.[1].trim().replace(/^["']|["']$/g, "");
  const rows = whenRowsPath(step.when ?? "");
  return [
    ...(step.inputs ?? []).map(value => ref(value, value, "inputs")),
    ...(step.preview ?? []).map(value => resolve("storage/" + value, "preview")),
    ...(step.schemaPath ? [resolve(step.schemaPath.replace(/^\.\.\/\.\.\//, ""), "schema", "", false)] : []),
    ...(verify ? [resolve(verify, "verify", agent, false)] : []),
    ...(step.eachPath ? [resolve(step.eachPath, "each", agent, false)] : []),
    ...(rows ? [resolve(rows, "when", agent, false)] : []),
    ...commandPaths(step.run ?? "").map(value => resolve(value, "run")),
    ...projectPathReferences(step.instruction ?? "").map(value => resolve(value)),
  ];
}

const GLOB_SCAN_BUDGET = 2_000_000;
const SUGGESTION_BUDGET = 2_000_000;

export function projectPathCheck(paths: readonly string[]) {
  const known = new Set(paths.map(p => p.replace(/\/$/, "")));
  const children = new Map<string, string[]>();
  for (const rel of known) {
    const folder = path.posix.dirname(rel);
    const entries = children.get(folder) ?? [];
    entries.push(path.posix.basename(rel));
    children.set(folder, entries);
  }
  const sorted = [...known].sort();
  let budget = GLOB_SCAN_BUDGET;
  let suggestionsLeft = SUGGESTION_BUDGET;
  const spendSuggestion = (work: number) => (suggestionsLeft -= work) >= 0;
  const lowerBound = (prefix: string) => {
    let from = 0;
    let to = sorted.length;
    while (from < to) {
      const mid = Math.floor((from + to) / 2);
      if (sorted[mid] < prefix) from = mid + 1;
      else to = mid;
    }
    return from;
  };
  const checked = new Map<string, string | null>();
  return (raw: string, patterns = true): string | null => {
    const cacheKey = patterns ? raw : "\0" + raw;
    if (checked.has(cacheKey)) return checked.get(cacheKey)!;
    // A run can fill placeholders. Only check paths known at authoring time.
    if (!raw || /\$|{{|^\.\.(?:\/|$)|^\//.test(raw) || raw === ".") return null;
    const target = raw.replace(/\/$/, "");
    let closest: string | null = null;
    if (!known.has(target)) {
      const glob = patterns ? /[*?\[{]/.exec(target) : null;
      if (glob) {
        // Charge compile and match work to one budget for the whole scan.
        // An unfinished check cannot establish that the glob has no match.
        const prefix = target.slice(0, glob.index);
        const from = lowerBound(prefix);
        if (sorted[from]?.startsWith(prefix)) {
          const braces = target.includes("{");
          const size = target.length * (braces ? GLOB_ALTERNATIVES : 1);
          budget -= size * (braces ? target.length : 1);
          if (budget < 0) return null;
          try {
            const matches = globMatcher(target);
            const recursive = target.includes("**/");
            for (let i = from; i < sorted.length && sorted[i].startsWith(prefix); i++) {
              const candidate = sorted[i];
              const width = candidate.length + 1;
              budget -= size * width * (recursive ? width : 1);
              if (budget < 0) return null;
              if (matches(candidate)) {
                checked.set(cacheKey, null);
                return null;
              }
            }
          } catch {
            return null; // The field's own validator reports malformed globs.
          }
        }
      }
      let candidate = glob ? target.slice(0, glob.index) : target;
      if (candidate.endsWith("/")) candidate = candidate.slice(0, -1);
      for (; candidate && candidate !== "."; candidate = path.posix.dirname(candidate)) {
        if (known.has(candidate)) {
          closest = candidate;
          break;
        }
        const parent = path.posix.dirname(candidate);
        const match = suggestionsLeft > 0
          ? nearestField(path.posix.basename(candidate), children.get(parent) ?? [], spendSuggestion)
          : null;
        if (match) {
          closest = parent === "." ? match : parent + "/" + match;
          break;
        }
      }
      closest ??= "";
    }
    checked.set(cacheKey, closest);
    return closest;
  };
}
