// Structural checks on a flow's arrangement.
//
// A flow can be perfectly valid markdown and still be guaranteed to produce
// fiction — the clearest case being a reviewer scheduled in group 1, whose
// instruction says "review both changes" while its context is empty because
// nothing has run yet. The model won't fail; it will invent a review and the
// run goes green. Work that quietly stops happening is exactly what these
// checks exist to make loud.
//
// Every check here is *structural*: it reasons about what a step can possibly
// have in context, never about whether the model did a good job. Nothing is
// blocked — flows still run, warnings are advisory.

import type { FlowInfo, FlowStep } from "./store.ts";
import { stepGateConflicts, whenRowsPath } from "./store.ts";
import { timezoneProblem } from "./clock.ts";
import { parseDateTime } from "./flow-option-values.ts";
import { FILTERABLE_TRIGGERS } from "./trigger-filter.ts";
import { contextStepWarnings } from "./step-reuse.ts";

/** What a `[[flow:x]]` step's options are called in a flow file, for the
 *  ones expandSubflows does not carry into the nested steps. */
const SUBFLOW_DROPPED: [keyof FlowStep, string][] = [
  ["approve", "an approval (!)"], ["when", "when:"], ["case", "case:"], ["else", "else:"],
  ["retry", "retry:"], ["timeout", "timeout:"], ["verify", "verify:"],
  ["onFail", "on-fail:"], ["waitSecs", "wait:"], ["waitTill", "wait:"], ["waitFor", "wait:"],
  ["ask", "ask:"], ["preview", "preview:"], ["delegate", "delegate:"], ["loop", "loop:"],
  ["until", "until:"], ["each", "each:"], ["max", "max:"], ["output", "output:"],
  ["schema", "schema:"], ["parallel", "parallel:"], ["maxTurns", "max_turns:"], ["limits", "limits:"],
];

export interface FlowWarning {
  /** Index into flow.steps, or null for a whole-flow warning. */
  step: number | null;
  /** 1-indexed line in the flow file, when the warning is about one step. */
  line?: number;
  message: string;
  detail: string;
  /** "error" for a value the parser could not read — `timeout: abc` — which
   *  `foldrun check` must fail on rather than note. Absent means advisory,
   *  which every structural warning in this file is. */
  level?: "error" | "warn";
  /** A stable tag for warnings a caller wants to single out — the deploy
   *  surfaces `kind: "outward"` as a non-blocking warning. */
  kind?: string;
  /** Previous diagnostic text, used to match existing check baselines. */
  legacyBaselineMessage?: string;
}

// Anaphora: phrases that only mean something if earlier output exists.
// Deliberately conservative — a false warning is worse than a missed one,
// because noisy warnings get ignored and then the real one is invisible too.
const REFERS_BACK =
  /\b(both|above|earlier|previous(ly)?|prior|the (changes|draft|research|results|findings|report|article|fixes|work)|what (they|the others?) (found|shipped|wrote|said))\b/i;

/** What exists in the workspace, when the caller knows. Optional: the lint
 *  is useful without it, and a caller that has the lists gets the reference
 *  checks too. */
export interface KnownNames {
  agents: string[];
  /** Agents that hold a tool declaring `outward: true` — one that sends,
   *  posts, buys or publishes. The caller resolves the grants; this file only
   *  needs the answer. Absent means the caller did not look, and the outward
   *  rule is skipped rather than guessed at. */
  outwardAgents?: string[];
  /** FOL-668: for each agent, why it cannot run a `reuse:` step (`reuseAgentProblem`), or null when it can.
   *  Absent means the caller did not look. */
  reuseAgents?: Record<string, string | null>;
}

/** One @, something either side, a dot in the domain, no whitespace. Written
 *  as string checks rather than a regex: the obvious pattern backtracks
 *  polynomially on a domain full of dots, and a lint that can be made slow
 *  by a flow file is a lint someone will turn off. */
function looksLikeAddress(a: string): boolean {
  const at = a.indexOf("@");
  if (at < 1 || at !== a.lastIndexOf("@") || /\s/.test(a)) return false;
  const domain = a.slice(at + 1);
  const dot = domain.indexOf(".");
  return dot > 0 && dot < domain.length - 1;
}

