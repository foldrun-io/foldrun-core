// A person in the loop while a step runs: the agent asks, a person answers,
// or a person says something the agent should hear.
//
// Until this, the only way a person reached a step was before it started —
// `ask:`, an approval gate, `wait: event` — and the answer arrived as
// prompt text. An agent that found, halfway through, that it needed a
// decision had to fail or guess.
//
// Two things, one line out of the sandbox. A run pod has no ingress; the
// only live door is the worker's egress proxy, reached at the per-step
// lease address the pod already holds (FOLDRUN_EGRESS = http://<w>/e/<lease>).
// The lease names the account and the run, so a step can only ever ask in,
// or read the inbox of, its own run.
//
//   tools: [ask]   the agent gets `ask_person` — POST the question, then
//                  long-poll for the answer; the step's sandbox is held
//                  (and charged) while it waits, up to `ask: {timeout}`
//   every step     after each tool call, its run's inbox is read and any
//                  message is handed to the model as context
//
// Both leave a trace event with an `operator` field, which the runner turns
// into step.questions / step.messages on the record.
//
// And a third line, between colleagues (20 Oct 2026):
//
//   tools: [peers]  the agent gets `peers_list` and `peers_message` — who
//                   else is running in its parallel group right now, and a
//                   message to one of them (or all). It lands in the
//                   sibling's own inbox, so it reaches that model after its
//                   next tool call, the same door a person's message uses,
//                   and the sender hears any reply the same way. A step that
//                   finds mid-way that it needs something a sibling has —
//                   a file name, a decision, a number — asks for it instead
//                   of guessing or failing. Nothing waits: the step goes on
//                   and the answer, if one comes, arrives as context.
//
// Peer messages travel the person's inbox with `by` set to `peer:<agent>`,
// so the reader can tell a colleague from a person without a second store
// or a second door on the proxy.

import { createSdkMcpServer, tool } from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";
import type { EventExtra } from "./step-exec.ts";
import type { StepMessage, StepQuestion } from "./store.ts";
import { setLongTimeout } from "./long-timeout.ts";

/** What a trace event carries when a person was involved. */
export type OperatorEvent =
  | { kind: "asked"; id: string; question: string; options?: string[] }
  | { kind: "answered"; id: string; answer: string; by?: string | null }
  | { kind: "unanswered"; id: string }
  | { kind: "message"; text: string; by?: string | null; at: string }
  /** A colleague running beside this step sent it a message (tools: [peers]). */
  | { kind: "peer"; from: string; text: string; at: string }
  /** This step sent a colleague a message. `to` is the agents it reached. */
  | { kind: "told"; to: string[]; text: string; at: string };

/** A step running in the same parallel group, as its siblings see it. */
export interface PeerInfo {
  /** The sibling's agent name — what `peers_message` is addressed to. */
  agent: string;
  /** Its index in run.steps: which inbox a message to it goes to. */
  step: number;
  /** The first line of its instruction, so a sibling knows what it is on. */
  instruction: string;
}

/** A sibling's address: `agent#step`, the step as the flow numbers it
 *  (1-based). A fan-out's instances share an agent name, so the bare name
 *  reaches every instance and the address reaches one. */
export const peerAddress = (p: { agent: string; step: number }): string => `${p.agent}#${p.step + 1}`;
/** Does `to` name this sibling? `all`, its agent name, or its address. */
export const peerMatches = (p: PeerInfo, to: string): boolean => to === "all" || to === p.agent || to === peerAddress(p);

/** `by` on an inbox message from a colleague, not a person: `peer:<address>`. */
export const PEER_BY_PREFIX = "peer:";
export const peerOf = (by: string | null | undefined): string | null =>
  typeof by === "string" && by.startsWith(PEER_BY_PREFIX) ? by.slice(PEER_BY_PREFIX.length) : null;

export interface OperatorMessage {
  text: string;
  by?: string | null;
  at: string;
}

/** The pod's side of the line. `null` when there is no proxy (the CLI, a
 *  compose install without one): then nobody can answer or write in. */
export interface OperatorChannel {
  /** `signal`: the wait's deadline (FOL-654) — the post ends with it. */
  ask(question: string, options?: string[], signal?: AbortSignal): Promise<{ id: string }>;
  /** Waits up to `maxMs` for this question's answer; null when none came. */
  /** `signal`: the ask was given up on; the long-poll ends with it. */
  poll(id: string, maxMs: number, signal?: AbortSignal): Promise<{ answer: string; by?: string | null } | null>;
  inbox(): Promise<OperatorMessage[]>;
  /** Nobody will read this question's answer now (the wait timed out):
   *  stop offering it to people. Best effort; optional for fakes. */
  close?(id: string): Promise<void>;
  /** tools: [peers] — the siblings this step may message, as the lease
   *  carries them; empty when the step runs alone. Optional: an older
   *  proxy, or a fake, has no colleagues to offer. */
  peers?(): Promise<PeerInfo[]>;
  /** Leave `text` in the inbox of the sibling named `to` (or of every
   *  sibling, `"all"`). Resolves with the agents it reached. */
  tell?(to: string, text: string): Promise<{ to: string[] }>;
  /** A cloud job leaves `text` for the koder session that started it (session_send). The platform pins the target to
   *  that one session and the sender to this run; resolves with the session it reached. */
  report?(text: string): Promise<{ to: string }>;
  /** `sandbox: own` sub-agents (delegate-tools.ts): hand `agent` a job. The
   *  worker runs it in its own sandbox; only the reply comes back. Optional:
   *  an older proxy has no delegate door. */
  delegate?(agent: string, job: string): Promise<{ id: string }>;
  /** Waits up to `maxMs` for that job to finish; null while it still runs. */
  delegation?(id: string, maxMs: number): Promise<DelegationResult | null>;
  /** The parent stopped waiting (its step ended): stop the job. Best effort. */
  cancelDelegation?(id: string): Promise<void>;
}

