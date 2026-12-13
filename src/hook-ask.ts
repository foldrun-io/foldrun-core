// A tool.before hook's `ask` (FOL-167): one call waits for a person to approve it.
//
// The hook decides THAT a person must look; foldrun decides everything else —
// what the person is shown (the call as it would run, after every rewrite and
// every check), who may answer (the approve route, by the gate's id, under the
// flow's approvers: and the second-person rule), how long it may wait (the
// try's paid waiting, shared with ask_person) and what happens on no answer
// (the call does not run). A hook asks; it never approves.
//
// The wait is live, like ask_person's: the step stays running, its sandbox is
// held and charged, and the approval is a question of kind "approval" on the
// operator channel, decided only through POST …/approve with `gate: <id>`.
// The call's input is frozen in this process: only the continuation that
// asked can run it, once, and a lost sandbox ends it unanswered.

import crypto from "node:crypto";
import { askLocally, retried, QUESTION_MAX, type ApprovalAsk, type OperatorChannel, type PaidWait, type PersonWaits } from "./operator.ts";
import type { EventExtra } from "./step-exec.ts";
import { maskPatterns } from "./capture.ts";

export interface ApprovalRequest {
  /** The tool as granted. */
  tool: string;
  /** The input the call would run with: after every hook's rewrite and every check. */
  input: Record<string, unknown>;
  /** Each hook that asked, and why. */
  asks: { hook: string; reason: string }[];
  /** A delegate's call: the sub-agent that made it. */
  subagent?: string;
}

export type ApprovalOutcome =
  | { decision: "approve"; by: string | null }
  | { decision: "reject"; by: string | null; reason?: string | null }
  /** Nobody decided: no way to ask here, no paid waiting left, timed out, cancelled, closed. */
  | { decision: "none"; why: string };

/** Asks a person about one call. Never throws: a failure is "none", and none does not run the call. */
export type Approver = (req: ApprovalRequest, signal?: AbortSignal) => Promise<ApprovalOutcome>;

type Emit = (type: "text" | "tool" | "info" | "error", text: string, extra?: EventExtra) => void;

/** The longest a call's own text runs in the question, so the hooks' reasons always fit. */
const CALL_TEXT_MAX = 1_200;

const cut = (s: string, max: number) => (s.length > max ? `${s.slice(0, max - 1)}…` : s);

/**
 * What the person is shown of the call: written by foldrun from the input
 * that would run, never by the hook or the model. The tool's own words for
 * the common tools; anything else as its JSON, cut to fit.
 */
export function describeCall(tool: string, input: Record<string, unknown>): string {
  const str = (k: string) => (typeof input[k] === "string" ? (input[k] as string) : "");
  let text: string;
  if (tool === "Bash" && str("command")) {
    // How it runs matters as much as what: a background job keeps going after the call returns.
    const how = input.run_in_background === true ? " (in the background, until stopped or the agent finishes)" : typeof input.timeout === "number" ? ` (at most ${Math.round(input.timeout / 1000)} s)` : "";
    text = `run: ${str("command")}${how}`;
  }
  else if (tool === "Bash") {
    // A call on a background job (FOL-293): which job, and what it does to it.
    const { job, ...rest } = input;
    let more = "";
    try { more = JSON.stringify(rest); } catch { more = "(an input that cannot be shown)"; }
    text = `background job ${typeof job === "string" || typeof job === "number" ? String(job) : "?"}: ${more}`;
  }
  else if (tool === "Write") text = `write ${str("file_path")} (${Buffer.byteLength(str("content"))} bytes)`;
  else if (tool === "Edit" && Array.isArray(input.edits)) {
    // One change across files (FOL-294): every entry, so the decision covers what it says.
    const edits = input.edits as Record<string, unknown>[];
    const one = (e: Record<string, unknown>) => {
      const s = (k: string) => (typeof e?.[k] === "string" ? (e[k] as string) : "");
      return `  ${s("file_path")}: replace${e?.replace_all === true ? " every" : ""} ${JSON.stringify(cut(s("old_string"), 120))} with ${JSON.stringify(cut(s("new_string"), 120))}`;
    };
    const lines: string[] = [];
    let used = 0;
    for (const e of edits) {
      const l = one(e);
      if (used + l.length > CALL_TEXT_MAX - 80) break;
      lines.push(l);
      used += l.length + 1;
    }
    const left = edits.length - lines.length;
    text = `edit ${edits.length} change${edits.length === 1 ? "" : "s"}:\n${lines.join("\n")}${left ? `\n  …and ${left} more not shown` : ""}`;
  } else if (tool === "Edit") text = `edit ${str("file_path")}: replace${input.replace_all === true ? " every" : ""} ${JSON.stringify(cut(str("old_string"), 200))} with ${JSON.stringify(cut(str("new_string"), 200))}`;
  else if (tool === "Read") text = `read ${str("file_path")}`;
  else {
    let json = "";
    try { json = JSON.stringify(input); } catch { json = "(an input that cannot be shown)"; }
    text = `${tool} ${json}`;
  }
  return cut(text, CALL_TEXT_MAX);
}

