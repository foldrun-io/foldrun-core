// Why a step failed, said to the customer (FOL-124).
//
// A failed step's record keeps every error it wrote; the runs list, the run
// page, the API and `foldrun report` used to print the last one as it was —
// "sandbox ended: OOMKilled (exit 137)" — which is true and says nothing
// about what to do. This is the one place that turns a failed step into
// three things every surface shows alike:
//
//   · its class, in the ops log's vocabulary (ops-log.ts ERROR_CLASSES), so
//     the operator's dashboards and the customer's view count the same
//     failure the same way;
//   · a sentence for the customer: exact where the cause is a limit ("used
//     3.9 GiB of the 4 GiB its size allows"), naming the site where it is a
//     network refusal (the list is the customer's own), and generic — never
//     how it was found — where it is a security control;
//   · what to do: a lighter setting, a larger one, or a plan that allows
//     more.
//
// Pure: the web tier, the platform and the CLI read the same answer.

import type { ErrorClass } from "./ops-log.ts";
import { platformCause } from "./issues.ts";

/** What went wrong, one level finer than the class: what the message and
 *  the fix are about. */
export const FAILURE_KINDS = [
  "memory", //   out of memory, or a step that asks for more than it may hold
  "cpu", //      a step that asks for more cores than it may hold
  "disk", //     out of disk, or more than it may hold
  "timeout", //  ran past its timeout:
  "network", //  a site its network: list does not allow
  "security", // stopped by a platform security control
  "budget", //   a budget: ran out
  "check", //    its verify:, output: json or schema did not hold
  "model", //    the model refused, is at its cap, or is overloaded
  "credential", // the model credential was refused
  "stopped", //  a person or a key stopped it
  "code", //     the account's own code failed: a script, a tool, a hook
  "platform", // ours: a sandbox that could not start, a lost worker
  "other", //    none of the above; the step's own words
] as const;
export type FailureKind = (typeof FAILURE_KINDS)[number];

export interface FailureExplained {
  /** The ops log's class (ops-log.ts) — the same word the operator sees. */
  class: ErrorClass;
  kind: FailureKind;
  /** What happened, for the customer, in one sentence. */
  message: string;
  /** What to do about it, or null when there is nothing they can do. */
  fix: string | null;
  /** A limit's figures, when the cause is one: what the step used or asked
   *  for (null when the sandbox ended before it could be read) and what it
   *  may hold, in `unit`. */
  used?: number | null;
  allowed?: number;
  unit?: "GiB" | "vCPU" | "s";
  /** Whose limit it was, for a limit: the step's own maximum, its run's,
   *  workspace's or account's pool, the install's, or the largest node. */
  scope?: LimitScope;
  /** The site a network refusal named. */
  host?: string;
}

export type LimitScope = "step" | "run" | "workspace" | "account" | "install" | "node";

/** The one text a security control writes as a step's error. What it found
 *  and how goes to the platform's security record, never to the step's
 *  trail: the trail is the customer's. */
export const SECURITY_STOP = "stopped by a platform security control";

/** The only way to write a security stop onto a step: the fixed sentence and
 *  the `security` flag, set host-side. It takes no argument on purpose —
 *  there is nowhere to put evidence. Text alone never counts as one: a
 *  step's own output can say anything (run-container.ts parseDriverLine
 *  never copies the flag from a sandbox). */
export function securityStopEvent(at = new Date()): { t: string; type: "error"; text: string; security: true } {
  return { t: at.toISOString(), type: "error", text: SECURITY_STOP, security: true };
}

/** What a step's row in the runs index keeps so a list can say a limit's
 *  figures and a refused site without reading the whole record
 *  (store.ts summarizeRun). Absent on rows written before 5 Nov 2026. */
export interface FailureFacts {
  size?: string;
  memGiB?: number;
  diskGiB?: number;
  peakMemBytes?: number | null;
  /** Sites the egress proxy refused this step — off its network: list, or
   *  a site none of its secrets is bound to — newest last, at most five. */
  refusedHosts?: string[];
  secretHosts?: string[];
  /** Its error was a security stop (securityStopEvent). */
  security?: true;
  /** Its error was a failed check's (verify:, output: json, schema:). */
  check?: true;
  /** A person stopped it (FOL-740): its trail has the stop's line, whatever
   *  the sandbox said after it. */
  stopped?: true;
  /** The explanation of its whole error, when the row keeps only the first
   *  500 characters of it (FOL-657): the words that say why may be past the
   *  cut ("… OOMKilled"), so the excerpt is not classified again. */
  explained?: FailureExplained;
}

