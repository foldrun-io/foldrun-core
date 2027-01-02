// Orchestration patterns as markdown edits.
//
// Each pattern a person can reach for — chain a step, run one in parallel,
// route on a verdict, fan out, loop until a critic approves, gate on a
// human, ask a question first, wait, rescue a failure — is a small, exact
// change to a flow file. So is each change to an agent's team: a sub-agent
// delegated to (`subagents:`), a colleague consulted (`agents:`), permission
// to ask a person mid-step (`ask` in `tools:`). This module is those edits,
// once, for every surface that makes them: the dashboard's flow canvas today,
// the CLI's verbs next.
//
// Every edit is line-level surgery. Flow edits compose core's own rewrites
// where one exists (addFlowStep, reorderFlowSteps), so every surface writes
// the same file for the same gesture; what has no rewrite yet — an option
// updateFlowStep does not manage (ask:, wait:, on-fail:, each: rows/items),
// the `!` marker — is done here one step's lines at a time and re-parsed: an
// edit the parser then flags on that step is refused, never written. Agent
// edits touch only the frontmatter lines they name, so comments, key order
// and the prose survive byte for byte — never a YAML re-dump.
//
// Pure: string in, string out. The caller reads and writes the file.

import { assertSafeName } from "./places.ts";
import { parseFlow, addFlowStep, reorderFlowSteps, parseWait, parseWaitUntil, WAIT_VALUES, splitInputs, STEP_OPTION_KEYS, removedStepOption, parseRetry, STEP_RE, unquote, whenRowsPath, normalizeUntilLine, MARKDOWN_BLOCK_RE, stepGateConflicts, type FlowStep } from "./store.ts";
import { STEP_OPTIONS } from "./frontmatter-fields.ts";
import { parseStepLimits } from "./limits.ts";
import { joinGroup, splitToRail, type Groups } from "./arrange.ts";
import { lintFlow } from "./flow-lint.ts";
import { toLF, asRaw } from "./eol.ts";
import { removalImpact, stepLabel, type RemovalImpact } from "./step-removal.ts";
export { yamlScalar } from "./frontmatter-text.ts";
import { keySpan, InlineBlockError, yamlScalar } from "./frontmatter-text.ts";

// ---------- flow files ----------

/** A flow's steps as groups of indices into its parsed steps — what
 *  reorderFlowSteps and the arrange helpers take. */
export function flowGroups(steps: FlowStep[]): Groups {
  const map = new Map<number, number[]>();
  steps.forEach((s, i) => map.set(s.group, [...(map.get(s.group) ?? []), i]));
  return [...map.entries()].sort((a, b) => a[0] - b[0]).map(([, v]) => v);
}

/** The step options a pattern writes. Everything else in a step stays the
 *  author's (and updateFlowStep's) business. */
export const PATTERN_OPTION_KEYS = [
  "ask", "wait", "on-fail", "each", "max", "loop", "until", "verify", "case", "else", "when", "retry", "approve",
  // run: (FOL-667) — the command pattern: the step runs this command in its agent's sandbox, no model.
  "run",
] as const;
/** Every option an agent line may carry — the agent's rules in this flow,
 *  as the dashboard's rules panel and `foldrun flow set` write them. One
 *  list: STEP_OPTIONS in frontmatter-fields.ts, less the legacy spellings
 *  (`onfail:` is read, `on-fail:` is written). The `?` and `!` markers are
 *  not options: `optional` and `approve` edits set them. */
export const RULE_OPTION_KEYS: readonly string[] = STEP_OPTIONS.filter((o) => !o.legacy).map((o) => o.key);
export type PatternOptionKey = (typeof PATTERN_OPTION_KEYS)[number];
export type RuleOptionKey = PatternOptionKey | "output" | "schema" | "parallel" | "max_turns" | "limits" | "timeout" | "preview" | "delegate" | "inputs" | "context" | "reuse";
export type PatternOptions = Partial<Record<RuleOptionKey, string | null> & { model: null; effort: null }>;

type AgentSlot = { target: string; instruction?: string };

export type PatternEdit =
  /** Chain (at.rail: its own group there) or Parallel (at.column: join
   *  the group in that column). Rail 0 is before every group. */
  | {
      op: "insert";
      target: string;
      subflow?: boolean;
      instruction?: string;
      at: { rail: number } | { column: number };
      options?: PatternOptions;
    }
  /** Router: branches follow a new decider, the group of a selected zero-based step, or the preceding group. */
  | {
      op: "router";
      router?: string;
      step?: number;
      instruction?: string;
      rail: number;
      cases: { value: string; target: string }[];
      else?: string;
    }
  | { op: "review"; worker: string; workerInstruction?: string; critic: string; criticInstruction?: string; rail: number; until?: string; loop?: number }
  | { op: "compare"; candidates: AgentSlot[]; judge: string; judgeInstruction: string; mode: "pick" | "combine"; rail: number }
  | { op: "workers"; coordinator: string; instruction?: string; roster: string[]; summary?: AgentSlot; rail: number }
  | { op: "parallel"; targets: AgentSlot[]; rail: number }
  /** Gap edits configure an existing step or add a step with the behavior already set. Indices are zero-based. */
  | ({ op: "gap"; rail: number } & (
      | ({ step?: number; add?: AgentSlot } & (
          | { action: "approval" }
          | { action: "ask"; question: string }
          | { action: "wait"; wait: string }
        ))
      | { action: "fallback"; step?: number; target: string }
      | ({ action: "command"; command: string } & AgentSlot)
    ))
  /** Fan-out, evaluator loop, ask, wait, rescue — and every other rule an
   *  agent line carries (RULE_OPTION_KEYS): options on one line. */
  | { op: "options"; step: number; set: PatternOptions }
  /** Approval gate: the `!` marker. */
  | { op: "approve"; step: number; on: boolean }
  /** Optional: the `?` marker — a failure here does not fail the flow. */
  | { op: "optional"; step: number; on: boolean }
  /** The line's instruction, the text after the agent's name. */
  | { op: "instruction"; step: number; text: string }
  /** Delete one step (removeStep). */
  | { op: "remove"; step: number }
  /** Copy one step beside itself (duplicateStep). */
  | { op: "duplicate"; step: number }
  /** Copied step markdown, placed (pasteSteps). */
  | { op: "paste"; text: string; at: { rail: number } | { column: number } };