/** The question as the person reads it. */
export function approvalQuestion(req: ApprovalRequest): string {
  const head = `Approve this ${req.tool} call${req.subagent ? ` (by the sub-agent ${req.subagent})` : ""}?`;
  const call = describeCall(req.tool, req.input);
  // Every hook that asked keeps its line: the room left is shared out, so a
  // long first reason can never push a later hook off the question (Codex).
  const room = Math.max(0, QUESTION_MAX - head.length - call.length - 20);
  const each = req.asks.length ? Math.max(40, Math.floor(room / req.asks.length) - 2) : 0;
  const who = req.asks.map((a) => cut(`${a.hook}: ${a.reason}`, each)).join("\n");
  return cut(`${head}\n${call}\n\nAsked by hook ${who}`, QUESTION_MAX);
}

/** Terminal control shown, not obeyed: a call's text cannot rewrite the prompt it is approved at. */
const visible = (s: string) => s.replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/g, (ch) => (ch === "\t" ? "\\t" : `\\x${ch.charCodeAt(0).toString(16).padStart(2, "0")}`));

/**
 * The approver one try of a step uses. `channel` with `askApproval`: the
 * platform (the approve route decides). Without it, `local` asks at the
 * terminal (`foldrun run` on a laptop), unless `localRefusal` says why a
 * terminal answer would not count (a flow that names its approvers: a person
 * at a terminal carries no identity to check against the list). Neither:
 * nobody can approve here, and the call does not run.
 */