/** As much of a step as this reads. */
export interface FailedStepLike {
  events: { t?: string; type: string; text: string; check?: boolean; security?: boolean }[];
  size?: string;
  reserved?: { cpus: number; memGiB: number; diskGiB?: number } | null;
  actual?: { peakMemBytes: number | null } | null;
  failureFacts?: FailureFacts;
}

const GIB = 1024 ** 3;
/** A figure as the platform's messages write one: 4, 0.5, 3.9. */
const fmt = (n: number) => String(Math.round(n * 10) / 10);

/** The refusal line the egress proxy writes (network.ts refusalText). */
const REFUSED_SITE = /network: (\S+?) is not a site this (?:step|agent) may reach/;
/** And the bound-secret refusal: a host the step's secrets were not granted to. */
const REFUSED_SECRET_HOST = /^egress: [A-Z]+ (\S+?) refused — not a host this (?:step|agent)'s secrets were granted to/;

/** The sites the egress proxy refused this step, newest last: from its
 *  trail, else what its index row kept. `secret`: refused because no secret
 *  is bound to it, not for the network: list. */
export function refusedSites(step: Pick<FailedStepLike, "events" | "failureFacts">): { host: string; secret: boolean }[] {
  const out: { host: string; secret: boolean }[] = [];
  for (const e of step.events) {
    if (e.type === "error") continue;
    const site = REFUSED_SITE.exec(e.text);
    if (site && /Refused\.\s*$/.test(e.text)) out.push({ host: site[1].toLowerCase(), secret: false });
    const sec = REFUSED_SECRET_HOST.exec(e.text);
    if (sec) out.push({ host: sec[1].toLowerCase(), secret: true });
  }
  if (out.length || !step.failureFacts) return out;
  const secret = new Set(step.failureFacts.secretHosts ?? []);
  return (step.failureFacts.refusedHosts ?? []).map((host) => ({ host, secret: secret.has(host) }));
}

function refusedHost(line: string): { host: string; secret: boolean } | null {
  const site = REFUSED_SITE.exec(line);
  if (site) return { host: site[1].toLowerCase(), secret: false };
  const sec = REFUSED_SECRET_HOST.exec(line);
  return sec ? { host: sec[1].toLowerCase(), secret: true } : null;
}

/** A host as the index may keep one: a DNS name or an address, nothing else. */
const HOST = /^[a-z0-9._:\[\]-]{1,253}$/;

/** What the index row of a failed step keeps for explainFailure: figures and
 *  host names, never prose. */
export function failureFactsOf(step: FailedStepLike): FailureFacts | undefined {
  const sites = refusedSites({ events: step.events }).filter((r) => HOST.test(r.host));
  const hosts = [...new Set(sites.map((r) => r.host))].slice(-5);
  const secretHosts = [...new Set(sites.filter((r) => r.secret).map((r) => r.host))].filter((h) => hosts.includes(h));
  const facts: FailureFacts = {
    ...(step.size ? { size: step.size } : {}),
    ...(step.reserved?.memGiB ? { memGiB: step.reserved.memGiB } : {}),
    ...(step.reserved?.diskGiB ? { diskGiB: step.reserved.diskGiB } : {}),
    ...(typeof step.actual?.peakMemBytes === "number" ? { peakMemBytes: step.actual.peakMemBytes } : {}),
    ...(hosts.length ? { refusedHosts: hosts } : {}),
    ...(secretHosts.length ? { secretHosts } : {}),
    ...(step.events.some((e) => e.type === "error" && e.security === true) ? { security: true as const } : {}),
    ...(step.events.filter(isFailureError).at(-1)?.check ? { check: true as const } : {}),
    ...(stoppedAtEnd(step) ? { stopped: true as const } : {}),
  };
  return Object.keys(facts).length ? facts : undefined;
}