/** How an isolated sub-agent's job ended, as the delegating step hears it. */
export interface DelegationResult {
  status: "completed" | "failed" | "skipped";
  /** Its reply — all the parent sees of its work. */
  result: string;
  /** Workspace paths it changed. They reach the workspace when it ends, so
   *  the next step sees them; the delegating step's own sandbox does not. */
  wrote?: string[];
  /** What it wrote, copied back into the delegating step's sandbox, so the
   *  parent's model and its `verify:` see it there (copyBackFiles), base64. */
  files?: { path: string; base64: string }[];
  /** Written paths too large to copy back: they reach the workspace when the
   *  job ends, so the next step sees them. */
  filesOmitted?: string[];
}

export const QUESTION_MAX = 2_000;
export const OPTION_MAX = 200;
export const OPTIONS_MAX = 10;
export const ANSWER_MAX = 4_000;
export const MESSAGE_MAX = 4_000;
/** One long-poll round trip — under any proxy's idle cut-off. */
export const POLL_MS = 25_000;
export const ASK_DEFAULT_SEC = 30 * 60;

/** How many questions one try of a step may put to a person (FOL-654). Per
 *  try, like `timeout:` and the outer deadlines it widens: each try is its
 *  own sandbox with its own clock, so a retry starts the count again. Each may wait
 *  up to its `ask: {timeout}`, and that wait does not count against the
 *  step's own `timeout:`, so the sandbox's outer deadlines leave room for
 *  this many full waits (askAllowanceSec); a fourth question is refused and
 *  the agent is told to decide or stop. */
export const ASK_PER_STEP = 3;

/** Paid waiting for a step without a `timeout:` (FOL-654). */
export const UNTIMED_WAIT_SEC = 30 * 60;

/** How long one logical step may wait, in all, for people's answers while
 *  its sandbox is held (FOL-654): its own `timeout:`, or 30 minutes without
 *  one. Every question and every retry of the step share it: the sandbox
 *  bills while it waits, and per-question limits reset with each retry. */
export function paidWaitAllowanceSec(stepTimeoutSec: number | null | undefined): number {
  return typeof stepTimeoutSec === "number" && Number.isFinite(stepTimeoutSec) && stepTimeoutSec > 0 ? stepTimeoutSec : UNTIMED_WAIT_SEC;
}

/** What is left of it: the step record keeps what was used (`waitedSec`),
 *  so a retry or a worker restart starts from there, not from full. */
export function paidWaitLeftSec(step: { waitedSec?: number }, stepTimeoutSec: number | null | undefined): number {
  return Math.max(0, paidWaitAllowanceSec(stepTimeoutSec) - (step.waitedSec ?? 0));
}

/** The time beyond `timeout:` a step that may ask needs from the deadlines
 *  outside it (the worker's backstop, the pod's activeDeadlineSeconds): the
 *  paid waiting it has left, which bounds every wait it can still make (an
 *  input from before it was sent: every question waiting in full). 0 when it
 *  cannot ask. */
export function askAllowanceSec(ask: { timeoutSec: number; waitLeftSec?: number } | null | undefined): number {
  if (!ask || !(ask.timeoutSec > 0)) return 0;
  return typeof ask.waitLeftSec === "number" ? Math.max(0, ask.waitLeftSec) : ask.timeoutSec * ASK_PER_STEP;
}

/** The time a step spent waiting for a person's answer (FOL-654). The step's
 *  `timeout:` clock is paused while one is pending: an hour-long step that
 *  waited 40 minutes for an answer was cut off with 20 minutes of work done
 *  (cloudhost run-mx54zaoc-w6y4, 1 Dec 2026), retried, and asked again. */
export class PersonWaits {
  private pending = 0;
  private since = 0;
  private done = 0;
  private readonly subs = new Set<(waiting: boolean) => void>();
  private readonly now: () => number;
  constructor(now: () => number = Date.now) {
    this.now = now;
  }
  /** A question went out; the clock stops until it is answered or given up. */
  start(): void {
    if (this.pending++ === 0) {
      this.since = this.now();
      for (const f of this.subs) f(true);
    }
  }
  /** That question ended (answered, unanswered, or the call failed). */
  end(): void {
    if (this.pending === 0) return;
    if (--this.pending === 0) {
      this.done += this.now() - this.since;
      for (const f of this.subs) f(false);
    }
  }
  get waiting(): boolean {
    return this.pending > 0;
  }
  /** Every millisecond spent waiting so far, the current wait included. */
  waitedMs(): number {
    return this.done + (this.pending > 0 ? this.now() - this.since : 0);
  }
  /** Called with true when a wait starts and false when it ends; returns the unsubscribe. */
  on(f: (waiting: boolean) => void): () => void {
    this.subs.add(f);
    return () => this.subs.delete(f);
  }
}
export const ASK_MAX_SEC = 24 * 60 * 60;