/** The assertion words a `verify:` may open with. Anything else is handed to
 *  a shell — see `checkVerify` in step-exec.ts, which owns this list. */
const VERIFY_ASSERTION = /^(contains|not-contains|matches|file|judge):\s/;

/** What a shell command has that a sentence does not: an operator that only
 *  means something to a shell, a path or bracket at the very start, or one
 *  of the commands these flows actually reach for. Deliberately NOT any
 *  punctuation a sentence might carry — the first version disqualified on
 *  `;`, `,`, `'` and `"`, so "the reply opens with GOOD; a GOOD reply names
 *  the SHA" read as shell and a guaranteed exit 127 sat in fix-desk unseen
 *  by the very lint written to catch it. */
const LOOKS_LIKE_SHELL =
  /&&|\|\||\s\|\s|\$\(|\$\{|`|\s[<>]\s|\d?>[>&]?\s|^\[|^[.~/]|^\s*\b(test|grep|egrep|find|head|tail|cat|ls|node|npm|npx|bash|sh|zsh|python3?|jq|awk|sed|curl|git|make|exit|n=|[A-Za-z_]+=)/;

/** A `verify:` that is a claim in English rather than a command. Conservative
 *  on purpose, the same bargain as REFERS_BACK: it must have no assertion
 *  prefix, nothing shell-shaped anywhere in it, and enough words to be a
 *  sentence — so a bare `./check.sh` or a one-word command is left alone and
 *  the warning only fires where the author plainly wrote prose. */
/**
 * Why a `matches:` pattern will not compile, or null when it does. The
 * runtime tests it as a JavaScript RegExp with the `i` flag (step-exec.ts,
 * evals.ts), and a pattern that throws fails its check on every run with
 * "invalid regular expression". The usual cause is another dialect: on
 * 2026-10-21 Python's inline `(?m)` broke five eval checks on vaza, and
 * nothing said so before they ran.
 */
export function regexProblem(pattern: string): string | null {
  try {
    new RegExp(pattern, "i");
    return null;
  } catch (err) {
    const why = err instanceof Error ? err.message.replace(/^Invalid regular expression: /, "") : String(err);
    const inline = /\(\?[a-z]+\)/.test(pattern)
      ? " — JavaScript has no inline flags like (?m); write (^|\\n) for the start of a line"
      : "";
    return `is not a valid JavaScript regular expression (${why})${inline}`;
  }
}

function looksLikeProse(verify: string): boolean {
  const v = verify.trim();
  if (!v || VERIFY_ASSERTION.test(v)) return false;
  if (LOOKS_LIKE_SHELL.test(v)) return false;
  return v.split(/\s+/).length >= 4;
}

export function lintFlow(flow: FlowInfo, known?: KnownNames): FlowWarning[] {
  const warnings: FlowWarning[] = [];
  const agentNames = known ? new Set(known.agents) : null;

  // A frontmatter enum the parser could not read, or a step line whose
  // `[[target]]` is malformed — recorded by parseFlow, reported here at
  // error level so `foldrun check` fails on it, the way a bad step option
  // does. A value nothing can read is never a silent default.
  for (const fp of flow.frontProblems ?? []) {
    warnings.push({ step: null, level: "error", message: fp, detail: "The line is written but its value cannot be read, so a run would use a silent default instead of what the author meant. Write one of the values the option names, or a target in lower case, digits and dashes." });
  }

  // Cron's oldest trap, and an expensive one: when day-of-month AND
  // day-of-week are both restricted they are OR'd, not AND'd — the scheduler
  // does it too, correctly (`domRestricted && dowRestricted` → `domOk ||
  // dowOk`). So `0 5 1-7 * 5`, which every reader parses as "first Friday of
  // the month", fires every Friday AND every day of the first week: about
  // eleven runs where one was meant. Nothing about the expression looks wrong,
  // which is exactly why it needs saying here rather than being discovered on
  // the bill.
  // An approvers list only one word can satisfy. `approvers: [editors]` is
  // a role that is not `admins` and not an address; mayApprove would then
  // refuse every person, and the gate could only ever be answered by an
  // emailed link. Said here rather than discovered at the gate.
  const odd = (flow.approvers ?? []).filter((a) => a !== "admins" && !looksLikeAddress(a));
  if (odd.length) {
    warnings.push({
      step: null,
      message: `approvers: ${odd.join(", ")} — not an email address, and the only role word is admins`,
      detail: "Each entry is an address that may answer this flow's gates, or the word `admins`. Anything else matches nobody, and a list nobody matches locks every gate.",
    });
  }
  // A flow with an approvers list and no gate at all is a rule the author
  // believes is in force and which does nothing — the worst kind of safety
  // control.
  if (flow.approvers?.length && !flow.steps.some((s) => s.approve || s.ask)) {
    warnings.push({
      step: null,
      message: "approvers: is set but no agent in this flow waits for a person",
      detail:
        "Nothing here waits for a person, so the list has no effect. Mark the agent that needs " +
        "a second pair of eyes with `!` (or `approve: true`), or drop the approvers: line.",
    });
  }
  // A zone nobody can read is two faults at once: the cron fires at the
  // wrong hour, and every step's calendar quietly falls through to the level
  // above. Both are invisible in a green run, so `foldrun check` refuses it.
  const zoneProblem = timezoneProblem(flow.timezone);
  if (zoneProblem) {
    warnings.push({
      step: null,
      level: "error",
      message: zoneProblem,
      detail:
        "This is the zone the schedule fires in AND the calendar every agent in this flow works " +
        "to. Unreadable, the schedule falls back to UTC and each agent inherits the project's " +
        "zone instead of this one.",
    });
  }
  // A deadline on a gate that does not exist reads as a safety net and is not
  // one. Same reasoning, said separately because the fix is different.
  if (flow.approveWithin && !flow.steps.some((s) => s.approve || s.ask)) {
    warnings.push({
      step: null,
      message: "approve_within: is set but no agent in this flow waits for a person",
      detail: "Nothing waits for a person, so nothing can expire. Mark an agent with `!`, or drop the line.",
    });
  }
  // A throttle no schedule can ever trip: the flow cannot run more often
  // than its cron fires, so a floor below that interval never fires either.
  // Cheap to write, silently pointless, and a reader will believe it.
  if (flow.throttle && flow.trigger === "schedule" && flow.schedule) {
    warnings.push({
      step: null,
      message: `throttle: on a scheduled flow — check it is shorter than the schedule, or it will drop runs you meant to happen`,
      detail:
        "A schedule already decides how often this runs. A throttle longer than the gap between " +
        "fires silently skips them; if that is what you want, say it in the cron instead.",
    });
  }
  // `idempotency:` only has a delivery to read on a trigger that receives
  // one. On a schedule or a chained flow there is no request and no field,
  // so the key is inert.
  if (flow.idempotency && flow.trigger !== "webhook" && flow.trigger !== "email") {
    warnings.push({
      step: null,
      message: `idempotency: has nothing to read on trigger: ${flow.trigger}`,
      detail:
        "A delivery id comes off an incoming request, so this only does something for " +
        "trigger: webhook or trigger: email. On any other trigger it is ignored.",
    });
  }
  // `catchup:` is about a fire that was missed, which only a clock can miss.
  if (flow.catchup && flow.trigger !== "schedule") {
    warnings.push({
      step: null,
      message: `catchup: has no effect on trigger: ${flow.trigger}`,
      detail: "Only a schedule can miss a fire. Every other trigger happens when it happens.",
    });
  }
  if (flow.schedule) {
    const [, , dom, , dow] = flow.schedule.trim().split(/\s+/);
    if (dom && dow && dom !== "*" && dow !== "*") {
      warnings.push({
        step: null,
        message: `schedule "${flow.schedule}" restricts both day fields — cron runs it on EITHER, not both`,
        detail:
          "Day-of-month and day-of-week are OR'd when both are set, so this fires far more often " +
          "than it reads. For \"the Nth weekday of the month\" there is no cron form; use a plain " +
          "day-of-month (`0 5 3 * *`) for monthly, or a plain weekday (`0 5 * * 1`) for weekly.",
      });
    }
  }

  // Trigger shapes that can never fire, said at check time rather than
  // discovered as a flow that "never runs".
  if (flow.budgetProblem) {
    warnings.push({ step: null, message: flow.budgetProblem, detail: "A flow's `budget:` is a checkpoint for one run — a number in USD, or `unlimited`: once the run has spent it, it asks a person before it starts the next agent. A cap over a day, week or month belongs in the project's or the organization's AGENTS.md, where it means every run put together." });
  }
  if (flow.trigger === "once" && !flow.at) {
    warnings.push({ step: null, message: "trigger: once needs an `at:` instant", detail: "Write `at: 2026-09-05T09:00:00+10:00` (ISO 8601). Without a readable instant this flow never fires." });
  }
  if (flow.trigger === "watch" && !/^https?:\/\//.test(flow.url ?? "")) {
    warnings.push({ step: null, message: "trigger: watch needs an http(s) `url:`", detail: "The scheduler polls that URL and starts the flow when its content changes." });
  }
  if (flow.trigger === "flow") {
    if (!flow.after) warnings.push({ step: null, message: "trigger: flow needs `after: <flow>`", detail: "Name the flow of this project whose finishing starts this one." });
    else if (flow.after === flow.name) warnings.push({ step: null, message: "trigger: flow — a flow cannot chain on itself", detail: "That is a loop with no bound. Chain on the flow that produces what this one needs." });
  }
  if (flow.signature && !flow.signingSecret) {
    warnings.push({ step: null, message: `signature: ${flow.signature} needs \`signing_secret: \${NAME}\``, detail: "Every delivery will be refused until the secret is named and set in Project Settings → Secrets." });
  }
  if (flow.filter != null && !(FILTERABLE_TRIGGERS as readonly string[]).includes(flow.trigger)) {
    warnings.push({ step: null, message: `filter: only applies to a webhook, email, flow, storage or websocket trigger`, detail: `trigger: ${flow.trigger} delivers no payload to match, so the filter does nothing here.` });
  }
  if (flow.signature && flow.trigger !== "webhook") {
    warnings.push({ step: null, message: "signature: only applies to trigger: webhook", detail: "Inbox and other triggers do not carry a provider signature; the line does nothing here." });
  }

  if (flow.steps.length === 0) return warnings;

  const firstGroup = Math.min(...flow.steps.map((s) => s.group));

  flow.steps.forEach((step, i) => {
    const inFirstGroup = step.group === firstGroup;

    for (const message of stepGateConflicts(step)) {
      warnings.push({ step: i, line: step.line, level: "warn", kind: "gate-conflict", message,
        detail: "Use one of approval, ask: or wait: event on a step." });
    }

    // A value the parser refused. Not advisory: the run would go ahead on
    // a number the author never wrote — `timeout: 15m` ran as one second
    // for as long as this was a coercion — so the check fails instead.
    for (const problem of step.problems ?? []) {
      warnings.push({
        step: i,
        line: step.line,
        level: "error",
        ...(problem.startsWith("retry: ") ? { kind: "retry-option" } : {}),
        message: problem,
        detail: problem.startsWith("reuse: —")
          ? "reuse: true replays the stored answer of an agent that was given exactly the same, so only a read-only " +
            "checker over declared files may use it (FOL-668): tools: [read], disallowedTools: [install], an inputs: " +
            "list, no secrets, hooks or runtime, and nothing that asks a person, waits, loops, delegates or acts."
          : problem.startsWith("run: —")
          ? "A run: line runs a shell command in the named agent's sandbox and calls no model (FOL-667), " +
            "so an option that asks for a model or its tool calls has nothing to act on. Remove it, or drop run: " +
            "and let the agent do the work."
          : "The option is written but its value cannot be read, and a run would not do what the " +
            "line says. Durations are seconds or 90s / 30m / 4h / 3d; counts are whole numbers " +
            "within the key's cap (retry and loop at most 5, max at most 20).",
      });
    }

    for (const message of contextStepWarnings(step)) {
      warnings.push({ step: i, line: step.line, message, detail: "context: inputs hands the agent its instruction and the files its inputs: names, not the results or data of the agents before it (FOL-668)." });
    }
    const reuseAgent = step.reuse && step.agent ? known?.reuseAgents?.[step.agent] : undefined;
    if (reuseAgent) {
      warnings.push({
        step: i,
        line: step.line,
        level: "error",
        message: `reuse: — ${step.agent} cannot reuse an answer: ${reuseAgent}`,
        detail: "Give the checker an agent of its own with tools: [read] and disallowedTools: [install], or remove reuse:.",
      });
    }

    // An instruction written over more than one line. It is read in full
    // now, but the parser had to decide where it stopped, and the line
    // below a wrapped instruction is one edit away from being prose. Said
    // out loud so an author who meant to wrap can see it, and one who did
    // not can see what got joined on.
    if (step.wrapped) {
      warnings.push({
        step: i,
        line: step.line,
        message: `"${step.subflow ?? step.agent}" has an instruction spread over more than one line`,
        detail:
          "An agent's instruction ends where its line in the flow ends: the indented lines directly under it " +
          "are joined on, and the first blank line, option, heading, bullet or unindented line " +
          "finishes it. Put the whole instruction on the agent's own line — one line, however " +
          "long — so what the agent is told does not depend on where the paragraph below begins.",
      });
    }

    // The first group starts with context = null. An instruction that points
    // at earlier output therefore points at nothing.
    if (inFirstGroup && step.instruction && REFERS_BACK.test(step.instruction)) {
      warnings.push({
        step: i,
        line: step.line,
        message: `"${step.subflow ?? step.agent}" refers to earlier work but runs first`,
        detail:
          "Agents in the first group start with no context — nothing has run yet. This agent will " +
          "invent what it was asked to review rather than fail. Move it to a later group.",
      });
    }

    // A resolved older spelling is advisory. Suggest the replacement once per step.
    {
      const rowsOf = step.when ? whenRowsPath(step.when) : null;
      const paths = [
        ["each: rows of", step.eachPath],
        ["when: rows of", rowsOf],
        ["verify:", step.verify],
        ["run:", step.run],
        ["schema:", step.schemaPath],
        ["the instruction", step.instruction],
      ];
      const spots = paths.filter(([, value]) => value && /(?:^|[^\w/.-])(?:workspace\/|\.\.\/\.\.\/(?:storage|state)\b)/.test(value));
      if (spots.length) {
        const legacySpots = paths.filter(([field, value]) => field !== "run:" && value && /\.\.\/\.\.\/(storage|state)\b/.test(value));
        const agent = step.subflow ?? step.agent;
        warnings.push({
          step: i,
          line: step.line,
          kind: "spelling",
          message: `"${agent}" uses an older project path in ${spots.map(([field]) => field).join(", ")}`,
          ...(legacySpots.length ? { legacyBaselineMessage: `"${agent}" writes ../../storage or ../../state in ${legacySpots.map(([field]) => field).join(", ")}` } : {}),
          detail: "Use project/… for a path from the project root, for example project/storage/… or project/state/….",
        });
      }
    }

    // A gate with no `preview:` shows only the previous step's reply and
    // whatever files that reply happens to name. The person deciding sees a
    // summary, not the thing — unless the agent remembered. A question
    // (`ask:`) says what it wants to know in its own words: nothing to show.
    if (step.approve && !step.preview?.length) {
      warnings.push({
        step: i,
        line: step.line,
        message: `"${step.subflow ?? step.agent}" is a gate with no preview:`,
        detail:
          "The approval box shows the previous agent's reply and any storage/ file it names. " +
          "Declare what to show — `preview: draft/*.mdx, draft/images/*.webp` — so the approver " +
          "always sees the document, not a pointer, even when the agent forgets to name it.",
      });
    }

    // A step that can act on the outside world, with nothing to say whether
    // it did. The two answers are a check the runtime can fail on, or a
    // person; either is fine, neither is not. This is the one lint here that
    // is an error: every other structural warning costs a reread, and this
    // one costs a send nobody can take back.
    if (known?.outwardAgents?.includes(step.agent ?? "") && !step.verify && !step.approve && !step.ask) {
      warnings.push({
        step: i,
        line: step.line,
        level: "error",
        kind: "outward",
        message: `[[${step.agent}]] can act outside this project and has no verify: and no gate here`,
        detail:
          "An agent that sends, posts, buys or publishes needs one of two things: a `verify:` the " +
          "runtime can fail the agent on — a receipt file, a ledger row, the reply's own verdict " +
          "line — or a person, with `!` or `ask:`. Without either, an agent that sent nothing and an " +
          "agent that sent everything end the same way: reported as done.",
      });
    }

    // retry: re-runs a failed step from the start. For a step that sends,
    // a failure can come after the send — the verify: or the JSON check
    // failed on a step whose email went — and the retry sends it again. The
    // runner declines that one retry (see actedThenFailedCheck in runner.ts)
    // but a crash mid-send still reruns; the author should know.
    if (known?.outwardAgents?.includes(step.agent ?? "") && step.retry) {
      warnings.push({
        step: i,
        line: step.line,
        kind: "outward",
        message: `[[${step.agent}]] can act outside this project and has retry: ${step.retry}`,
        detail:
          "A retry runs the agent's whole turn again, sends included. The runner does not retry a failure " +
          "that came from the check after the agent's tools ran, but an attempt that failed mid-way — " +
          "a timeout, a crash, a provider error after the first send — is retried and may repeat " +
          "what it already did. Make the send idempotent (check a ledger before sending), or drop retry:.",
      });
    }

    // `wait: until <field>` reads the same DATA. Nobody before it returning any is a run that fails there.
    if (step.waitTill !== undefined && parseDateTime(step.waitTill) === undefined && !step.problems?.some((p) => p.startsWith("wait:"))) {
      const earlier = flow.steps.filter((s) => s.group < step.group);
      if (!earlier.some((s) => s.output === "json" || s.subflow)) {
        warnings.push({
          step: i,
          line: step.line,
          message: `"${step.subflow ?? step.agent}" waits until ${step.waitTill} but no agent before it returns data`,
          detail:
            "wait: until <field> reads the time from the JSON an agent with `output: json` returned. Give the agent " +
            "before this one output: json, or write the date and time here: wait: until 2027-01-03T19:00.",
        });
      }
    }

    // `each: items` fans out over DATA, and only an `output: json` step in
    // an earlier group produces any. Without one the step expands to
    // nothing every time, quietly — the exact failure this file exists for.
    if (step.each === "items") {
      const feeder = flow.steps.some((s) => s.group < step.group && s.output === "json");
      if (!feeder) {
        warnings.push({
          step: i,
          line: step.line,
          message: `"${step.subflow ?? step.agent}" fans out with each: items but no agent before it returns data`,
          detail:
            "each: items reads the JSON array an agent with `output: json` returned. No agent before this " +
            "one declares output: json, so there are never any items and this agent is always skipped. " +
            "Add `output: json` to the agent that produces the list.",
        });
      }
    }

    // Two options that read another option to mean anything.
    if (step.parallel && !step.each) {
      warnings.push({
        step: i,
        line: step.line,
        message: `"${step.subflow ?? step.agent}" has parallel: but no each:`,
        detail: "parallel: caps how many instances of a fan-out run at once. Without each: there is one instance, and the line does nothing.",
      });
    }
    if ((step.schema !== undefined || step.schemaPath) && step.output !== "json") {
      warnings.push({
        step: i,
        line: step.line,
        message: `"${step.subflow ?? step.agent}" has schema: but no output: json`,
        detail: "schema: describes the JSON value an agent with output: json returns. Without output: json nothing is parsed, so nothing is checked. Add `output: json`.",
      });
    }

    // The step's own agent. `delegate:` and `on-fail:` are checked below and
    // the step's target was not, which is the reference that stops the run
    // rather than degrading it: the runner reaches the step, finds nothing to
    // run and fails it with `agent "<name>" not found in workspace`. A
    // scheduled flow does that at 3am, three times, before anyone looks.
    if (agentNames && step.agent && !step.subflow && !agentNames.has(step.agent)) {
      warnings.push({
        step: i,
        line: step.line,
        level: "error",
        kind: "step-agent",
        message: `[[${step.agent}]] is not an agent in this project`,
        detail:
          "This line has no agent to run. Every run of this flow fails here. Check the spelling " +
          "against `agents/<name>/agent.md` — the name is the folder's, not the file's heading — " +
          "or add the agent.",
      });
    }

    // A `verify:` written as a sentence. Two dialects share the key: a line
    // beginning `contains:`, `not-contains:`, `matches:`, `file:` or
    // `judge:` is an assertion, and ANYTHING else is handed to a shell. So
    // `verify: the reply names the clone it made` runs a program called
    // `the`, exits 127, and fails a step that did its job perfectly — every
    // run, with an error about bash that says nothing about the flow. The
    // fix is one word: the same sentence behind `judge:` is graded by a
    // model, which is what the author meant.
    if (step.verify && looksLikeProse(step.verify)) {
      warnings.push({
        step: i,
        line: step.line,
        level: "error",
        message: `verify: reads as a sentence, so it will be run as a shell command`,
        detail:
          `\`${step.verify.slice(0, 60)}${step.verify.length > 60 ? "…" : ""}\` has no assertion ` +
          "prefix, so the runtime executes it: the first word becomes the program and the agent " +
          "fails with `command not found`. Put `judge: ` in front to have a model grade the " +
          "claim, or write it as a shell command that exits 0 when the claim holds.",
      });
    }

    // A `verify: matches:` the runtime cannot compile fails the step on
    // every run, whatever the agent did.
    const verifyRe = step.verify ? /^matches:\s*(.*)$/.exec(step.verify.trim()) : null;
    // The same normalisation checkVerify applies (step-exec.ts): one quote
    // off each end, so the pattern checked is the pattern that runs.
    const reProblem = verifyRe ? regexProblem(verifyRe[1].trim().replace(/^["']|["']$/g, "")) : null;
    if (reProblem) {
      warnings.push({
        step: i,
        line: step.line,
        message: `verify: matches: ${reProblem}`,
        detail: "The runtime tests matches: as a JavaScript regular expression, case-insensitive. One that does not compile fails this agent on every run.",
      });
    }

    // A step's OTHER agent references — the ones no parser validates,
    // because they are options rather than the step's target. Both fail
    // silently and at the worst possible moment: a misspelled `delegate:`
    // name is simply never chosen (the runner filters picks to the declared
    // set), and a misspelled `on-fail:` is discovered only once something
    // has already gone wrong.
    if (agentNames) {
      for (const name of step.delegate ?? []) {
        if (!agentNames.has(name)) {
          warnings.push({
            step: i,
            line: step.line,
            message: `delegate: "${name}" is not an agent in this project`,
            detail:
              "The runner only accepts picks from the declared set, so this name can never be " +
              "chosen — the agent silently has one fewer colleague to call on. Fix the spelling, " +
              "or drop the name.",
          });
        }
      }
      if (step.onFail && !agentNames.has(step.onFail)) {
        warnings.push({
          step: i,
          line: step.line,
          message: `on-fail: "${step.onFail}" is not an agent in this project`,
          detail:
            "The recovery path is the one you cannot test by running the flow successfully. As " +
            "written, a failure here has nowhere to go and the agent just fails.",
        });
      }
    }
    if (step.onFail && step.onFail === step.agent && !step.subflow) {
      warnings.push({
        step: i,
        line: step.line,
        message: `on-fail: "${step.onFail}" is the agent that just failed`,
        detail:
          "The same agent is handed the same instruction with its own failure as context. That is " +
          "`retry:` with extra moves — name a different agent, or use retry:.",
      });
    }

    // `when:` tests the previous results, which the first group doesn't have.
    // `when: rows of` reads a file instead, which may well exist already.
    if (inFirstGroup && step.when && whenRowsPath(step.when) === null) {
      warnings.push({
        step: i,
        line: step.line,
        message: `"${step.subflow ?? step.agent}" has a when: condition but runs first`,
        detail:
          `Nothing has produced output yet, so "${step.when}" can never match and this agent will ` +
          "always be skipped. Move it after the agent whose output it depends on.",
      });
    }

    // A `[[flow:x]]` step is spliced in as the other flow's own steps, and
    // only its `?` and its instruction survive the splice. Everything else
    // written under it was dropped without a word — a `when:` that never
    // gated, a `!` that never asked.
    if (step.subflow) {
      const dropped = SUBFLOW_DROPPED.filter(([field]) => step[field] !== undefined).map(([, name]) => name);
      if (dropped.length) {
        warnings.push({
          step: i,
          line: step.line,
          message: `"flow:${step.subflow}" has ${dropped.join(", ")}, which a nested flow ignores`,
          detail:
            "A nested flow runs its own agents, with their own options; what is written under the " +
            "[[flow:…]] line is not applied to them. Put the option on the agents inside that flow, " +
            "or call an agent here instead.",
        });
      }
    }
  });

  // The same agent twice in one parallel group gets two identical contexts and
  // no way to divide the work — almost always a drag that landed wrong.
  const byGroup = new Map<number, FlowStep[]>();
  for (const s of flow.steps) byGroup.set(s.group, [...(byGroup.get(s.group) ?? []), s]);
  for (const [group, steps] of byGroup) {
    const counts = new Map<string, number>();
    for (const s of steps) {
      const key = s.subflow ? `flow:${s.subflow}` : s.agent;
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    for (const [agent, n] of counts) {
      if (n > 1) {
        warnings.push({
          step: null,
          message: `"${agent}" appears ${n} times in group ${group}`,
          detail:
            "Both copies run at the same time with identical context, so they'll do the same work " +
            "twice. Put them in different groups, or give each a distinct instruction.",
        });
      }
    }

    // A gate parks its whole group, and on approval every step in it starts
    // together. So `5. [[editor]]` beside `5! [[publisher]]` does not mean
    // "edit, then ask, then publish": the editor waits for the approval too,
    // and the publisher runs alongside it, reading files the editor has not
    // written yet. medium-desk's publisher did exactly that on 2026-09-28
    // (run-mukdjeh8-cr66): post.json was still empty when it started.
    const gated = (s: FlowStep) => Boolean(s.approve || s.ask || s.waitFor === "event");
    const gates = steps.filter(gated);
    const others = steps.filter((s) => !gated(s));
    if (gates.length && others.length) {
      const name = (s: FlowStep) => (s.subflow ? `flow:${s.subflow}` : s.agent);
      warnings.push({
        step: flow.steps.indexOf(gates[0]),
        line: gates[0].line,
        message: `"${name(gates[0])}" waits for a person but shares number ${group} with "${others.map(name).join('", "')}"`,
        detail:
          "Agents with the same number run together. The gate holds all of them until it is " +
          "approved, then they start at once — so the gated agent cannot use what the others " +
          `produce, and the approver sees none of it. To run the gated agent after them, number it ${group + 1}.`,
      });
    }
  }

  // A number with nothing under it is harmless to the runner, which only
  // orders groups, but it is almost always one step numbered twice: 3, 3, 4,
  // 5, 5!, 7 is a renumbering that missed the 5! that was meant to be 6.
  const numbers = [...byGroup.keys()].sort((a, b) => a - b);
  for (let i = 1; i < numbers.length; i++) {
    if (numbers[i] - numbers[i - 1] < 2) continue;
    const missing = numbers[i - 1] + 1 === numbers[i] - 1 ? `${numbers[i - 1] + 1}` : `${numbers[i - 1] + 1} to ${numbers[i] - 1}`;
    const shared = [...byGroup.entries()].filter(([, s]) => s.length > 1).map(([g]) => g);
    warnings.push({
      step: null,
      message: `the numbers go from ${numbers[i - 1]} to ${numbers[i]}; nothing is numbered ${missing}`,
      detail:
        "The same number means \"run together\", so a gap usually means an agent kept an old number " +
        "after a renumbering" +
        (shared.length ? ` — ${shared.map((g) => `number ${g}`).join(", ")} has more than one agent; check whether one of them belongs in the gap.` : "."),
    });
  }

  return warnings;
}