const UPGRADE = "or a plan that allows more (Billing)";

const SCOPES: Record<string, LimitScope> = {
  "this run's": "run",
  "this project's": "workspace",
  "this workspace's": "workspace",
  "this organization's": "account",
  "this account's": "account",
  "the install's": "install",
  "the largest node's": "node",
};

/** The room gate's "never fits" sentences (platform pod-room.ts tooBig —
 *  its tests feed every one of them through here). */
function tooBig(reason: string): FailureExplained | null {
  reason = reason.replaceAll("’", "'");
  const kindOf = (unit: string): FailureKind => (unit === "vCPU" ? "cpu" : unit === "GiB" ? "memory" : "disk");
  const one = /this (?:step|agent) holds ([\d.]+) (GiB of disk|GiB|vCPU) and one (?:step|agent) on this (?:account|organization) may hold ([\d.]+)/.exec(reason);
  if (one) {
    const need = Number(one[1]);
    const cap = Number(one[3]);
    const kind = kindOf(one[2]);
    const what = kind === "memory" ? "GiB of memory" : one[2];
    return {
      class: "policy_denied",
      kind,
      message: `This agent asks for ${fmt(need)} ${what}; one agent on this organization may hold ${fmt(cap)} ${kind === "cpu" ? "vCPU" : "GiB"}.`,
      fix: `Ask for less with compute: on the agent, ${UPGRADE}.`,
      used: need,
      allowed: cap,
      unit: kind === "cpu" ? "vCPU" : "GiB",
      scope: "step",
    };
  }
  const pool = /this (?:step|agent) holds ([\d.]+) (GiB of disk|GiB|vCPU), more than (this run's|this (?:workspace|project|account|organization)'s|the install's|the largest node's) ([\d.]+)/.exec(reason);
  if (pool) {
    const need = Number(pool[1]);
    const cap = Number(pool[4]);
    const kind = kindOf(pool[2]);
    const scope = SCOPES[pool[3]];
    const what = kind === "memory" ? "GiB of memory" : pool[2];
    const fix =
      scope === "run" ? "Ask for less with compute: on the agent, or raise the flow's compute:."
      : scope === "workspace" ? "Ask for less with compute: on the agent, or raise the project's compute: (its AGENTS.md)."
      : scope === "account" ? `Ask for less with compute: on the agent, raise the organization's compute: (Settings → Defaults & policies → Governance), ${UPGRADE}.`
      : "Ask for less with compute: on the agent: no machine here can hold an agent this big.";
    return {
      class: "policy_denied",
      kind,
      message:
        scope === "node"
          ? `This agent asks for ${fmt(need)} ${what}; the largest machine here holds ${fmt(cap)}.`
          : `This agent alone asks for ${fmt(need)} ${what}, more than ${scope === "workspace" ? "this project's" : scope === "account" ? "this organization's" : pool[3]} ${fmt(cap)} for all its agents together.`,
      fix,
      used: need,
      allowed: cap,
      unit: kind === "cpu" ? "vCPU" : "GiB",
      scope,
    };
  }
  return null;
}

const MEMORY = /\bOOMKilled\b|JavaScript heap out of memory|out of memory|Cannot allocate memory|\bENOMEM\b/i;
const DISK = /no space left on device|\bENOSPC\b|\bEDQUOT\b|disk quota exceeded|ephemeral local storage usage exceeds/i;
/** The cluster evicting a step because the MACHINE ran short — not the
 *  step over its own limit. */
const NODE_PRESSURE = /\bEvicted\b[^\n]*\bThe node (was|had) (low on|condition)|\bnode (was )?low on resource\b/i;

/**
 * Why this failed step failed, for the customer. `reason` is its last error
 * (store.ts runFailure); the step gives the figures a limit's message says.
 */
/** The runner's (and model-env's) refusal when a hosted account has no model
 *  key of its own: the whole sentence, so a step's own "no model key …" error
 *  is not mistaken for it (Codex). */
export const NO_MODEL_KEY = /^no model key: this (?:account|organization) runs on its own API key, and none is set\b/;

/** The same refusal where own keys are off (model-env.ts NO_PLAN): the
 *  account needs a plan, not a key. */