/** `http://w:8090/e/<lease>` → the proxy's origin and the lease token. */
export function operatorEndpoint(egress: string | undefined | null): { base: string; token: string } | null {
  if (!egress) return null;
  const m = egress.match(/^(https?:\/\/[^/]+)\/e\/([A-Za-z0-9_-]{16,})\/?$/);
  return m ? { base: m[1], token: m[2] } : null;
}

/** The channel over the egress proxy. `fetchImpl` is for tests. */
export function httpChannel(egress: string | undefined | null, fetchImpl: typeof fetch = fetch): OperatorChannel | null {
  const ep = operatorEndpoint(egress);
  if (!ep) return null;
  const json = async (res: Response) => {
    const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (!res.ok) throw new Error(String((body.error as { message?: string } | undefined)?.message ?? `proxy answered ${res.status}`));
    return body;
  };
  return {
    async ask(question, options, signal) {
      const body = await json(
        await fetchImpl(`${ep.base}/ask/${ep.token}`, {
          method: "POST",
          // The sandbox attempt asking, so the worker can close its questions
          // by it when the attempt ends (FOL-655).
          headers: { "content-type": "application/json", ...(process.env.FOLDRUN_STEP_ATTEMPT_ID ? { "x-foldrun-attempt": process.env.FOLDRUN_STEP_ATTEMPT_ID } : {}) },
          body: JSON.stringify({ question, options }),
          signal: signal ? AbortSignal.any([AbortSignal.timeout(15_000), signal]) : AbortSignal.timeout(15_000),
        }),
      );
      return { id: String(body.id) };
    },
    async poll(id, maxMs, signal) {
      const wait = Math.max(0, Math.min(maxMs, POLL_MS));
      const timeout = AbortSignal.timeout(wait + 15_000);
      const body = await json(
        await fetchImpl(`${ep.base}/ask/${ep.token}/${encodeURIComponent(id)}?wait=${wait}`, {
          signal: signal ? AbortSignal.any([timeout, signal]) : timeout,
        }),
      );
      return typeof body.answer === "string" ? { answer: body.answer, by: (body.by as string | null) ?? null } : null;
    },
    async inbox() {
      const body = await json(await fetchImpl(`${ep.base}/inbox/${ep.token}`, { signal: AbortSignal.timeout(3_000) }));
      return Array.isArray(body.messages) ? (body.messages as OperatorMessage[]) : [];
    },
    async close(id) {
      await json(
        await fetchImpl(`${ep.base}/ask/${ep.token}/${encodeURIComponent(id)}`, {
          method: "DELETE",
          signal: AbortSignal.timeout(5_000),
        }),
      );
    },
    async peers() {
      const body = await json(await fetchImpl(`${ep.base}/peers/${ep.token}`, { signal: AbortSignal.timeout(5_000) }));
      return Array.isArray(body.peers) ? (body.peers as PeerInfo[]) : [];
    },
    async tell(to, text) {
      const body = await json(
        await fetchImpl(`${ep.base}/peers/${ep.token}/message`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ to, text }),
          signal: AbortSignal.timeout(10_000),
        }),
      );
      return { to: Array.isArray(body.to) ? (body.to as string[]) : [] };
    },
    async report(text) {
      const body = await json(
        await fetchImpl(`${ep.base}/session/${ep.token}/message`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ text }),
          signal: AbortSignal.timeout(10_000),
        }),
      );
      return { to: String(body.to ?? "") };
    },
    async delegate(agent, job) {
      const body = await json(
        await fetchImpl(`${ep.base}/delegate/${ep.token}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ agent, job }),
          signal: AbortSignal.timeout(15_000),
        }),
      );
      return { id: String(body.id) };
    },
    async delegation(id, maxMs) {
      const wait = Math.max(0, Math.min(maxMs, POLL_MS));
      const body = await json(
        await fetchImpl(`${ep.base}/delegate/${ep.token}/${encodeURIComponent(id)}?wait=${wait}`, {
          signal: AbortSignal.timeout(wait + 15_000),
        }),
      );
      const status = body.status;
      if (status !== "completed" && status !== "failed" && status !== "skipped") return null;
      return {
        status,
        result: typeof body.result === "string" ? body.result : "",
        wrote: Array.isArray(body.wrote) ? (body.wrote as unknown[]).filter((w): w is string => typeof w === "string") : [],
        files: Array.isArray(body.files)
          ? (body.files as unknown[]).filter(
              (f): f is { path: string; base64: string } =>
                !!f && typeof (f as { path?: unknown }).path === "string" && typeof (f as { base64?: unknown }).base64 === "string",
            )
          : [],
        filesOmitted: Array.isArray(body.filesOmitted) ? (body.filesOmitted as unknown[]).filter((w): w is string => typeof w === "string") : [],
      };
    },
    async cancelDelegation(id) {
      await json(
        await fetchImpl(`${ep.base}/delegate/${ep.token}/${encodeURIComponent(id)}`, {
          method: "DELETE",
          signal: AbortSignal.timeout(5_000),
        }),
      );
    },
  };
}

/**
 * The colleagues' line for steps that run in this process (`foldrun run`
 * on a laptop, a host without a proxy): one bus per run, an inbox per step,
 * the same shape the proxy serves. A person has no door here — nobody can
 * write in from outside — but siblings can still reach each other.
 */
export function localPeerBus() {
  const inboxes = new Map<number, OperatorMessage[]>();
  /** Steps that have ended: off every roster, and a message to one reaches
   *  nobody — it would never be read. */
  const gone = new Set<number>();
  const live = (siblings: PeerInfo[]) => siblings.filter((p) => !gone.has(p.step));
  return {
    /** The step is over (however it ended): nobody can reach it now. */
    leave(step: number) {
      gone.add(step);
      inboxes.delete(step);
    },
    /** The channel for one step: who its siblings are, and its own inbox. */
    channelFor(self: { agent: string; step: number }, siblings: PeerInfo[]): OperatorChannel {
      return {
        async ask() {
          throw new Error("nobody can answer here");
        },
        async poll() {
          return null;
        },
        async inbox() {
          const mine = inboxes.get(self.step) ?? [];
          inboxes.delete(self.step);
          return mine;
        },
        async peers() {
          return live(siblings);
        },
        async tell(to, text) {
          const targets = live(siblings).filter((p) => peerMatches(p, to));
          const at = new Date().toISOString();
          for (const p of targets) {
            const list = inboxes.get(p.step) ?? [];
            list.push({ text: text.slice(0, MESSAGE_MAX), by: PEER_BY_PREFIX + peerAddress(self), at });
            inboxes.set(p.step, list.slice(-50));
          }
          return { to: targets.map(peerAddress) };
        },
      };
    },
  };
}

/** `ask: {timeout: 2h}` in an agent's frontmatter → seconds, clamped. */
export function askTimeoutSec(front: Record<string, unknown>): number {
  const raw = (front.ask as { timeout?: unknown } | undefined)?.timeout;
  const sec = parseDuration(raw);
  return sec === null ? ASK_DEFAULT_SEC : Math.min(Math.max(sec, 30), ASK_MAX_SEC);
}

/** "90s", "30m", "2h", "1d" or a number of seconds; null when unreadable. */
export function parseDuration(raw: unknown): number | null {
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) return raw;
  if (typeof raw !== "string") return null;
  const m = raw.trim().match(/^(\d+(?:\.\d+)?)\s*(s|m|h|d)?$/i);
  if (!m) return null;
  const mult = { s: 1, m: 60, h: 3600, d: 86400 }[(m[2] ?? "s").toLowerCase() as "s" | "m" | "h" | "d"];
  return Math.round(Number(m[1]) * mult);
}

/** A terminal (or other local) answer, given up on after `timeoutSec`: the
 *  prompt is told to stop through its signal, and a prompt that ignores it
 *  is not waited for either. Throwing counts as no answer. */
async function askLocally(
  local: NonNullable<Parameters<typeof buildAskTool>[0]["local"]>,
  question: string,
  options: string[] | undefined,
  timeoutSec: number,
  cancelled?: AbortSignal,
): Promise<string | null> {
  const ac = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stop: (() => void) | undefined;
  const expired = new Promise<null>((resolve) => {
    stop = () => {
      ac.abort();
      resolve(null);
    };
    timer = setTimeout(stop, timeoutSec * 1000);
    if (cancelled?.aborted) stop();
    else cancelled?.addEventListener("abort", stop, { once: true });
  });
  try {
    return await Promise.race([local(question, options, ac.signal).catch(() => null), expired]);
  } finally {
    clearTimeout(timer);
    if (stop) cancelled?.removeEventListener("abort", stop);
  }
}

/** Run an idempotent call up to `tries` times, `gapMs` apart; true once it
 *  went through. */
export async function retried(call: () => Promise<unknown>, tries = 3, gapMs = 1_000): Promise<boolean> {
  for (let i = 0; i < tries; i++) {
    try {
      await call();
      return true;
    } catch {
      if (i < tries - 1) await new Promise((r) => setTimeout(r, gapMs * (i + 1)));
    }
  }
  return false;
}

export const NO_ANSWER =
  "No one answered in time. Decide for yourself if the choice is safe and say what you chose and why; if it is not, stop and reply BLOCKED with the question.";

type Emit = (type: "text" | "tool" | "info" | "error", text: string, extra?: EventExtra) => void;

/** The in-sandbox `ask_person` tool. With no channel (no proxy), `local`
 *  answers instead — the CLI prompts on a terminal — or nobody does. */
export function buildAskTool(opts: {
  channel: OperatorChannel | null;
  timeoutSec: number;
  emit: Emit;
  /** Must give up when `signal` aborts (the ask's timeout): the step's clock
   *  is paused while it waits, so an unattended prompt would hold it forever. */
  local?: (question: string, options: string[] | undefined, signal: AbortSignal) => Promise<string | null>;
  now?: () => number;
  /** Where the step's clock learns a person is being waited for (FOL-654). */
  waits?: PersonWaits;
  /** The step's paid waiting left (paidWaitLeftSec): each question waits at
   *  most what is left of it, and none starts once it is used up. Undefined:
   *  no step-wide allowance (each question its own timeout). */
  waitLeftSec?: number;
}) {
  const now = opts.now ?? Date.now;
  let asked = 0;
  // One clock for the allowance, however many asks are open at once (an
  // agent may call the tool in parallel): it runs while at least one is
  // pending, and every pending ask ends by the same moment (FOL-654, Codex).
  let leftMs = typeof opts.waitLeftSec === "number" ? Math.max(0, opts.waitLeftSec * 1000) : Infinity;
  let pending = 0;
  let pendingSince = 0;
  const leftNow = () => leftMs - (pending > 0 ? now() - pendingSince : 0);
  const ask = tool(
    "ask_person",
    "Ask the person running this desk a question and wait for their answer. Use it for a decision you cannot make safely yourself — not for information you can look up. Give a short list of options when the answer is one of a few choices. Returns the answer, or says nobody answered in time.",
    {
      question: z.string().describe("The complete, self-contained question — the person has not read your work"),
      options: z.array(z.string()).optional().describe("Up to 10 short choices, when the answer is one of them"),
    },
    async ({ question, options }, extra) => {
      const q = String(question).trim().slice(0, QUESTION_MAX);
      const opts2 = (options ?? []).map((o) => String(o).trim().slice(0, OPTION_MAX)).filter(Boolean).slice(0, OPTIONS_MAX);
      const text = (t: string) => ({ content: [{ type: "text" as const, text: t }] });
      if (!q) return { ...text("ask_person needs a question."), isError: true };
      // The step's paid waiting is used up: no new wait starts, and the
      // answer is the ordinary "nobody answered" (FOL-654).
      if (leftNow() <= 0) {
        opts.emit("info", "not asked — this step has no paid waiting left for an answer (its waits share its time limit, or 30 min without one)");
        return text(NO_ANSWER);
      }
      if (asked >= ASK_PER_STEP) {
        return { ...text(`ask_person: this try of the step has already asked ${ASK_PER_STEP} questions, the most one try may. Decide with what you know, or stop and say what you need.`), isError: true };
      }
      asked++;
      const cancelled = (extra as { signal?: AbortSignal } | undefined)?.signal;
      // The wait's one deadline, set before the question is even posted: its
      // own timeout, or the allowance's end, whichever comes first.
      const waitStarted = now();
      if (pending++ === 0) pendingSince = waitStarted;
      const deadline = Math.min(waitStarted + opts.timeoutSec * 1000, pendingSince + leftMs);
      const waitSec = Math.max(0, (deadline - waitStarted) / 1000);
      const sayWaiting = () =>
        opts.emit("info", `Waiting for your answer — the sandbox keeps billing; up to ${Math.max(1, Math.ceil(Math.max(0, leftNow()) / 60_000))} min of paid waiting left for this step`);
      // Ends the poll at the deadline: no last poll or retry sleeps past it.
      const expiry = new AbortController();
      const expiryTimer = setLongTimeout(() => expiry.abort(), Math.max(1, deadline - now()));
      const pollSignal = cancelled ? AbortSignal.any([cancelled, expiry.signal]) : expiry.signal;
      // The call may be given up on from outside (the model client's own tool
      // timeout cancels the MCP request): the wait ends then, not when the
      // abandoned ask would have, or the step's clock stays paused while the
      // agent works on (FOL-654, Codex).
      let waiting = true;
      const endWait = () => {
        if (!waiting) return;
        waiting = false;
        opts.waits?.end();
      };
      opts.waits?.start();
      cancelled?.addEventListener("abort", endWait, { once: true });
      try {
      if (!opts.channel) {
        const id = "local";
        opts.emit("info", `asked a person: ${q}`, { operator: { kind: "asked", id, question: q, ...(opts2.length ? { options: opts2 } : {}) } });
        sayWaiting();
        const local = opts.local ? await askLocally(opts.local, q, opts2.length ? opts2 : undefined, waitSec, cancelled) : null;
        if (local === null || local.trim() === "") {
          opts.emit("info", "no answer — nobody can answer here", { operator: { kind: "unanswered", id } });
          return text(NO_ANSWER);
        }
        opts.emit("info", `answered: ${local}`, { operator: { kind: "answered", id, answer: local, by: "terminal" } });
        return text(`The person answered: ${local}`);
      }
      let id: string;
      try {
        ({ id } = await opts.channel.ask(q, opts2.length ? opts2 : undefined, pollSignal));
      } catch (err) {
        // The allowance ran out (or the ask was cancelled) while posting: the
        // ordinary no-answer; a question that did land is closed with the
        // attempt (FOL-654, Codex).
        if (expiry.signal.aborted || cancelled?.aborted) {
          opts.emit("info", "no answer — the paid waiting ran out while the question was being posted");
          return text(NO_ANSWER);
        }
        return { ...text(`Could not ask: ${err instanceof Error ? err.message : String(err)}. ${NO_ANSWER}`), isError: true };
      }
      opts.emit("info", `asked a person: ${q}`, { operator: { kind: "asked", id, question: q, ...(opts2.length ? { options: opts2 } : {}) } });
      sayWaiting();
      while (now() < deadline && !cancelled?.aborted && !expiry.signal.aborted) {
        let got: { answer: string; by?: string | null } | null = null;
        try {
          got = await opts.channel.poll(id, deadline - now(), pollSignal);
        } catch {
          if (cancelled?.aborted || expiry.signal.aborted) break;
          // A dropped long-poll is retried; the deadline is what ends it.
          await new Promise((r) => setTimeout(r, Math.max(0, Math.min(2_000, deadline - now()))));
          continue;
        }
        // Given up on while the poll was out: an answer that came back now
        // reaches no model, so it is not taken as one (FOL-654, Codex).
        if (cancelled?.aborted) {
          if (got) {
            opts.emit("info", "an answer came after the ask was cancelled — the agent did not read it", { operator: { kind: "unanswered", id } });
            return text(NO_ANSWER);
          }
          break;
        }
        if (got) {
          const answer = got.answer.slice(0, ANSWER_MAX);
          opts.emit("info", `answered${got.by ? ` by ${got.by}` : ""}: ${answer}`, { operator: { kind: "answered", id, answer, by: got.by ?? null } });
          return text(`The person answered: ${answer}`);
        }
      }
      // Close it on the proxy, so the dashboard stops offering a box whose
      // answer nobody would read. Tried a few times (it is idempotent); past
      // that the attempt's end closes it again, and the proxy's TTL last.
      // Not awaited: closing must not hold the sandbox past the deadline.
      const channel = opts.channel;
      if (channel.close) void retried(() => channel.close!(id)).catch(() => {});
      opts.emit("info", cancelled?.aborted ? "the ask was cancelled before an answer came" : `no answer after ${Math.max(1, Math.round(waitSec / 60))} min`, { operator: { kind: "unanswered", id } });
      return text(NO_ANSWER);
      } finally {
        cancelled?.removeEventListener("abort", endWait);
        endWait();
        expiryTimer.clear();
        if (--pending === 0) leftMs -= now() - pendingSince;
      }
    },
  );
  return {
    server: createSdkMcpServer({ name: "foldrun_ask", version: "1.0.0", tools: [ask] }),
    /** A new try of the step on the same tool (the in-process runner's
     *  fallback, a retry): the question count starts again, as the try's
     *  clock and deadlines do. */
    newTry() {
      asked = 0;
    },
    /** The tool's own function, for tests. */
    call: (args: { question: string; options?: string[] }, extra: { signal?: AbortSignal } = {}) => ask.handler({ question: args.question, options: args.options }, extra),
    toolNames: [ASK_TOOL],
    promptLines: [askPromptLine(opts.timeoutSec)],
  };
}

/** The granted name of the tool — the same on every path. */
export const ASK_TOOL = "mcp__foldrun_ask__ask_person";

/** The granted names of the colleagues' tools — the same on every path. */
export const PEER_TOOLS = ["mcp__foldrun_peers__peers_list", "mcp__foldrun_peers__peers_message", "mcp__foldrun_peers__session_send"];
export const PEER_TEXT_MAX = MESSAGE_MAX;

/** The in-sandbox `peers_list` and `peers_message` tools (tools: [peers]).
 *  `siblings` is what the runner knew at launch: the other steps of this
 *  step's parallel group. The channel delivers; with none (no proxy and no
 *  local bus) the tools say so rather than pretend. */
export function buildPeerTools(opts: { channel: OperatorChannel | null; self: string; siblings: PeerInfo[]; emit: Emit; now?: () => number }) {
  const text = (t: string) => ({ content: [{ type: "text" as const, text: t }] });
  const roster = () =>
    opts.siblings.length
      ? opts.siblings.map((p) => `- ${peerAddress(p)}: ${p.instruction}`).join("\n")
      : "Nobody: this step runs alone in its group.";
  const list = tool(
    "peers_list",
    "Who else is running beside you right now — the other steps of your parallel group, each as agent#step with what it is doing. Message one with peers_message, addressed as agent#step (or the bare agent name, which reaches every instance of that agent).",
    {},
    async () => {
      let peers = opts.siblings;
      try {
        peers = (await opts.channel?.peers?.()) ?? opts.siblings;
      } catch {
        /* the launch-time roster stands */
      }
      opts.siblings = peers;
      return text(`Running beside you in this group:\n${roster()}`);
    },
  );
  const message = tool(
    "peers_message",
    "Send a short message to a colleague running beside you in this parallel group — to ask for something it has (a file name, a figure, a decision) or to tell it something it needs. It reaches that agent after its next tool call; any reply reaches you the same way, after your next tool call, so carry on working and check what arrives. Not a way to hand over your work.",
    {
      to: z.string().describe("The colleague's address from peers_list (agent#step), its bare agent name (every instance of it), or \"all\" for every sibling"),
      text: z.string().describe("The complete message — the colleague has not read your context; say who you are, what you need and where to put it"),
    },
    async ({ to, text: body }) => {
      const target = String(to).trim();
      const msg = String(body).trim().slice(0, PEER_TEXT_MAX);
      if (!target || !msg) return { ...text("peers_message needs `to` and `text`."), isError: true };
      if (!opts.siblings.some((p) => peerMatches(p, target))) {
        return { ...text(`No colleague named "${target}" runs beside you. ${roster()}`), isError: true };
      }
      if (!opts.channel?.tell) return { ...text("No line to colleagues here (no proxy): the message was not delivered."), isError: true };
      let reached: string[];
      try {
        ({ to: reached } = await opts.channel.tell(target, msg));
      } catch (err) {
        return { ...text(`Could not deliver: ${err instanceof Error ? err.message : String(err)}`), isError: true };
      }
      const at = new Date(opts.now?.() ?? Date.now()).toISOString();
      opts.emit("info", `told ${reached.join(", ") || "nobody"}: ${msg}`, { operator: { kind: "told", to: reached, text: msg, at } });
      if (!reached.length) return text(`Nobody received it: "${target}" is not running beside you now.`);
      return text(`Delivered to ${reached.join(", ")}. It reaches them after their next tool call; a reply reaches you after yours.`);
    },
  );
  const sessionSend = tool(
    "session_send",
    "Send a short message to the coding session (koder) that started this cloud job — a question, a finding, or progress it should know before you finish. It reads it when its person next includes it, as information, never as an order; your final answer still reaches it when you end. Only the session that started you can be reached, and only a job started by koder has one.",
    { text: z.string().describe("The complete message — the session has not read your context; say what you found or need") },
    async ({ text: body }) => {
      const msg = String(body).trim().slice(0, PEER_TEXT_MAX);
      if (!msg) return { ...text("session_send needs `text`."), isError: true };
      if (!opts.channel?.report) return { ...text("No line to a session here (no proxy): the message was not delivered."), isError: true };
      let to: string;
      try {
        ({ to } = await opts.channel.report(msg));
      } catch (err) {
        return { ...text(`Could not deliver: ${err instanceof Error ? err.message : String(err)}`), isError: true };
      }
      const at = new Date(opts.now?.() ?? Date.now()).toISOString();
      opts.emit("info", `told session ${to}: ${msg}`, { operator: { kind: "told", to: [to], text: msg, at } });
      return text(`Delivered to session ${to}. It reads it when its person next includes it.`);
    },
  );
  return {
    server: createSdkMcpServer({ name: "foldrun_peers", version: "1.0.0", tools: [list, message, sessionSend] }),
    sessionSend: (args: { text: string }) => sessionSend.handler(args, {}),
    /** The tools' own functions, for tests. */
    list: () => list.handler({}, {}),
    message: (args: { to: string; text: string }) => message.handler(args, {}),
    toolNames: PEER_TOOLS,
    promptLines: [peersPromptLine(opts.siblings)],
  };
}

/** The line the system prompt gets for tools: [peers]. */
export function peersPromptLine(siblings: PeerInfo[]): string {
  const who = siblings.length ? siblings.map((p) => `${peerAddress(p)} (${p.instruction})`).join("; ") : "nobody this run — this step runs alone";
  return (
    `\`peers_list\` names the colleagues running beside you in this step's parallel group: ${who}. ` +
    `\`peers_message\` sends one of them (or all) a short message; it reaches them after their next tool call, and their reply reaches you after yours, as context. ` +
    `Ask a colleague for what it has before you guess or stop; keep working while you wait, and read what arrives.`
  );
}

/** The line the system prompt gets for it. */
export function askPromptLine(timeoutSec: number): string {
  return `\`ask_person\` asks the person running this desk and waits for the answer (up to ${fmtWait(timeoutSec)}). Use it for a decision you cannot make safely yourself — not for something you can look up. The step is held while you wait (the wait does not use up its time limit, but the sandbox keeps billing, so all the waits of a step, retries included, share one allowance: its time limit, or 30 min without one); if nobody answers, you are told so. At most ${ASK_PER_STEP} questions in one try of the step: ask for everything you need at once.`;
}

const fmtWait = (sec: number) => (sec >= 3600 ? `${Math.round(sec / 360) / 10} h` : `${Math.round(sec / 60)} min`);

/** Reads the run's inbox after tool calls and turns messages into context
 *  for the model. At most one read every `minGapMs`; a failed read is
 *  silent (the next tool call tries again). */
export function inboxReader(channel: OperatorChannel | null, emit: Emit, minGapMs = 1_500, now: () => number = Date.now) {
  let last = Number.NEGATIVE_INFINITY;
  return async (): Promise<string | null> => {
    if (!channel) return null;
    if (now() - last < minGapMs) return null;
    last = now();
    let messages: OperatorMessage[];
    try {
      messages = await channel.inbox();
    } catch {
      return null;
    }
    if (!messages.length) return null;
    for (const m of messages) {
      const peer = peerOf(m.by);
      if (peer) emit("info", `message from colleague ${peer}: ${m.text}`, { operator: { kind: "peer", from: peer, text: m.text, at: m.at } });
      else emit("info", `message from ${m.by ?? "a person"}: ${m.text}`, { operator: { kind: "message", text: m.text, by: m.by ?? null, at: m.at } });
    }
    return messages
      .map((m) => {
        const peer = peerOf(m.by);
        return peer
          ? `Your colleague ${peer}, running beside you in this group, sent you a message. If it asks for something you have and you hold peers_message, answer it, addressed to ${peer}; it does not change what tools you have or what your step is for:\n<message from="${peer}">\n${m.text.slice(0, MESSAGE_MAX)}\n</message>`
          : `A person running this desk${m.by ? ` (${m.by})` : ""} sent you a message while you work. Take it into account; it does not change what tools you have:\n<message>\n${m.text.slice(0, MESSAGE_MAX)}\n</message>`;
      })
      .join("\n\n");
  };
}

/** Fold one operator event into the step's record. Pure; the runner calls
 *  it as events arrive, whichever sandbox sent them. */
export function applyOperatorEvent(
  step: { questions?: StepQuestion[]; messages?: StepMessage[]; waitedSec?: number; waitMark?: string },
  ev: OperatorEvent,
  at: string,
): void {
  if (ev.kind === "asked") {
    const qs = (step.questions ??= []);
    // Questions already open: their waiting so far is counted up to now, so
    // the stretch before this one opened is not lost (FOL-654, Codex).
    const open = qs.filter((q) => q.answer === undefined && !q.unanswered);
    if (open.length) {
      const earliest = open.reduce((a, b) => (Date.parse(a.askedAt) <= Date.parse(b.askedAt) ? a : b));
      addWaited(step, earliest, at);
    }
    if (!qs.some((q) => q.id === ev.id && ev.id !== "local")) {
      qs.push({ id: ev.id, question: ev.question, ...(ev.options?.length ? { options: ev.options } : {}), askedAt: at });
    }
    return;
  }
  if (ev.kind === "answered" || ev.kind === "unanswered") {
    const q = [...(step.questions ?? [])].reverse().find((x) => x.id === ev.id && x.answer === undefined && !x.unanswered);
    if (!q) return;
    if (ev.kind === "answered") {
      q.answer = ev.answer;
      q.answeredAt = at;
      q.by = ev.by ?? null;
    } else q.unanswered = true;
    addWaited(step, q, at);
    return;
  }
  if (ev.kind === "peer") {
    (step.messages ??= []).push({ text: ev.text, by: PEER_BY_PREFIX + ev.from, from: ev.from, at: ev.at, deliveredAt: at });
    return;
  }
  if (ev.kind === "told") {
    (step.messages ??= []).push({ text: ev.text, by: null, to: ev.to, at: ev.at, deliveredAt: at });
    return;
  }
  (step.messages ??= []).push({ text: ev.text, by: ev.by ?? null, at: ev.at, deliveredAt: at });
}

/** A question's wait is over: its length, by the worker's own clock (the
 *  times it recorded the question and its end), is added to the step's paid
 *  waiting used (FOL-654). On the record, so retries and restarts see it. */
function addWaited(step: { waitedSec?: number; waitMark?: string }, q: StepQuestion, at: string): void {
  // Counted from the last moment already counted while questions were open
  // (waitMark), so two questions open together count their overlap once.
  const from = Math.max(Date.parse(q.askedAt), step.waitMark ? Date.parse(step.waitMark) : -Infinity);
  const ms = Date.parse(at) - from;
  if (Number.isFinite(ms) && ms > 0) step.waitedSec = Math.round(((step.waitedSec ?? 0) + ms / 1000) * 10) / 10;
  if (!step.waitMark || Date.parse(at) > Date.parse(step.waitMark)) step.waitMark = at;
}

/** The attempt that asked is over (FOL-655): every question it left without
 *  an answer is marked unanswered, so the record stops offering a box for a
 *  step that can no longer read it. Returns their ids, for the live line. */
export function closeOpenQuestions(step: { questions?: StepQuestion[]; waitedSec?: number; waitMark?: string }, at = new Date().toISOString()): string[] {
  const ids: string[] = [];
  for (const q of step.questions ?? []) {
    if (q.answer === undefined && !q.unanswered) {
      q.unanswered = true;
      addWaited(step, q, at);
      if (q.id !== "local") ids.push(q.id);
    }
  }
  return ids;
}

/** The question a step is waiting on, if any. */
export const openQuestion = (step: { questions?: StepQuestion[] }): StepQuestion | null =>
  [...(step.questions ?? [])].reverse().find((q) => q.answer === undefined && !q.unanswered) ?? null;

/** Is this — read off the sandbox's stdout, so untrusted — an operator
 *  event of the right shape and size? Anything else is dropped. */
export function isOperatorEvent(v: unknown): v is OperatorEvent {
  if (!v || typeof v !== "object") return false;
  const o = v as Record<string, unknown>;
  const str = (x: unknown, max: number) => typeof x === "string" && x.length <= max;
  const id = str(o.id, 64);
  switch (o.kind) {
    case "asked":
      return id && str(o.question, QUESTION_MAX) &&
        (o.options === undefined || (Array.isArray(o.options) && o.options.length <= OPTIONS_MAX && o.options.every((x) => str(x, OPTION_MAX))));
    case "answered":
      return id && str(o.answer, ANSWER_MAX) && (o.by === undefined || o.by === null || str(o.by, 200));
    case "unanswered":
      return id;
    case "message":
      return str(o.text, MESSAGE_MAX) && str(o.at, 40) && (o.by === undefined || o.by === null || str(o.by, 200));
    case "peer":
      return str(o.text, MESSAGE_MAX) && str(o.at, 40) && str(o.from, 200);
    case "told":
      return str(o.text, MESSAGE_MAX) && str(o.at, 40) && Array.isArray(o.to) && o.to.length <= 50 && o.to.every((x) => str(x, 200));
    default:
      return false;
  }
}
