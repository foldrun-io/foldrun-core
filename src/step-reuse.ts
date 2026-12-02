// FOL-668: a step may use the stored answer of an earlier step that was given exactly the same thing.
//
// Design: foldrun-infra docs/step-reuse-plan.md (three Codex rounds, 3 Dec 2026). The rule it came to: a step
// may reuse only if what it can see is pinned before it runs, and nothing it does can leave a mark. v1 is a
// read-only checker over declared files, in a sandbox. Everything here is pure: no file, store or clock is read
// except where a function takes it as an argument, so each rule has a unit test of its own.

import type { FlowStep } from "./store.ts";
import { builtinToolNames, linkedToolNames, TOOL_MAP } from "./tool-names.ts";

/** Raised by hand whenever what goes into a key, or what a tool, parser or executor does with the same bytes,
 *  changes meaning: every older entry then misses. */
export const REUSE_KEY_VERSION = 1;
/** How long a kept answer may be used, from the run that produced it (never renewed by a reuse). */
export const REUSE_MAX_AGE_MS = 7 * 24 * 3600_000;

/** The SDK tools a reusable step may hold: reading, nothing else. */
const READ_ONLY = new Set(TOOL_MAP.read);

/** What the flow file says that makes `reuse: true` impossible, read on the step as written (`foldrun check`
 *  makes these errors; the runner refuses the same). Empty when the step does not ask for reuse. */
export function reuseStepProblems(step: FlowStep): string[] {
  if (!step.reuse) return [];
  const out: string[] = [];
  const no = (what: string, why: string) => out.push(`reuse: — ${what} cannot go with reuse: (${why})`);
  if (step.inputs === undefined) out.push("reuse: — needs inputs: (the workspace/… files the step reads, or none), so what it saw can be pinned");
  if (step.subflow) no(`[[flow:${step.subflow}]]`, "another flow's steps are not one answer");
  if (step.run !== undefined) no("run:", "a command's effects are outside what is kept");
  if (step.approve) no("approve", "a person's decision is not replayed");
  if (step.ask !== undefined) no("ask:", "a person's answer is not replayed");
  if (step.waitFor !== undefined || step.waitSecs !== undefined) no("wait:", "a reused step does not wait");
  if (step.delegate?.length) no("delegate:", "another agent's work is not pinned");
  if (step.loop !== undefined || step.until !== undefined) no("loop:/until:", "a loop asks again by design");
  if (step.each !== undefined) no("each:", "every instance would read the same inputs:; write one step per item with its own paths");
  if (step.verify !== undefined && !replyOnlyVerify(step.verify)) {
    no("this verify:", "only checks of the reply itself (contains:, not-contains:, matches:) can be checked again on a stored answer; a shell command, file: or judge: reads the folder now or calls a model");
  }
  return out;
}

/** `contains:`, `not-contains:` and `matches:` read only the reply. */
export function replyOnlyVerify(verify: string): boolean {
  return /^\s*(contains|not-contains|matches):/i.test(verify);
}

/** What `foldrun check` warns about `context:` (FOL-668), on the step as written. */
export function contextStepWarnings(step: FlowStep): string[] {
  if (step.context !== "inputs") return [];
  if (step.inputs === undefined) return ["context: inputs — without inputs: the step is handed only its instruction; name the files it should read (inputs: workspace/…), or write inputs: none if that is meant"];
  return [];
}

/** Agent frontmatter, as much of it as decides reuse. */
export interface ReuseAgentFront {
  tools?: unknown;
  disallowedTools?: unknown;
  secrets?: unknown;
  hooks?: unknown;
  runtime?: unknown;
  mcpServers?: unknown;
  apis?: unknown;
  remotes?: unknown;
  agents?: unknown;
  subagents?: unknown;
  scripts?: unknown;
  skills?: unknown;
}

/** Why an agent cannot run a `reuse:` step, read from its own frontmatter (check's view; the runner decides on
 *  the effective grants, which also count AGENTS.md and the tools' own secrets). null when it can. */
export function reuseAgentProblem(front: ReuseAgentFront): string | null {
  const grants = builtinToolNames(front.tools, true).flatMap((t) => TOOL_MAP[t] ?? [t]);
  const taken = new Set(builtinToolNames(front.disallowedTools).flatMap((t) => TOOL_MAP[t] ?? [t]));
  const extra = grants.filter((t) => !READ_ONLY.has(t) && !taken.has(t));
  if (linkedToolNames(front.tools).length) return `its tools: name the project's own tools (${linkedToolNames(front.tools).join(", ")}); a reused step may only read (tools: [read])`;
  if (extra.length) return `its tools: grant ${[...new Set(extra)].join(", ")}; a reused step may only read (tools: [read])`;
  if (!taken.has("install")) return "every agent is given install unless it says disallowedTools: [install]; a reused step may only read";
  const has = (v: unknown) => (Array.isArray(v) ? v.length > 0 : v !== undefined && v !== null && v !== "" && !(typeof v === "object" && !Object.keys(v as object).length));
  if (has(front.secrets)) return "it declares secrets:, and a secret's rotation cannot be seen in what is kept";
  if (has(front.hooks)) return "it has hooks:, which can change what the step sees or answers";
  if (has(front.runtime)) return "it declares runtime:, whose install runs code before the first read";
  for (const k of ["mcpServers", "apis", "remotes", "agents", "subagents", "scripts"] as const) {
    if (has(front[k])) return `it declares ${k}:, which reach past the pinned files`;
  }
  return null;
}

/** The effective grants of a step as the runner built them (agentContext): the authoritative reuse check. */
export interface EffectiveReuseView {
  allowedTools: string[];
  secretNames: string[];
  hookNames: string[];
  runtimeDeclared: boolean;
  outward: boolean;
  sandboxed: boolean;
  testRun: boolean;
  /** An A2A, end-customer or shared-session run, or one with held uploads, a snapshot or media. */
  specialRun: string | null;
}

/** Why this step, as it will really run, cannot reuse or be kept. null when it can. */
export function effectiveReuseProblem(v: EffectiveReuseView): string | null {
  const extra = v.allowedTools.filter((t) => !READ_ONLY.has(t));
  if (extra.length) return `it may use ${extra.join(", ")}; a reused step may only read`;
  if (v.secretNames.length) return `it is given secrets (${v.secretNames.join(", ")})`;
  if (v.hookNames.length) return `hooks run on it (${v.hookNames.join(", ")})`;
  if (v.runtimeDeclared) return "it declares a runtime";
  if (v.outward) return "it can act outward";
  if (!v.sandboxed) return "it does not run in a sandbox";
  if (v.testRun) return "this is a test run";
  if (v.specialRun) return v.specialRun;
  return null;
}