export const NO_PLAN = /^no plan: this platform runs every model call on its own models, and this (?:account|organization) has no plan\b/;

/** The lines a person's stop writes on a step: the queue's (queue.ts, with or
 *  without who) and a step's own mid-step one (step-exec.ts, run-k8s.ts). */
const STOP_LINE = /^(stopped by a person\b|cancelled by .+ — sandbox destroyed|run: the run was stopped before the command started\b)|^verify .* → stopped by a person mid-check$/;

/** Did a person stop this run (FOL-740)? The run length limit sets the same
 *  flag, with its own name in stoppedBy (runner.ts): that is a limit, not a stop. */
export function personStopped(run: { stopRequested?: boolean; stoppedBy?: string }): boolean {
  return run.stopRequested === true && run.stoppedBy !== RUN_LENGTH_STOPPER;
}

/** What the runner writes in stoppedBy when the run length limit ends a run. */
export const RUN_LENGTH_STOPPER = "the run length limit";

/** A `run:` command that ran and failed: a non-zero exit or a signal. */
const RUN_COMMAND_FAILED = /^run: the command (exited -?\d+|killed by (SIG[A-Z0-9]+))/;
/** The refusal a run: line gets before its command starts, and why. */
const RUN_NOT_RUN = /^run: (.+) — the command did not run$/;
/** The refusals that are the install's: no sandbox for a command here. */
const NO_COMMAND_SANDBOX = /\bsandbox\b|executor does not say it runs commands/;

/** The sandbox's own end, as the runner and executors write it. */
/** The sandbox's end that a stop causes: the pod removed. An OOMKilled or an
 *  eviction is its own cause, stop or not. */
const SANDBOX_END = /^sandbox (ended: pod gone\b|ended: Error \(exit 143\)$|\S+ is gone\b)/;

/** The stop's line on a step when only the sandbox's end comes after it. */
function stoppedAtEnd(step?: FailedStepLike | null): string | undefined {
  const errors = step?.events.filter(isFailureError) ?? [];
  const i = errors.findLastIndex((e) => STOP_LINE.test(e.text ?? ""));
  return i >= 0 && errors.slice(i + 1).every((e) => SANDBOX_END.test(e.text ?? "")) ? errors[i].text : undefined;
}