export function buildApprover(opts: {
  channel: OperatorChannel | null;
  /** The longest one approval may wait: the agent's `ask: {timeout}`, or 30 min. */
  timeoutSec: number;
  /** The try's one paid allowance, shared with ask_person. */
  allowance: PaidWait;
  emit: Emit;
  /** Where the step's work clock learns a person is being waited for. */
  waits?: PersonWaits;
  local?: (question: string, options: string[] | undefined, signal: AbortSignal) => Promise<string | null>;
  localRefusal?: string;
  /** Masks secrets and credentials in what a person is shown (the call's
   *  input itself is never changed). Default: core's credential patterns. */
  redact?: (text: string) => string;
  now?: () => number;
}): Approver {
  const now = opts.now ?? Date.now;
  return async (req, signal) => {
    const tool = req.tool;
    // The trace takes at most 20 names (isApprovalAsk); the question lists every reason.
    const approval: ApprovalAsk = { tool, hooks: req.asks.map((a) => a.hook).slice(0, 20) };
    const question = (opts.redact ?? maskPatterns)(approvalQuestion(req));
    const none = (why: string): ApprovalOutcome => ({ decision: "none", why });
    if (signal?.aborted) return none("the call was cancelled before anyone was asked");
    const remote = opts.channel?.askApproval && opts.channel.pollApproval ? opts.channel : null;
    if (!remote) {
      if (!opts.local) return none("nobody can approve here — the run has no way to reach a person");
      if (opts.localRefusal) return none(opts.localRefusal);
    }
    if (opts.allowance.leftNow() <= 0) return none("this agent has no paid waiting left for a person (its waits share its time limit, or 30 min without one)");
    const { deadline } = opts.allowance.begin(opts.timeoutSec);
    opts.waits?.start();
    // Ends every wait at the deadline, and with the call's own cancellation.
    const expiry = new AbortController();
    const timer = setTimeout(() => expiry.abort(), Math.max(1, deadline - now()));
    const stop = signal ? AbortSignal.any([signal, expiry.signal]) : expiry.signal;
    try {
      if (!remote) {
        const id = `local-${crypto.randomBytes(6).toString("hex")}`;
        opts.emit("info", `asked a person to approve ${tool}`, { operator: { kind: "asked", id, question, approval } });
        const said = await askLocally(opts.local!, visible(question), ["approve", "reject"], Math.max(0, (deadline - now()) / 1000), stop);
        if (stop.aborted || now() >= deadline || said === null || !said.trim()) {
          opts.emit("info", "no decision — the call does not run", { operator: { kind: "unanswered", id } });
          return none(signal?.aborted ? "the call was cancelled while it waited" : "nobody approved it in time");
        }
        // Only the word itself approves: anything else typed is a no.
        const yes = said.trim().toLowerCase() === "approve";
        opts.emit("info", yes ? "approved at the terminal" : "rejected at the terminal", { operator: { kind: "answered", id, answer: yes ? "approved" : "rejected", by: "terminal", decision: yes ? "approve" : "reject" } });
        return yes ? { decision: "approve", by: "terminal" } : { decision: "reject", by: "terminal", reason: null };
      }
      let id: string;
      try {
        const posted = await remote.askApproval!(question, approval, stop, Math.max(1, (deadline - now()) / 1000));
        id = posted.id;
        if (!posted.approval) {
          // An older platform took it as a plain question, which any typed
          // answer would settle: close it, and do not run the call.
          if (remote.close) void retried(() => remote.close!(id)).catch(() => {});
          return none("this platform cannot take an approval yet — the call does not run");
        }
      } catch (err) {
        if (stop.aborted) return none(signal?.aborted ? "the call was cancelled while it waited" : "the paid waiting ran out while the approval was being posted");
        return none(`the approval could not be posted (${err instanceof Error ? err.message : String(err)})`);
      }
      opts.emit("info", `asked a person to approve ${tool} — the sandbox keeps billing while it waits (gate ${id})`, { operator: { kind: "asked", id, question, approval } });
      while (now() < deadline && !stop.aborted) {
        let got: Awaited<ReturnType<NonNullable<OperatorChannel["pollApproval"]>>> = null;
        try {
          got = await remote.pollApproval!(id, deadline - now(), stop);
        } catch {
          if (stop.aborted) break;
          await new Promise((r) => setTimeout(r, Math.max(0, Math.min(2_000, deadline - now()))));
          continue;
        }
        // Given up on, or past the paid deadline, while the poll was out: a
        // decision that comes back now reaches no call — never taken as one.
        if (stop.aborted || now() >= deadline) break;
        if (!got) continue;
        if ("closed" in got) {
          opts.emit("info", "the approval was closed with no decision — the call does not run", { operator: { kind: "unanswered", id } });
          return none("the approval was closed before anyone decided");
        }
        const by = got.by ?? null;
        const yes = got.decision === "approve";
        opts.emit("info", `${yes ? "approved" : "rejected"}${by ? ` by ${by}` : ""}${!yes && got.reason ? `: ${got.reason}` : ""}`, {
          operator: { kind: "answered", id, answer: yes ? "approved" : got.reason ? `rejected: ${got.reason}` : "rejected", by, decision: got.decision },
        });
        return yes ? { decision: "approve", by } : { decision: "reject", by, reason: got.reason ?? null };
      }
      if (remote.close) void retried(() => remote.close!(id)).catch(() => {});
      opts.emit("info", signal?.aborted ? "the call was cancelled before a decision came" : "nobody decided in time — the call does not run", { operator: { kind: "unanswered", id } });
      return none(signal?.aborted ? "the call was cancelled while it waited" : "nobody approved it in time");
    } catch (err) {
      return none(`the approval failed (${err instanceof Error ? err.message : String(err)})`);
    } finally {
      clearTimeout(timer);
      opts.allowance.end();
      opts.waits?.end();
    }
  };
}

/** What the model is told when its call was not approved. */
export function notApprovedReason(out: Exclude<ApprovalOutcome, { decision: "approve" }>, asks: { hook: string }[]): string {
  const hooks = asks.map((a) => a.hook).join(", ");
  if (out.decision === "reject") return `A person rejected this call (asked by hook ${hooks})${out.reason ? `: ${out.reason}` : ""}. Do not try it again another way; carry on without it or stop and say what you need.`;
  return `This call needed a person's approval (asked by hook ${hooks}) and did not get it: ${out.why}. It did not run. Carry on without it, or stop and say what you need.`;
}