const OPTION_RE = /^(\s+)([a-z_-]+):(.*)$/;
const MARKER_RE = /^(\s*\d+)([?!])?(\.?\s+\[\[)/;

function stepAt(raw: string, index: number): FlowStep {
  const s = parseFlow("flow.md", raw).steps[index];
  if (!s) throw new Error(`no agent line ${index} in the flow`);
  return s;
}

/** [first, end) of step `index`'s lines in raw.split("\n"): its step line
 *  through the line before the next step (or the end of the file). */
function stepSpan(raw: string, index: number) {
  const steps = parseFlow("flow.md", raw).steps;
  const s = steps[index];
  if (!s?.line) throw new Error(`no agent line ${index} in the flow`);
  const first = s.line - 1;
  const lines = raw.split("\n");
  const later = steps.map((t) => (t.line ?? 0) - 1).filter((l) => l > first);
  const end = later.length ? Math.min(...later) : lines.length;
  return { lines, first, end };
}

const oneLine = (v: string) => v.replace(/[\r\n]+/g, " ").trim();

/** Check a value before it is written, in the words the parser would use. */
function checkOption(key: RuleOptionKey, value: string) {
  const n = Number(value);
  switch (key) {
    case "output":
      if (value !== "json") throw new Error("output: is json");
      break;
    case "context":
      if (value !== "all" && value !== "inputs") throw new Error("context: is all or inputs");
      break;
    case "reuse":
    case "else":
    case "approve":
      // false is written as given: `approve: false` turns a `!` off, so it is not the same as leaving it out.
      if (value !== "true" && value !== "false") throw new Error(`${key}: is true or false`);
      break;
    case "delegate":
      for (const name of value.split(",").map((v) => v.trim().replace(/^\[\[|\]\]$/g, ""))) assertSafeName(name, "delegate agent");
      if (value.split(",").length > 5) throw new Error("delegate: names at most 5 agents");
      break;
    case "schema":
      // One line here: a JSON object or a path. A YAML block is written in the file.
      if (!/^[{[]/.test(value) && !(/\.(json|ya?ml)$/i.test(value) || value.includes("/"))) {
        throw new Error("schema: is a JSON object on one line, or a path under the project (schemas/lead.json)");
      }
      break;
    case "loop":
      if (!Number.isInteger(n) || n < 1 || n > 5) throw new Error("loop: is a whole number of extra cycles, 1 to 5");
      break;
    case "max":
      if (!Number.isInteger(n) || n < 1 || n > 20) throw new Error("max: is a whole number of items, 1 to 20");
      break;
    case "retry": {
      const { problem } = parseRetry(value);
      if (problem) throw new Error(`retry: ${problem.message}`);
      break;
    }
    case "wait":
      {
        const till = parseWaitUntil(value);
        if (till && "problem" in till) throw new Error(`wait: ${till.problem}`);
        if (!till && !/^event$/i.test(value) && parseWait(value) === undefined) throw new Error(`wait: is ${WAIT_VALUES}`);
      }
      break;
    case "each":
      if (!/^(lines|items|rows of \S.*)$/.test(value)) throw new Error("each: is lines, items, or rows of <path>");
      break;
    case "on-fail":
      assertSafeName(value.replace(/^\[\[|\]\]$/g, ""), "on-fail agent");
      break;
    case "run":
      // One line, as written: the shell reads it; nothing here unquotes or rewrites it.
      if (!value.trim()) throw new Error("run: is the command to run, on one line");
      break;
  }
}

/** A value as the file writes it: names as [[links]], lists comma-joined,
 *  limits in the parser's own spelling. */
function canonical(key: RuleOptionKey, value: string): string {
  const bare = (v: string) => v.trim().replace(/^\[\[|\]\]$/g, "").trim();
  switch (key) {
    case "on-fail":
      return `[[${bare(value)}]]`;
    case "delegate":
      return value.split(",").map(bare).filter(Boolean).map((n) => `[[${n}]]`).join(", ");
    case "preview":
      return value.split(",").map((v) => v.trim()).filter(Boolean).join(", ");
    case "inputs":
      // Split as the runner splits: a comma inside a glob's {a,b} is the glob's own.
      return splitInputs(value).join(", ");
    case "else":
    case "approve":
    case "reuse":
      return value === "1" || value === "yes" ? "true" : value;
    case "limits": {
      const read = parseStepLimits(value);
      if (read.problems.length) throw new Error(`limits: ${read.problems[0]}`);
      const pairs = Object.entries(read.limits);
      return pairs.length ? `{${pairs.map(([k, n]) => `${k}: ${n}`).join(", ")}}` : "";
    }
    default:
      return value;
  }
}

/** The step's own option lines in `block` (its lines, step line first): each
 *  key with where its entry starts and ends — the option line and the
 *  deeper-indented lines under it (a `schema:` YAML block), so a rewrite or
 *  a clear takes the whole entry and never a property inside a schema that
 *  happens to share a key's name. */
function optionEntries(block: string[]): { key: string; start: number; end: number }[] {
  const out: { key: string; start: number; end: number }[] = [];
  for (let i = 1; i < block.length; i++) {
    const m = block[i].match(OPTION_RE);
    if (!m) continue;
    let end = i + 1;
    // Only `schema:` with nothing after the colon takes a block, as the
    // parser reads it: the lines indented deeper, blank ones inside it
    // included, up to the next non-blank line at or above its indent.
    if (m[2] === "schema" && !m[3].trim()) {
      const depth = m[1].length;
      let j = i + 1;
      while (j < block.length) {
        const ind = block[j].match(/^(\s*)\S/)?.[1].length;
        if (ind === undefined) j++;
        else if (ind > depth) end = ++j;
        else break;
      }
    }
    out.push({ key: m[2] === "onfail" ? "on-fail" : m[2], start: i, end });
    i = end - 1;
  }
  return out;
}

/** A multiset difference: the problems in `after` that `before` did not have. */
function newProblems(before: string[], after: string[]): string[] {
  const had = new Map<string, number>();
  for (const p of before) had.set(p, (had.get(p) ?? 0) + 1);
  return after.filter((p) => {
    const n = had.get(p) ?? 0;
    if (n) had.set(p, n - 1);
    return !n;
  });
}

/**
 * Set (or clear, with null or "") options on one step. An option already
 * there is rewritten where it was (a block value — a `schema:` YAML block —
 * replaced whole); a new one goes after the step's run of indented lines, at
 * the indent its siblings use — never after prose below the step. Refused
 * when the parser then has a problem on the step it did not have before
 * (compared as a multiset, so a new problem cannot hide behind a fixed one).
 */
function setStepOptionsLF(raw: string, index: number, set: PatternOptions, before = stepAt(raw, index)): string {
  const { lines, first, end } = stepSpan(raw, index);
  const block = lines.slice(first, end);
  const indent = block.slice(1).map((l) => l.match(OPTION_RE)?.[1]).find(Boolean) ?? "   ";
  for (const [key, given] of Object.entries(set)) {
    const clearingLegacy = (key === "model" || key === "effort") && given === null;
    if (!clearingLegacy && !RULE_OPTION_KEYS.includes(key)) throw new Error(`${key}: is not an option of an agent line`);
    // Written twice, the later one is what runs (the parser's rule): a set
    // rewrites that one and drops the earlier, a clear drops them all.
    const dropEarlier = () => {
      const all = optionEntries(block).filter((e) => e.key === key);
      for (const e of all.slice(0, -1).reverse()) block.splice(e.start, e.end - e.start);
      return optionEntries(block).filter((e) => e.key === key).pop();
    };
    // A command is one line as written: folding two lines into one would change what the shell runs (Codex r1).
    if (key === "run" && given && /[\r\n]/.test(given.trim())) throw new Error("run: is one line — join the commands with && or put them in a script");
    const text = given === null || given === undefined ? "" : oneLine(given);
    const value = text === "" ? "" : canonical(key as RuleOptionKey, text);
    const entry = dropEarlier();
    if (value === "") {
      if (entry) block.splice(entry.start, entry.end - entry.start);
      continue;
    }
    checkOption(key as RuleOptionKey, value);
    const line = `${indent}${key}: ${value}`;
    if (entry) block.splice(entry.start, entry.end - entry.start, line);
    else {
      let last = 0;
      while (last + 1 < block.length && /^\s+\S/.test(block[last + 1])) last++;
      block.splice(last + 1, 0, line);
    }
  }
  const out = [...lines.slice(0, first), ...block, ...lines.slice(end)].join("\n");
  const after = stepAt(out, index);
  const added = newProblems(
    [...stepGateConflicts(before), ...(before.problems ?? [])],
    [...stepGateConflicts(after), ...(after.problems ?? [])],
  );
  if (added.length) throw new Error(added[0]);
  return out;
}


/** Rewrite one line's instruction where it is written: the line's number,
 *  marker and link verbatim, its wrapped continuation lines (the parser's
 *  rule: indented, right under it, not an option or markdown) replaced, and
 *  nothing else in the file touched — no renumbering, no regrouping. */
function setStepInstructionLF(raw: string, index: number, text: string): string {
  const { lines, first, end } = stepSpan(raw, index);
  const m = lines[first].match(STEP_RE);
  if (!m) throw new Error(`line ${index} is not an agent line`);
  const prefix = m[5] ? lines[first].slice(0, lines[first].length - m[5].length) : `${lines[first].trimEnd()} — `;
  const next = oneLine(text);
  let cont = first + 1;
  while (cont < end && /^\s+\S/.test(lines[cont])) {
    const opt = lines[cont].match(OPTION_RE);
    if ((opt && (STEP_OPTION_KEYS.has(opt[2]) || removedStepOption(opt[2]))) || MARKDOWN_BLOCK_RE.test(lines[cont].trim())) break;
    cont++;
  }
  lines.splice(first, cont - first, `${prefix}${next}`.trimEnd());
  const out = lines.join("\n");
  if ((stepAt(out, index).instruction ?? "") !== next) throw new Error("instruction: could not be written on its line");
  return out;
}

/** Make a line optional (`?`) or not. A line has one marker: an approval
 *  gate written `!` keeps its gate as `approve: true` when it becomes
 *  optional. Off drops the `?`; the gate, if any, stays. */
function setStepOptionalLF(raw: string, index: number, on: boolean): string {
  const { lines, first } = stepSpan(raw, index);
  const m = lines[first].match(MARKER_RE);
  if (!m) throw new Error(`line ${index} is not an agent line`);
  const marker = m[2] ?? "";
  if (on) {
    if (marker === "?") return raw;
    lines[first] = lines[first].replace(MARKER_RE, "$1?$3");
    const out = lines.join("\n");
    return marker === "!" ? setStepOptionsLF(out, index, { approve: "true" }, stepAt(raw, index)) : out;
  }
  if (marker !== "?") return raw;
  lines[first] = lines[first].replace(MARKER_RE, "$1$3");
  return lines.join("\n");
}

/** Turn the approval gate on or off: `!` on the step line where it can go;
 *  an optional step (`?`) already has its one marker, so it gets
 *  `approve: true` instead. Off removes either spelling. */
function setStepApproveLF(raw: string, index: number, on: boolean): string {
  const { lines, first } = stepSpan(raw, index);
  const m = lines[first].match(MARKER_RE);
  if (!m) throw new Error(`line ${index} is not an agent line`);
  const marker = m[2] ?? "";
  if (on) {
    const step = stepAt(raw, index);
    if (step.approve) return raw;
    const conflict = newProblems(stepGateConflicts(step), stepGateConflicts({ ...step, approve: true }))[0];
    if (conflict) throw new Error(conflict);
    if (marker === "?") return setStepOptionsLF(raw, index, { approve: "true" });
    lines[first] = lines[first].replace(MARKER_RE, "$1!$3");
    return setStepOptionsLF(lines.join("\n"), index, { approve: null });
  }
  let out = raw;
  if (marker === "!") {
    lines[first] = lines[first].replace(MARKER_RE, "$1$3");
    out = lines.join("\n");
  }
  return setStepOptionsLF(out, index, { approve: null });
}

/** A new step, placed; the file, the new step's index and its column. */
function insertFlowStepLF(
  raw: string,
  o: { target: string; subflow?: boolean; instruction?: string; at: { rail: number } | { column: number }; options?: PatternOptions },
): { text: string; index: number; column: number } {
  let text = addFlowStep(raw, { target: o.target, subflow: o.subflow, instruction: o.instruction });
  const steps = parseFlow("flow.md", text).steps;
  const added = steps.length - 1;
  let groups = flowGroups(steps);
  if ("column" in o.at) {
    const anchor = groups[o.at.column]?.[0];
    if (anchor === undefined || anchor === added) throw new Error(`no agents at number ${o.at.column + 1} to run beside`);
    groups = joinGroup(groups, added, anchor);
  } else {
    groups = splitToRail(groups, added, o.at.rail);
  }
  text = reorderFlowSteps(text, groups);
  const index = groups.flat().indexOf(added);
  const column = groups.findIndex((g) => g.includes(added));
  if (o.options && Object.keys(o.options).length) text = setStepOptionsLF(text, index, o.options);
  return { text, index, column };
}

/** The problems that make `check` fail, as a multiset of messages: the
 *  parser's own per-step ones and the lint's error-level ones. */
function errorsOf(raw: string): string[] {
  const flow = parseFlow("flow.md", raw);
  return [
    ...flow.steps.flatMap((s) => s.problems ?? []),
    ...lintFlow(flow).filter((w) => w.level === "error").map((w) => w.message.replace(/step \d+/g, "step")),
  ];
}

/**
 * What else changes when step `index` goes — said before it goes. The rule
 * lives in step-removal.ts, which imports no parser, so the canvas can say
 * it in the browser from the steps it already has.
 */
function removeStepImpactLF(raw: string, index: number): RemovalImpact {
  return removalImpact(parseFlow("flow.md", raw).steps, index);
}

/**
 * Delete step `index` (its index in the parsed steps): its step line and the
 * indented option lines under it, nothing else — prose after the step stays.
 * When that empties its group, the groups after it renumber so there is no
 * gap. The agent's file is not touched. Refused when the result would give
 * `check` an error it did not have (a `case:` step left first, with nothing
 * to route on).
 */
function removeStepLF(raw: string, index: number): string {
  const steps = parseFlow("flow.md", raw).steps;
  if (!Number.isInteger(index) || !steps[index]) throw new Error(`no agent line ${index + 1} in the flow`);
  const emptied = flowGroups(steps).some((g) => g.length === 1 && g[0] === index);
  const { lines, owned } = stepBlockLines(raw, index);
  const drop = new Set(owned);
  let out = lines.filter((_, i) => !drop.has(i)).join("\n");
  if (emptied && steps.length > 1) out = reorderFlowSteps(out, flowGroups(parseFlow("flow.md", out).steps));

  assertNoNewErrors(raw, out, `removing ${stepLabel(steps, index)}`);
  return out;
}

/** Throw when `out` has a `check` error `raw` did not — counted as a
 *  multiset, so a second copy of an existing error is a new one. */
function assertNoNewErrors(raw: string, out: string, what: string) {
  const had = new Map<string, number>();
  for (const e of errorsOf(raw)) had.set(e, (had.get(e) ?? 0) + 1);
  for (const e of errorsOf(out)) {
    const n = had.get(e) ?? 0;
    if (n) had.set(e, n - 1);
    else throw new Error(`${what} would leave the flow with an error: ${e}`);
  }
}

/** The lines of step `index`, by index into raw.split("\n"): its step line,
 *  the indented lines directly under it, and every later option line the
 *  parser still gives this step — an option after a blank line or a note
 *  is the step's too (with the deeper-indented lines of a `schema:` block
 *  under it). Never the prose or blank lines around them. */
function stepBlockLines(raw: string, index: number): { lines: string[]; owned: number[] } {
  const { lines, first, end } = stepSpan(raw, index);
  const owned = [first];
  let i = first + 1;
  while (i < end && /^\s+\S/.test(lines[i])) owned.push(i++);
  for (; i < end; i++) {
    const opt = lines[i].match(OPTION_RE);
    if (!opt) continue;
    owned.push(i);
    const depth = opt[1].length;
    while (i + 1 < end && (lines[i + 1].match(/^(\s*)\S/)?.[1].length ?? 0) > depth) owned.push(++i);
  }
  return { lines, owned };
}

/** Step `index` as markdown — what the canvas copies to the clipboard and
 *  pasteSteps reads back: the step line (group number, `?`/`!` marker,
 *  link, instruction) and its indented options. */
function stepSourceLF(raw: string, index: number): string {
  const { lines, owned } = stepBlockLines(raw, index);
  return owned.map((i) => lines[i].replace(/\r$/, "")).join("\n");
}

/**
 * Duplicate step `index`: the copy — step line with its marker, every
 * indented option — goes directly under the original with the same group
 * number, so it runs in parallel with it. Nothing else moves. Refused when
 * `check` would gain an error.
 */
function duplicateStepLF(raw: string, index: number): string {
  const steps = parseFlow("flow.md", raw).steps;
  if (!Number.isInteger(index) || !steps[index]) throw new Error(`no agent line ${index + 1} in the flow`);
  const { lines, owned } = stepBlockLines(raw, index);
  const end = owned[owned.length - 1] + 1;
  const out = [...lines.slice(0, end), ...owned.map((i) => lines[i]), ...lines.slice(end)].join("\n");
  assertNoNewErrors(raw, out, `duplicating ${stepLabel(steps, index)}`);
  return out;
}

const PASTE_STEP_RE = /^\s*(\d+)([?!])?(\.?\s+\[\[.*)$/;

/** Copied step markdown → blocks, each with the group number it was
 *  copied with. Blank lines between blocks are fine; anything else that is
 *  neither a step line nor an indented line under one is refused. */
function pastedBlocks(text: string): { group: number; lines: string[] }[] {
  const blocks: { group: number; lines: string[] }[] = [];
  for (const rawLine of text.replace(/\r\n?/g, "\n").split("\n")) {
    const line = rawLine.replace(/\s+$/, "");
    if (!line.trim()) continue;
    const m = line.match(PASTE_STEP_RE);
    if (m) {
      blocks.push({ group: Number(m[1]), lines: [`${m[1]}${m[2] ?? ""}${m[3]}`] });
    } else if (/^\s+\S/.test(line) && blocks.length) {
      blocks[blocks.length - 1].lines.push(line);
    } else {
      throw new Error(`not a copied agent line: "${line.trim().slice(0, 60)}" — paste agent lines and their indented options`);
    }
  }
  if (!blocks.length) throw new Error("nothing to paste — no agent line (\"1. [[agent]] — …\")");
  return blocks;
}

/**
 * Paste copied steps (stepSource output, one block or several) into a flow.
 * Steps copied with the same group number stay parallel with each other.
 * `{ rail }` places the pasted groups as their own consecutive groups there
 * (0 is before every group); `{ column }` puts every pasted step in that
 * existing group. Groups renumber; prose stays where it was. Returns the
 * file and the pasted steps' indices in it. Refused when the paste does not
 * parse as those steps, or when `check` would gain an error.
 */
function pasteStepsLF(
  raw: string,
  text: string,
  at: { rail: number } | { column: number },
): { text: string; indices: number[] } {
  const blocks = pastedBlocks(text);
  const before = parseFlow("flow.md", raw).steps;
  const top = before.reduce((m, s) => Math.max(m, s.group), 0);
  // Pasted groups get numbers above every existing one, so they sort last
  // and their indices are the tail of the parse; reorderFlowSteps then puts
  // them where they belong and renumbers everything.
  const order = [...new Set(blocks.map((b) => b.group))].sort((a, b) => a - b);
  const renumbered = blocks.map((b) => {
    const g = top + 1 + order.indexOf(b.group);
    return [b.lines[0].replace(/^\d+/, String(g)), ...b.lines.slice(1)];
  });
  const added = renumbered.flat();
  let merged: string;
  if (before.length) {
    // Above the first step line: whatever prose trails the last step stays
    // with it instead of following the pasted ones.
    const lines = raw.split("\n");
    const first = Math.min(...before.map((s) => (s.line ?? 1) - 1));
    merged = [...lines.slice(0, first), ...added, ...lines.slice(first)].join("\n");
  } else {
    merged = `${raw.replace(/\s+$/, "")}\n\n${added.join("\n")}\n`;
  }

  const steps = parseFlow("flow.md", merged).steps;
  if (steps.length !== before.length + blocks.length) {
    throw new Error(`the paste parsed as ${steps.length - before.length} agent lines, not ${blocks.length}`);
  }
  const pasted = steps.map((_, i) => i).slice(before.length);
  const groups = flowGroups(steps);
  const old = groups.filter((g) => g.every((i) => i < before.length));
  const fresh = groups.filter((g) => g.some((i) => i >= before.length));
  let next: Groups;
  if ("column" in at) {
    if (!old[at.column]) throw new Error(`no agents at number ${at.column + 1} to run beside`);
    next = old.map((g, k) => (k === at.column ? [...g, ...pasted] : g));
  } else {
    if (!Number.isInteger(at.rail) || at.rail < 0 || at.rail > old.length) throw new Error(`no place ${at.rail} — 0 to ${old.length}`);
    next = [...old.slice(0, at.rail), ...fresh, ...old.slice(at.rail)];
  }
  const out = reorderFlowSteps(merged, next);
  assertNoNewErrors(raw, out, "pasting");
  const flat = next.flat();
  return { text: out, indices: pasted.map((i) => flat.indexOf(i)).sort((a, b) => a - b) };
}

/** Presets insert text-only steps. These can change the previous result,
 *  while `each: items` still finds the nearest upstream JSON data. */
function assertPatternRail(steps: FlowStep[], groups: Groups, rail: number, inserts: boolean) {
  if (!Number.isInteger(rail) || rail < 0 || rail > groups.length) throw new Error(`no place ${rail} — 0 to ${groups.length}`);
  if (!inserts) return;
  for (let column = rail; column < groups.length; column++) {
    const group = groups[column].map((i) => steps[i]);
    // An else-only group has no case markers to read.
    if (group.some((step) => step.case || (step.when && whenRowsPath(step.when) === null)
      || (column === rail && (step.loop || step.each === "lines")))) {
      throw new Error("cannot insert between the upstream group and a dependent route or loop, result condition, or result fan-out");
    }
    // End the insertion check at a required JSON producer that runs
    // unconditionally and supplies a result on success.
    if (group.some((step) => step.output === "json" && !step.subflow && !step.when && !step.each && !step.optional)) break;
  }
}

function checkPatternAgent(target: string) {
  if (typeof target !== "string") throw new Error("an agent target is required");
  assertSafeName(target, "agent name");
}

function insertPatternGroupLF(raw: string, rail: number, slots: (AgentSlot & { options?: PatternOptions })[]): string {
  for (const { target } of slots) checkPatternAgent(target);
  if (slots.length === 1) return insertFlowStepLF(raw, { ...slots[0], at: { rail } }).text;
  // Build each slot through the same parser and option writer, then place
  // the whole group together, even when the list of slots is long.
  const lines = slots.map((slot) => insertFlowStepLF("", { ...slot, at: { rail: 0 } }).text);
  return pasteStepsLF(raw, lines.join("\n"), { rail }).text;
}

function requiredLine(text: string, label: string): string {
  const line = typeof text === "string" ? oneLine(text) : "";
  if (!line) throw new Error(`${label} is required`);
  return line;
}

function requiredOptionLine(text: string, label: string): string {
  const line = requiredLine(text, label);
  if (!unquote(line).trim()) throw new Error(`${label} is required`);
  return line;
}

function editGapLF(raw: string, edit: Extract<PatternEdit, { op: "gap" }>, steps: FlowStep[], groups: Groups): string {
  const inserts = edit.action === "command" || ("add" in edit && edit.add !== undefined);
  assertPatternRail(steps, groups, edit.rail, inserts);
  if (edit.action === "command") {
    requiredLine(edit.command, "command");
    return insertPatternGroupLF(raw, edit.rail, [{ target: edit.target, instruction: edit.instruction, options: { run: edit.command } }]);
  }
  if (edit.action === "fallback") {
    const previous = groups[edit.rail - 1];
    const step = edit.step ?? (previous?.length === 1 ? previous[0] : undefined);
    if (step === undefined || !previous?.includes(step) || steps[step].subflow) {
      throw new Error("choose an agent in the preceding group to protect");
    }
    checkPatternAgent(edit.target);
    return setStepOptionsLF(raw, step, { "on-fail": edit.target });
  }
  const next = groups[edit.rail];
  let options: PatternOptions;
  switch (edit.action) {
    case "approval":
      options = {};
      break;
    case "ask":
      options = { ask: requiredOptionLine(edit.question, "question") };
      break;
    case "wait":
      options = { wait: requiredLine(edit.wait, "wait") };
      break;
    default:
      throw new Error("unknown gap action");
  }
  if (edit.add) {
    if (next || edit.step !== undefined) throw new Error("add a gated agent at the end of the flow");
    checkPatternAgent(edit.add.target);
    const inserted = insertFlowStepLF(raw, { target: edit.add.target, instruction: edit.add.instruction, at: { rail: edit.rail }, options });
    return edit.action === "approval" ? setStepApproveLF(inserted.text, inserted.index, true) : inserted.text;
  }
  const step = edit.step ?? next?.[0];
  if (step === undefined || !next?.includes(step) || steps[step].subflow) throw new Error("choose an agent in the next group");
  if (edit.action !== "approval") return setStepOptionsLF(raw, step, options);
  return setStepApproveLF(raw, step, true);
}

function applyRailPatternLF(
  raw: string,
  edit: Extract<PatternEdit, { rail: number }>,
): string {
  const steps = parseFlow("flow.md", raw).steps;
  const groups = flowGroups(steps);
  if (edit.op === "gap") return editGapLF(raw, edit, steps, groups);
  let rail = edit.rail;
  if (edit.op === "router" && edit.step !== undefined) {
    if (edit.router !== undefined) throw new Error("choose an existing decision step or add a deciding agent");
    const selected = edit.step;
    const column = groups.findIndex((group) => group.includes(selected));
    if (column < 0) throw new Error("choose an existing decision step");
    rail = column + 1;
  }
  assertPatternRail(steps, groups, rail, true);
  switch (edit.op) {
    case "review": {
      const until = requiredOptionLine(edit.until ?? "APPROVED", "approval marker");
      const marker = unquote(until).trim();
      if (/\[\[([^\]\[\n]+)\]\]/.test(marker)) {
        throw new Error("approval marker cannot contain a wiki link");
      }
      if (normalizeUntilLine(marker) !== marker) {
        throw new Error("approval marker must stand alone without surrounding markdown or punctuation");
      }
      const worker = insertPatternGroupLF(raw, rail, [{ target: edit.worker, instruction: edit.workerInstruction }]);
      const criterion = oneLine(edit.criticInstruction ?? "Review the preceding draft.");
      return insertPatternGroupLF(worker, rail + 1, [{
        target: edit.critic,
        instruction: `${criterion} If it passes, write ${JSON.stringify(marker)} on a line of its own. Otherwise give specific feedback for revision.`,
        options: { until, loop: String(edit.loop ?? 2) },
      }]);
    }
    case "compare": {
      if (edit.candidates.length < 2 || edit.candidates.length > 4) throw new Error("compare needs 2 to 4 candidates");
      if (edit.mode !== "pick" && edit.mode !== "combine") throw new Error("compare mode is pick or combine");
      const rubric = requiredLine(edit.judgeInstruction, "judging rubric");
      const verdict = edit.mode === "pick" ? "Pick one candidate and return its answer, identifying the slot you chose."
        : "Combine the best parts of the candidate answers into one answer.";
      const candidates = insertPatternGroupLF(raw, rail, edit.candidates.map(({ target, instruction }) => ({ target, instruction })));
      return insertPatternGroupLF(candidates, rail + 1, [{ target: edit.judge, instruction: `${rubric} ${verdict}` }]);
    }
    case "workers": {
      if (edit.roster.length < 1 || edit.roster.length > 5) throw new Error("workers needs a roster of 1 to 5 agents");
      for (const name of edit.roster) checkPatternAgent(name);
      const coordinator = insertPatternGroupLF(raw, rail, [{
        target: edit.coordinator, instruction: edit.instruction, options: { delegate: edit.roster.join(", ") },
      }]);
      return edit.summary ? insertPatternGroupLF(coordinator, rail + 1, [{
        target: edit.summary.target,
        instruction: edit.summary.instruction ?? "Summarize the chosen workers’ results, or explain what the coordinator decided if none ran.",
      }]) : coordinator;
    }
    case "parallel":
      if (edit.targets.length < 2) throw new Error("parallel needs at least two agents");
      return insertPatternGroupLF(raw, rail, edit.targets.map(({ target, instruction }) => ({ target, instruction })));
    case "router": {
      const cases = (edit.cases ?? []).filter((c) => oneLine(c.value ?? "") && c.target);
      if (!cases.length) throw new Error("a router needs at least one case: and its agent");
      const branches: (AgentSlot & { options: PatternOptions })[] = [
        ...cases.map((c) => ({ target: c.target, options: { case: requiredOptionLine(c.value, "case outcome") } })),
        ...(edit.else ? [{ target: edit.else, options: { else: "true" } }] : []),
      ];
      if (edit.router !== undefined) {
        const head = insertPatternGroupLF(raw, rail, [{ target: edit.router, instruction: edit.instruction }]);
        return insertPatternGroupLF(head, rail + 1, branches);
      }
      const previous = groups[rail - 1]?.map((i) => steps[i]);
      if (!previous || previous.some((s) => s.case || s.else || s.delegate?.length || s.subflow)) {
        throw new Error("the preceding group is not eligible as the decision source");
      }
      if (previous.every((s) => s.when || s.each || s.optional || s.run !== undefined)) {
        throw new Error("the preceding group can finish silently. Choose a required, unconditional agent that calls a model, or add a deciding agent.");
      }
      return insertPatternGroupLF(raw, rail, branches);
    }
  }
}

/** One pattern, applied to a flow file. */
function applyPatternEditLF(raw: string, edit: PatternEdit): string {
  switch (edit.op) {
    case "insert":
      return insertFlowStepLF(raw, edit).text;
    case "review":
    case "compare":
    case "workers":
    case "parallel":
    case "router":
    case "gap": {
      const out = applyRailPatternLF(raw, edit);
      assertNoNewErrors(raw, out, edit.op);
      return out;
    }
    case "options":
      return setStepOptionsLF(raw, edit.step, edit.set);
    case "approve":
      return setStepApproveLF(raw, edit.step, edit.on);
    case "optional":
      return setStepOptionalLF(raw, edit.step, edit.on);
    case "instruction": {
      if (typeof edit.text !== "string") throw new Error("instruction: needs its text");
      return setStepInstructionLF(raw, edit.step, edit.text);
    }
    case "remove":
      return removeStepLF(raw, edit.step);
    case "duplicate":
      return duplicateStepLF(raw, edit.step);
    case "paste":
      return pasteStepsLF(raw, edit.text, edit.at).text;
    default:
      throw new Error(`unknown pattern edit ${(edit as { op?: unknown }).op}`);
  }
}

// The flow edits work on LF text: the parser and every line rule here read
// "\n"-separated lines, and a CRLF line's trailing "\r" defeats them (an
// option line never matched, so setting it again added a second copy). So
// each edit takes a CRLF file as LF and gives it back as CRLF.

export const setStepOptions = (raw: string, index: number, set: PatternOptions): string =>
  asRaw(raw, setStepOptionsLF(toLF(raw), index, set));
export const setStepApprove = (raw: string, index: number, on: boolean): string =>
  asRaw(raw, setStepApproveLF(toLF(raw), index, on));
export const setStepOptional = (raw: string, index: number, on: boolean): string =>
  asRaw(raw, setStepOptionalLF(toLF(raw), index, on));
export function insertFlowStep(...[raw, o]: Parameters<typeof insertFlowStepLF>): ReturnType<typeof insertFlowStepLF> {
  const r = insertFlowStepLF(toLF(raw), o);
  return { ...r, text: asRaw(raw, r.text) };
}
export const removeStepImpact = (raw: string, index: number): RemovalImpact => removeStepImpactLF(toLF(raw), index);
export const removeStep = (raw: string, index: number): string => asRaw(raw, removeStepLF(toLF(raw), index));
export const stepSource = (raw: string, index: number): string => stepSourceLF(toLF(raw), index);
export const duplicateStep = (raw: string, index: number): string => asRaw(raw, duplicateStepLF(toLF(raw), index));
export function pasteSteps(...[raw, text, at]: Parameters<typeof pasteStepsLF>): ReturnType<typeof pasteStepsLF> {
  const r = pasteStepsLF(toLF(raw), text, at);
  return { ...r, text: asRaw(raw, r.text) };
}
export const applyPatternEdit = (raw: string, edit: PatternEdit): string => asRaw(raw, applyPatternEditLF(toLF(raw), edit));

// ---------- agent files ----------

/** The frontmatter list fields an agent's team lives in: whom it delegates
 *  to, whom it consults, and what it may do (`ask` among them). */
export const TEAM_LIST_KEYS = ["subagents", "agents", "tools", "skills"] as const;
export type TeamListKey = (typeof TEAM_LIST_KEYS)[number];

function eolOf(raw: string) {
  return raw.includes("\r\n") ? "\r\n" : "\n";
}

function frontBounds(lines: string[]): { close: number } | null {
  if (lines[0]?.trim() !== "---") return null;
  for (let i = 1; i < lines.length; i++) if (lines[i].trim() === "---") return { close: i };
  return null;
}

/** A list item as the parser reads it: quotes and [[ ]] stripped. */
function itemName(raw: string): string {
  return raw.trim().replace(/^["']|["']$/g, "").replace(/^\[\[|\]\]$/g, "").trim();
}

function splitComment(value: string): { value: string; comment: string } {
  const m = value.match(/^(.*?)(\s+#.*)$/);
  return m ? { value: m[1], comment: m[2] } : { value, comment: "" };
}

/** Where a key is written — at the top or inside its job block
 *  (frontmatter-text.ts) — with the text after its colon and its indent. */
function keyLine(lines: string[], close: number, key: string) {
  const where = keySpan(lines.slice(1, close), key);
  if (!where) return null;
  const index = where.at + 1;
  // Quoted or not, as keySpan matched it.
  const m = lines[index].slice(where.indent.length).match(new RegExp(`^["']?${key.replace(/[.*+?^${}()|[\]\\-]/g, "\\$&")}["']?\\s*:(.*)$`));
  return m ? { index, rest: m[1], indent: where.indent } : null;
}

/** Block-style item lines under a key: `  - name`, until anything else. */
function blockItems(lines: string[], from: number, close: number) {
  const items: number[] = [];
  for (let i = from + 1; i < close; i++) {
    const l = lines[i];
    if (/^\s*-(\s|$)/.test(l)) items.push(i);
    else if (/^\s*(#.*)?$/.test(l)) continue; // blank or comment inside the block
    else break;
  }
  return items;
}

const blockItemName = (line: string) => itemName(line.replace(/^\s*-\s*/, "").replace(/\s+#.*$/, ""));

/** The names a frontmatter list holds, read the way the file says them. */
export function frontmatterList(raw: string, key: string): string[] {
  const lines = raw.split(eolOf(raw));
  const b = frontBounds(lines);
  if (!b) return [];
  let k: ReturnType<typeof keyLine>;
  try {
    k = keyLine(lines, b.close, key);
  } catch (err) {
    // A block these text edits do not handle (frontmatter-text.ts) is the
    // writer's to refuse; a read of it is empty, not an error.
    if (err instanceof InlineBlockError) return [];
    throw err;
  }
  if (!k) return [];
  const v = splitComment(k.rest).value.trim();
  if (v.startsWith("[")) return v.replace(/^\[|\]$/g, "").split(",").map(itemName).filter(Boolean);
  if (v) return [itemName(v)];
  return blockItems(lines, k.index, b.close).map((i) => blockItemName(lines[i])).filter(Boolean);
}

/**
 * Add `name` to, or remove it from, the list under `key`, touching only the
 * lines that list is on. Flow style (`key: [a, b]`) stays flow style, block
 * style stays block style, a trailing `# comment` stays put, and the other
 * items keep their spelling. A list emptied by a removal is written
 * `key: []` rather than deleted: the file still says "none", which for
 * `tools:` is not the same as saying nothing.
 */
export function editFrontmatterList(raw: string, key: string, name: string, action: "add" | "remove"): string {
  const eol = eolOf(raw);
  const lines = raw.split(eol);
  const b = frontBounds(lines);
  if (!b) return action === "remove" ? raw : ["---", `${key}: [${name}]`, "---", ...lines].join(eol);
  // Located first, so a key in a block these edits do not handle is refused
  // (InlineBlockError) rather than read as an empty list.
  const k = keyLine(lines, b.close, key);
  const has = frontmatterList(raw, key).includes(name);
  if ((action === "add") === has) return raw;
  if (!k) {
    lines.splice(b.close, 0, `${key}: [${name}]`);
    return lines.join(eol);
  }
  const { value, comment } = splitComment(k.rest);
  const v = value.trim();
  if (v) {
    // Flow style, or a lone scalar (read as a one-item list): that one line.
    const tokens = v.startsWith("[") ? v.replace(/^\[|\]$/g, "").split(",").map((t) => t.trim()).filter(Boolean) : [v];
    const next = action === "add" ? [...tokens, name] : tokens.filter((t) => itemName(t) !== name);
    lines[k.index] = `${k.indent}${key}: [${next.join(", ")}]${comment}`;
    return lines.join(eol);
  }
  const items = blockItems(lines, k.index, b.close);
  if (action === "add") {
    const indent = items.length ? lines[items[0]].match(/^(\s*)-/)![1] : `${k.indent}  `;
    lines.splice(items.length ? items[items.length - 1] + 1 : k.index + 1, 0, `${indent}- ${name}`);
    return lines.join(eol);
  }
  const drop = items.filter((i) => blockItemName(lines[i]) === name);
  for (const i of [...drop].reverse()) lines.splice(i, 1);
  if (drop.length === items.length) lines[k.index] = `${k.indent}${key}: []${comment}`;
  return lines.join(eol);
}

/** Set one scalar key — `description:`, `model:`. Replaces its line (and the
 *  indented lines of a `>`/`|` block under it); absent, it goes right after
 *  `name:`, or last. A null value removes the key. */
export function setFrontmatterScalar(raw: string, key: string, value: string | null): string {
  const eol = eolOf(raw);
  const lines = raw.split(eol);
  const b = frontBounds(lines);
  const line = value === null ? null : `${key}: ${yamlScalar(value)}`;
  if (!b) return line === null ? raw : ["---", line, "---", ...lines].join(eol);
  const k = keyLine(lines, b.close, key);
  if (k) {
    const { comment } = splitComment(k.rest);
    // Every line indented deeper than the key is its value's — a block
    // scalar, a plain scalar folded onto the next lines, blank lines inside
    // either. Trailing blank lines are left where they are (Codex: a value
    // after a blank line survived and joined the new one).
    let end = k.index + 1;
    for (let i = k.index + 1; i < b.close; i++) {
      if (!/\S/.test(lines[i])) continue;
      if ((lines[i].match(/^\s*/)?.[0].length ?? 0) <= k.indent.length) break;
      end = i + 1;
    }
    lines.splice(k.index, end - k.index, ...(line === null ? [] : [`${k.indent}${line}${comment}`]));
    return lines.join(eol);
  }
  if (line === null) return raw;
  const name = keyLine(lines, b.close, "name");
  lines.splice(name ? name.index + 1 : b.close, 0, line);
  return lines.join(eol);
}

/** A new agent file: the template with the answers to "what is it for"
 *  and "which model" written into it, the rest as the template wrote it. */
export function newAgentFile(template: string, o: { description?: string; model?: string }): string {
  let out = template;
  if (o.description?.trim()) out = setFrontmatterScalar(out, "description", o.description);
  if (o.model === "") out = setFrontmatterScalar(out, "model", null);
  else if (o.model?.trim()) out = setFrontmatterScalar(out, "model", o.model);
  return out;
}