export function explainFailure(reason: string, step?: FailedStepLike | null, ctx?: { stopped?: boolean }): FailureExplained {
  const facts = step?.failureFacts;
  const text = String(reason ?? "");
  if (facts?.explained) return facts.explained;

  // A security control — only the flag a host-side writer sets
  // (securityStopEvent), never words that could come from the step itself.
  if (facts?.security || step?.events.some((e) => e.type === "error" && e.security === true)) {
    return {
      class: "policy_denied",
      kind: "security",
      message: "This agent was stopped by a platform security control.",
      fix: "If you think this is a mistake, write to hello@foldrun.io with the run's id.",
    };
  }

  // A person's stop (FOL-740): the queue writes its line when the stop lands
  // (queue.ts), and the sandbox's own end ("sandbox ended: pod gone") comes
  // after it, because the stop is what removed the pod. The stop is why — but
  // only when nothing but the sandbox's end follows it, so a line a step
  // printed early cannot relabel a failure of its own; and `stopped` (the run
  // says a person stopped it) reads a bare sandbox end the same way, for a
  // record whose stop line a later save wrote over.
  if (STOP_LINE.test(text) || facts?.stopped || stoppedAtEnd(step) || (ctx?.stopped && SANDBOX_END.test(text))) {
    const line = STOP_LINE.test(text) ? text : stoppedAtEnd(step);
    return { class: "cancelled", kind: "stopped", message: line ? firstSentence(line) : "Stopped by a person.", fix: null };
  }

  // A `run:` line refused before it started (runner.ts, step-exec.ts): the
  // agent's grant, the flow's own rules, a shell rule or a tool.before hook
  // said no — the flow's setting, not foldrun's. It fell to the platform_error
  // bucket below and a schedule repeating it was counted as ours every tick
  // (staging, 19 Dec 2026). Wanting a sandbox is the install's, left to it.
  const notRun = RUN_NOT_RUN.exec(text);
  if (notRun && !NO_COMMAND_SANDBOX.test(notRun[1])) {
    return {
      class: "policy_denied",
      kind: "code",
      message: firstSentence(text),
      fix: /may not use Bash/.test(notRun[1])
        ? "Give the agent Bash in its tools: (and not in disallowedTools:, no permissionMode: plan), or move the run: line to an agent that has it, then rerun."
        : "Change the step or the rule it names so the command may run, then rerun.",
    };
  }

  // A `run:` step's own command failed (FOL-667's driver line, step-exec.ts):
  // the account's code, not foldrun's. Read before the patterns below, which
  // would otherwise read the command's own stderr ("expected OOMKilled") as
  // the platform's word. A SIGKILL is left to them, read without the stderr:
  // the kernel's out-of-memory kill is one.
  const cmd = RUN_COMMAND_FAILED.exec(text);
  // A site the proxy refused it is said with the failure, as for any program below.
  const refusedForCmd = cmd && step ? refusedSites(step).at(-1) : undefined;
  if (refusedForCmd) return networkRefusal(refusedForCmd, true, firstSentence(text));
  if (cmd && cmd[2] !== "SIGKILL") {
    return { class: "user_code_error", kind: "code", message: firstSentence(text), fix: "The agent's trail has the command's output; fix the command or what it runs and rerun." };
  }
  if (cmd) return explainFailure(text.split(" — ")[0].replace(/^run: /, ""), step, ctx);

  const big = tooBig(text);
  if (big) return big;

  const memGiB = step?.reserved?.memGiB ?? facts?.memGiB;
  const diskGiB = step?.reserved?.diskGiB ?? facts?.diskGiB;
  const peak = typeof step?.actual?.peakMemBytes === "number" ? step.actual.peakMemBytes : facts?.peakMemBytes ?? null;

  if (NODE_PRESSURE.test(text)) {
    return {
      class: /ephemeral|disk/i.test(text) ? "disk_full" : "oom",
      kind: "platform",
      message: `The machine the agent ran on ran short of ${/ephemeral|disk/i.test(text) ? "disk" : "memory"} and the cluster evicted the agent.`,
      fix: "Rerun it; if it happens again, a smaller compute: makes the agent easier to place.",
    };
  }
  if (DISK.test(text)) {
    const limit = /total limit of containers ([\d.]+)Gi\b/.exec(text);
    const allowed = diskGiB ?? (limit ? Number(limit[1]) : undefined);
    return {
      class: "disk_full",
      kind: "disk",
      message: allowed ? `The agent ran out of disk. Disk limit: ${fmt(allowed)} GiB.` : "The agent ran out of disk.",
      fix: "Give it more with compute: { disk: … } (up to what your plan allows one agent), or have it write less at once — large files in parts.",
      ...(allowed ? { used: null, allowed, unit: "GiB" as const, scope: "step" as const } : {}),
    };
  }
  if (MEMORY.test(text)) {
    const used = peak !== null && peak / GIB > 0.05 ? Math.round((peak / GIB) * 10) / 10 : null;
    return {
      class: "oom",
      kind: "memory",
      message: memGiB
        ? `The agent ran out of memory. Memory limit: ${fmt(memGiB)} GiB${used !== null ? `; last recorded peak: ${fmt(used)} GiB` : ""}.`
        : "The agent ran out of memory.",
      fix: `Give it more with compute: { memory: … } — up to what your plan allows one agent, ${UPGRADE} — or have it hold less at once.`,
      ...(memGiB ? { used, allowed: memGiB, unit: "GiB" as const, scope: "step" as const } : {}),
    };
  }

  const timedOut = /timed out after (\d+)s \(timeout: in the flow file\)/.exec(text);
  if (timedOut) {
    const secs = Number(timedOut[1]);
    return {
      class: "timeout",
      kind: "timeout",
      message: `The agent ran past its timeout: ${secs} seconds.`,
      fix: "Raise timeout: on the agent's line in the flow (in seconds), or give it less to do at once.",
      used: null,
      allowed: secs,
      unit: "s",
      scope: "step",
    };
  }
  if (/\bDeadlineExceeded\b/.test(text)) {
    return { class: "timeout", kind: "timeout", message: "The agent's sandbox ran past its time limit and was ended.", fix: "Rerun it; if it happens again, give the agent less to do or a longer timeout:." };
  }

  // The error itself is the egress proxy's refusal.
  const direct = refusedHost(text);
  if (direct) return networkRefusal(direct, false);

  // A stop at a run's budget gate (FOL-669): a person chose it, nothing to wait for.
  if (/^over budget .*stopped at the budget gate/.test(text)) {
    return { class: "policy_denied", kind: "budget", message: firstSentence(text), fix: "Run it again with a larger budget (the flow's budget:, or --budget / budget on the start), or continue with more at the gate next time." };
  }
  if (/^over budget|is at its budget/.test(text)) {
    return { class: "policy_denied", kind: "budget", message: firstSentence(text), fix: "Raise the budget: it names, or wait for its period to reset." };
  }
  if (text.startsWith(`stopped by ${RUN_LENGTH_STOPPER}`)) {
    return { class: "timeout", kind: "timeout", message: "The run ran past its run length limit and was stopped.", fix: "Raise the flow's run length limit, or give the run less to do." };
  }
  if (/^(run )?stopped by |stopped while waiting for room/.test(text)) {
    return { class: "cancelled", kind: "stopped", message: firstSentence(text), fix: null };
  }

  // The runner's own refusal before a sandbox is rented: the account has no
  // model key and may not run on the platform's. The account's setting,
  // not foldrun's fault: it fell to the platform_error bucket below and was
  // counted as ours (customer bench, 20 Nov 2026).
  if (NO_MODEL_KEY.test(text)) {
    return {
      class: "policy_denied",
      kind: "credential",
      message: "This organization has no model key for this run, and foldrun's models are not open to it.",
      fix: "Add one in Settings → Models (or `foldrun organization model set <provider> --key …`), or a provider: block in AGENTS.md, then rerun.",
    };
  }

  if (NO_PLAN.test(text)) {
    return {
      class: "policy_denied",
      kind: "credential",
      message: "This organization needs a plan: bringing your own model key is turned off on this platform.",
      fix: "Pick a plan in Billing → Plans, then rerun.",
    };
  }

  const lastError = step?.events.filter(isFailureError).at(-1);
  if (lastError?.check || facts?.check || /^verify\b|^output: json|^schema:/.test(text)) {
    return { class: "user_code_error", kind: "check", message: `The agent's check did not hold: ${firstSentence(text)}`, fix: "Read the agent's reply against what the check asks; change the check or the agent's instructions." };
  }

  const cause = platformCause(text);
  if (cause) {
    const kind: FailureKind = cause.key === "model-auth" ? "credential" : cause.key === "sandbox" || cause.key === "worker" ? "platform" : "model";
    return {
      class: kind === "platform" ? "platform_error" : kind === "credential" ? "policy_denied" : "model_error",
      kind,
      message: `${cause.label}.`,
      fix: cause.fix.charAt(0).toUpperCase() + cause.fix.slice(1),
    };
  }

  if (modelSupplyUnavailable(text)) {
    return { class: "platform_error", kind: "platform", message: firstSentence(text), fix: "Rerun it in a few minutes." };
  }
  if (/\b(Claude Code process|model process|the model stream ended|api\.anthropic\.com)\b/.test(text)) {
    return { class: "model_error", kind: "model", message: `The model's process failed: ${firstSentence(text)}`, fix: "Rerun it; if it fails the same way, the agent's trail has the model's last words." };
  }

  // The step's own program gave up, and the proxy had also refused it a
  // site: both said, the failure first — the trail does not prove which
  // came first, let alone that one caused the other.
  const refused = step ? refusedSites(step).at(-1) : undefined;
  if (refused) return networkRefusal(refused, true, firstSentence(text));

  if (/exited \(code \d+\)|exit code \d+|\(exit \d+\)|Traceback \(most recent call last\)|^hook\b|^script\b|^tool\b|SyntaxError|TypeError|ReferenceError/.test(text)) {
    return { class: "user_code_error", kind: "code", message: firstSentence(text), fix: "The agent's trail has the program's output; fix the script, tool or hook it names and rerun." };
  }
  // A bucket, not a diagnosis: the ops log counts the unknown as ours.
  return { class: "platform_error", kind: "other", message: firstSentence(text), fix: null };
}

/** A site the egress proxy refused, said with the site — the list is the
 *  customer's own. `onTrail`: the refusal is only on the trail and the
 *  step's error, `after`, is something else. */
function networkRefusal(r: { host: string; secret: boolean }, onTrail: boolean, after = ""): FailureExplained {
  const why = r.secret ? "none of its secrets is bound to that site" : "it is not on this agent's network: list";
  return {
    class: "policy_denied",
    kind: "network",
    message: onTrail ? `${after.replace(/[.\s]+$/, "")}. A request to ${r.host} was also refused: ${why}.` : `The agent was refused ${r.host}: ${why}.`,
    fix: r.secret
      ? `If a secret is meant for ${r.host}, bind it there: \`foldrun secrets sites NAME ${r.host}\`.`
      : `If this agent should reach ${r.host}, add just this site: network: [${r.host}] on the agent — the rest of its network: stays as it is.`,
    host: r.host,
  };
}

/** The reason's first line, trimmed to a sentence a table cell can hold. */
function firstSentence(text: string): string {
  const line = (text.split("\n").find((l) => l.trim()) ?? "").trim();
  return line.length > 300 ? `${line.slice(0, 297)}…` : line || "The agent failed without saying why.";
}

/** Do this step's events carry their times? A record written before they
 *  did cannot be split by try. */
const timed = (step: FailedStepLike) => step.events.some((e) => e.t);

/** The events written between two instants (ms), by their `t`. */
function eventsBetween(step: FailedStepLike, from: number, to: number): FailedStepLike["events"] {
  return step.events.filter((e) => {
    if (!e.t) return false;
    const at = Date.parse(e.t);
    return !(at < from) && !(at > to);
  });
}

/** An error that can be why a step failed. Runs saved before 25 Dec 2026 hold the
 *  note on output files that were not kept as an error, written after the step
 *  had ended: it hid the real reason (now an `info` line, run-outputs.ts noteRefused). */
function isFailureError(e: { type: string; text?: string }): boolean {
  // [\s\S]: a refused file's name may hold a line break.
  return e.type === "error" && !/^outputs: [\s\S]*\bnot kept\b/.test(e.text ?? "");
}

const lastError = (events: FailedStepLike["events"]) => events.filter(isFailureError).at(-1)?.text;

/** The step as its last try saw it (FOL-657): only the events from that
 *  try's start on (its own, and what the runner wrote after it), so a site
 *  refused in an earlier try is not read as why the step failed. The whole
 *  step when it has no tries or its events carry no times. Used for the
 *  step's failure, the run's, and the facts the runs index keeps. */
export function lastTryScope<S extends FailedStepLike & { tries?: AttemptLike[] }>(step: S): S {
  const from = Date.parse(step.tries?.at(-1)?.startedAt ?? "");
  return Number.isFinite(from) && timed(step) ? { ...step, events: eventsBetween(step, from, Infinity) } : step;
}

/** A failed step's own reason text (FOL-657): the last error its last try
 *  wrote (or the runner after it), else that try's stored error; never an
 *  earlier try's. */
export function lastTryError(step: FailedStepLike & { tries?: AttemptLike[] }): string | undefined {
  const scoped = lastTryScope(step);
  const lastTry = step.tries?.at(-1);
  return lastError(scoped.events) ?? (lastTry?.status === "failed" ? lastTry.error : undefined);
}

/** Why one step failed (FOL-657): its last error, in the same fixed `kind`,
 *  class, sentence and fix the run's failure gives, so an integrator can tell
 *  a customer why in their own words. Null for a step that did not fail. */
export function stepFailure(step: FailedStepLike & { status: string; tries?: AttemptLike[] }, ctx?: { stopped?: boolean }): StepFailure | null {
  if (step.status !== "failed") return null;
  const scoped = lastTryScope(step);
  const raw = lastTryError(step) ?? "failed without an error event";
  const explained = explainFailure(raw, scoped, ctx);
  return { reason: explained.kind === "security" ? explained.message : raw, ...explained };
}

/** The model door's raw API error, or the sentence modelErrorForPerson
 * leaves on the record. A bare status number could be an agent's output. */
export function modelSupplyUnavailable(text: string): boolean {
  if (/^(?:script|hook|tool|verify|WebFetch)\b|^run:|^output: json|^schema:/i.test(text)) return false;
  return /\bsupply_busy\b|\bClaude is busy right now\b|\bAPI Error:\s*5\d\d\b|\(HTTP 5\d\d\)|\bupstream (?:HTTP )?5\d\d\b|^the model call failed: Connection (?:refused|dropped|error)\b/i.test(text);
}

/** Unknown agent errors also land in platform_error (kind "other").
 * Require a diagnosis before overriding the author's optional marker. */
export function platformStepFailure(step: Parameters<typeof stepFailure>[0]): StepFailure | null {
  const failure = stepFailure(step);
  if (!failure) return null;
  if (failure.kind === "platform") return failure;
  if (failure.kind === "model" && platformCause(failure.reason)?.key === "model-busy") return failure;
  if (failure.kind === "other" && SANDBOX_END.test(failure.reason)) return failure;
  return null;
}

/** Why one attempt of a step failed (FOL-657): read from the events that
 *  attempt wrote, its full last error among them (the stored `error` is cut
 *  at 500 characters, and may lose the words that say why). The step's size,
 *  reservation and measured peak are its last attempt's (an earlier one may
 *  have run smaller, before a size-up), so only the last attempt reads them.
 *  A record whose events carry no times is read whole for its last attempt
 *  and by its stored error alone for the others. */
export function attemptFailure(step: FailedStepLike & { tries?: AttemptLike[] }, i: number, ctx?: { stopped?: boolean }): StepFailure | null {
  const t = step.tries?.[i];
  if (!t || t.status !== "failed") return null;
  const last = i === (step.tries?.length ?? 0) - 1;
  const own = timed(step) ? eventsBetween(step, Date.parse(t.startedAt), Date.parse(t.finishedAt)) : last ? step.events : [];
  const raw = lastError(own) ?? t.error ?? "failed without an error event";
  const explained = explainFailure(raw, {
    events: own,
    ...(last ? { size: step.size, reserved: step.reserved ?? null, actual: step.actual ?? null, failureFacts: step.failureFacts } : {}),
  }, last ? ctx : undefined);
  return { reason: explained.kind === "security" ? explained.message : raw, ...explained };
}

/** A step as the API answers it: `failure` on a failed one, and on each
 *  failed attempt in its `tries`. */
export type StepWithFailure<S> = Omit<S, "tries"> & { failure?: StepFailure } & (S extends { tries?: (infer A)[] } ? { tries?: (A & { failure?: StepFailure })[] } : unknown);

/** The run as the API answers it (FOL-657): each failed step carries
 *  `failure`, and so does each failed attempt in its `tries`. Computed on
 *  read, never stored: a record written before this has them too. */
export function withStepFailures<T extends { steps: (FailedStepLike & { status: string; tries?: AttemptLike[] })[]; stopRequested?: boolean; stoppedBy?: string }>(run: T): Omit<T, "steps"> & { steps: StepWithFailure<T["steps"][number]>[] } {
  const ctx = { stopped: personStopped(run) };
  return {
    ...run,
    steps: run.steps.map((step) => {
      const failure = stepFailure(step, ctx);
      const tries = step.tries?.some((t) => t.status === "failed")
        ? step.tries.map((t, i) => {
            const f = attemptFailure(step, i, ctx);
            return f ? { ...t, failure: f } : t;
          })
        : step.tries;
      return (failure || tries !== step.tries ? { ...step, ...(failure ? { failure } : {}), ...(tries ? { tries } : {}) } : step) as StepWithFailure<T["steps"][number]>;
    }),
  };
}

/** Why a step or one of its attempts failed: its raw last error (`reason`,
 *  or the fixed sentence for a security stop) and the explanation. */
export type StepFailure = { reason: string } & FailureExplained;

/** As much of one attempt (store.ts StepAttempt) as this reads. */
export interface AttemptLike {
  status: string;
  error?: string;
  startedAt: string;
  finishedAt: string;
}
