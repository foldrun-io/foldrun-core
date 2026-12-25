// FOL-124: one customer-facing reason for a failed step — its class in the
// ops log's vocabulary, a sentence (exact for a limit, naming the site for a
// network refusal, generic for a security stop) and what to do — read alike
// by the API, the dashboard and the CLI.
//
//   node --test tests/failure.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import { explainFailure, NO_PLAN, failureFactsOf, securityStopEvent, SECURITY_STOP, FAILURE_KINDS } from "../src/failure.ts";
import { parseDriverLine } from "../src/run-container.ts";
import { ERROR_CLASSES } from "../src/ops-log.ts";
import { failsRun, runFailure, stepFailure, attemptFailure, withStepFailures, summarizeRun, runFromSummary, type RunRecord, type StepRecord } from "../src/store.ts";
import { refusalText } from "../src/network.ts";

const GIB = 1024 ** 3;
const ev = (type: "error" | "info", text: string, extra: Record<string, unknown> = {}) => ({ t: "2026-11-05T00:00:00Z", type, text, ...extra });

function step(p: Partial<StepRecord>): StepRecord {
  return { agent: "writer", instruction: "", group: 1, optional: false, status: "failed", events: [], result: null, costUsd: null, ...p } as StepRecord;
}
function run(s: StepRecord): RunRecord {
  return { id: "run-1", flow: "daily", status: "failed", startedAt: "2026-11-05T00:00:00Z", finishedAt: "2026-11-05T00:01:00Z", steps: [s] } as RunRecord;
}

test("a step that asks for more than one step may hold: the exact figures and a lighter setting or a plan", () => {
  const f = explainFailure("this step holds 8 GiB and one step on this organization may hold 4 GiB — ask for less with compute:, or allow more");
  assert.equal(f.class, "policy_denied");
  assert.equal(f.kind, "memory");
  assert.equal(f.message, "This agent asks for 8 GiB of memory; one agent on this organization may hold 4 GiB.");
  assert.match(f.fix!, /compute:/);
  assert.match(f.fix!, /plan that allows more/);
  assert.deepEqual([f.used, f.allowed, f.unit, f.scope], [8, 4, "GiB", "step"]);

  const cpu = explainFailure("sandbox ended: this step holds 6 vCPU and one step on this account may hold 2 vCPU — ask for less");
  assert.deepEqual([cpu.kind, cpu.used, cpu.allowed, cpu.unit], ["cpu", 6, 2, "vCPU"]);
  assert.equal(cpu.message, "This agent asks for 6 vCPU; one agent on this organization may hold 2 vCPU.");

  const disk = explainFailure("this step holds 60 GiB of disk and one step on this account may hold 40 GiB of disk — ask for less");
  assert.deepEqual([disk.kind, disk.used, disk.allowed], ["disk", 60, 40]);
  assert.match(disk.message, /60 GiB of disk; one agent on this organization may hold 40 GiB\./);
});

test("a step bigger than its account's or its flow's whole pool names the pool and where to raise it", () => {
  const acct = explainFailure("this step holds 16 GiB, more than this account's 8 GiB for all its running steps — ask for less");
  assert.equal(acct.kind, "memory");
  assert.equal(acct.message, "This agent alone asks for 16 GiB of memory, more than this organization's 8 for all its agents together.");
  assert.equal(acct.scope, "account");
  assert.match(acct.fix!, /Settings → Defaults & policies → Governance/);
  assert.match(acct.fix!, /plan/);
  const flow = explainFailure("this step holds 4 vCPU, more than this run's 2 vCPU for all its steps (its flow's compute:) — ask for less");
  assert.equal(flow.kind, "cpu");
  assert.match(flow.fix!, /the flow's compute:/);
  assert.doesNotMatch(flow.fix!, /plan/, "a flow's own cap is the flow's to raise, not a plan's");
  assert.equal(flow.scope, "run");
  const node = explainFailure("this step holds 64 GiB, more than the largest node's 32 GiB for one step (no node here can hold it) — ask for less");
  assert.equal(node.scope, "node");
  assert.doesNotMatch(node.fix!, /plan/);
  assert.equal(node.message, "This agent asks for 64 GiB of memory; the largest machine here holds 32.");
});

test("out of memory: what it used of what its size allows, from the record", () => {
  const s = step({ size: "large", reserved: { cpus: 2, memGiB: 4 }, actual: { busyCpuSecs: 1, peakMemBytes: 3.9 * GIB, rxBytes: null, txBytes: null }, events: [ev("error", "sandbox ended: OOMKilled (exit 137)")] });
  const f = explainFailure("sandbox ended: OOMKilled (exit 137)", s);
  assert.equal(f.class, "oom");
  assert.equal(f.kind, "memory");
  assert.equal(f.message, "The agent ran out of memory. Memory limit: 4 GiB; last recorded peak: 3.9 GiB.");
  assert.match(f.fix!, /compute: \{ memory: … \}/);
  assert.deepEqual([f.used, f.allowed, f.unit], [3.9, 4, "GiB"]);
  // No peak read (the sandbox died first): the allowance alone, never a guess.
  const noPeak = explainFailure("sandbox ended: OOMKilled", step({ size: "small", reserved: { cpus: 1, memGiB: 1 } }));
  assert.equal(noPeak.message, "The agent ran out of memory. Memory limit: 1 GiB.");
  assert.equal(noPeak.used, null);
  // Nothing on the record at all: still the class, no figure invented.
  assert.equal(explainFailure("JavaScript heap out of memory").message, "The agent ran out of memory.");
});

test("out of disk; an eviction for its own disk limit is disk, a machine running short is not the step's", () => {
  const f = explainFailure("sandbox ended: Evicted: Pod ephemeral local storage usage exceeds the total limit of containers 4Gi.");
  assert.equal(f.class, "disk_full");
  assert.equal(f.kind, "disk");
  assert.equal(f.message, "The agent ran out of disk. Disk limit: 4 GiB.");
  const g = explainFailure("ENOSPC: no space left on device, write", step({ size: "heavy", reserved: { cpus: 4, memGiB: 8, diskGiB: 20 } }));
  assert.equal(g.message, "The agent ran out of disk. Disk limit: 20 GiB.");
  const node = explainFailure("sandbox ended: Evicted: The node was low on resource: memory. Threshold quantity: 100Mi, available: 80Mi.");
  assert.deepEqual([node.class, node.kind], ["oom", "platform"]);
  assert.equal(node.message, "The machine the agent ran on ran short of memory and the cluster evicted the agent.");
  assert.equal(node.allowed, undefined, "no limit of the step's is named");
  const deadline = explainFailure("sandbox ended: DeadlineExceeded: Pod was active on the node longer than the specified deadline");
  assert.equal(deadline.kind, "timeout");
  assert.doesNotMatch(deadline.message, /timeout: \d/);
});

test("a timeout says its seconds and how to raise it", () => {
  const f = explainFailure("timed out after 900s (timeout: in the flow file) — the step was stopped with the files it wrote so far kept");
  assert.deepEqual([f.class, f.kind, f.allowed, f.unit], ["timeout", "timeout", 900, "s"]);
  assert.equal(f.message, "The agent ran past its timeout: 900 seconds.");
  assert.match(f.fix!, /timeout:/);
});

test("a network refusal names the site — the list is the customer's own", () => {
  const line = `${refusalText({ level: "trusted" }, "api.example.com")} Refused.`;
  // The refusal itself as the error…
  const direct = explainFailure(line);
  assert.deepEqual([direct.class, direct.kind, direct.host], ["policy_denied", "network", "api.example.com"]);
  assert.equal(direct.message, "The agent was refused api.example.com: it is not on this agent's network: list.");
  assert.equal(direct.fix, "If this agent should reach api.example.com, add just this site: network: [api.example.com] on the agent — the rest of its network: stays as it is.");
  // …or on the trail, with the program's own error: both said, the error first.
  const s = step({ events: [ev("info", line), ev("error", "the step's program exited (code 1) without reporting a result")] });
  const onTrail = explainFailure("the step's program exited (code 1) without reporting a result", s);
  assert.equal(onTrail.host, "api.example.com");
  assert.equal(onTrail.message, "the step's program exited (code 1) without reporting a result. A request to api.example.com was also refused: it is not on this agent's network: list.");
  assert.match(onTrail.fix!, /^If this agent should reach api\.example\.com/);
  // A report-only "would be refused" is not a refusal.
  const reportOnly = step({ events: [ev("info", "network: api.example.com would be refused (network: trusted) — allowed, because nothing here asks to refuse yet."), ev("error", "exit code 1")] });
  assert.equal(explainFailure("exit code 1", reportOnly).kind, "code");
  // A bound-secret refusal says the secret, not the list.
  const secret = explainFailure("egress: POST api.crm.io refused — not a host this step's secrets were granted to");
  assert.equal(secret.kind, "network");
  assert.match(secret.fix!, /foldrun secrets sites NAME api\.crm\.io/);
});

test("a security stop is the one generic sentence — from the host-side flag only, never from text", () => {
  const stopped = step({ events: [ev("info", "doing work"), securityStopEvent()] });
  const f = explainFailure(SECURITY_STOP, stopped);
  assert.deepEqual([f.class, f.kind], ["policy_denied", "security"]);
  assert.equal(f.message, "This agent was stopped by a platform security control.");
  assert.equal(securityStopEvent.length <= 1, true, "the writer takes no evidence");
  const r = runFailure(run(stopped))!;
  assert.equal(r.reason, "This agent was stopped by a platform security control.");
  // Through the index too.
  assert.equal(runFailure(runFromSummary(summarizeRun(run(stopped))))!.kind, "security");
  // A step's own output saying the words is not a security stop…
  const forged = step({ events: [ev("error", `${SECURITY_STOP}: by the customer's own script`)] });
  assert.notEqual(explainFailure(forged.events[0].text, forged).kind, "security");
  // …and a sandbox cannot set the flag through its driver's lines.
  const line = parseDriverLine(JSON.stringify({ e: "event", type: "error", text: SECURITY_STOP, security: true }));
  assert.ok(line && line.e === "event" && !("security" in line), "parseDriverLine never copies `security`");
});

test("model causes reuse the issues' labels; budget, stop, checks and code keep their own words", () => {
  assert.deepEqual([explainFailure("API Error: 401 OAuth token has expired").kind, explainFailure("API Error: 401 OAuth token has expired").class], ["credential", "policy_denied"]);
  assert.equal(explainFailure("the 7-day window is 100% used").kind, "model");
  assert.equal(explainFailure("login-checker: pod never became ready").class, "platform_error");
  const b = explainFailure("over budget — $1.2000 spent of the flow's $1.00 (budget: in the flow file); the remaining steps were not run");
  assert.deepEqual([b.class, b.kind], ["policy_denied", "budget"]);
  assert.equal(explainFailure("stopped by a person mid-step — its sandbox was destroyed").class, "cancelled");
  const check = step({ events: [ev("error", "verify `test -s out.csv` → exit 1", { check: true })] });
  assert.deepEqual([explainFailure("verify `test -s out.csv` → exit 1", check).kind], ["check"]);
  // A schema check reads as one on the run page and in the list alike.
  const schema = step({ events: [ev("error", "schema: the value does not fit — /title is required", { check: true })] });
  assert.equal(runFailure(run(schema))!.kind, "check");
  assert.equal(runFailure(runFromSummary(summarizeRun(run(schema))))!.kind, "check");
  const flagged = step({ events: [ev("error", "the reply is not what was asked", { check: true })] });
  assert.equal(runFailure(runFromSummary(summarizeRun(run(flagged))))!.kind, "check", "the check flag survives the index");
  assert.equal(explainFailure("Traceback (most recent call last):\n  File x").class, "user_code_error");
  const other = explainFailure("something odd");
  assert.deepEqual([other.class, other.kind, other.message, other.fix], ["platform_error", "other", "something odd", null]);
});

test("every class is the ops log's and every kind is listed", () => {
  for (const reason of ["OOMKilled", "ENOSPC", "timed out after 5s (timeout: in the flow file)", "x", "Evicted: The node was low on resource: memory", "over budget — x", "exit code 2", "API Error: 401"]) {
    const f = explainFailure(reason);
    assert.ok((ERROR_CLASSES as readonly string[]).includes(f.class), f.class);
    assert.ok((FAILURE_KINDS as readonly string[]).includes(f.kind), f.kind);
  }
});

test("the runs index keeps the figures, so a list row says the same as the run page", () => {
  const line = `${refusalText({ level: "trusted" }, "api.example.com")} Refused.`;
  const s = step({ size: "large", reserved: { cpus: 2, memGiB: 4 }, actual: { busyCpuSecs: 1, peakMemBytes: 3.9 * GIB, rxBytes: null, txBytes: null }, events: [ev("info", line), ev("error", "sandbox ended: OOMKilled (exit 137)")] });
  const whole = runFailure(run(s))!;
  const fromIndex = runFailure(runFromSummary(summarizeRun(run(s))))!;
  assert.equal(fromIndex.message, whole.message);
  assert.deepEqual([fromIndex.used, fromIndex.allowed], [3.9, 4]);
  assert.deepEqual(failureFactsOf(s)!.refusedHosts, ["api.example.com"]);
  assert.ok(!JSON.stringify(failureFactsOf(s)).includes("not a site"), "the index keeps host names, never prose");
  // And the refusal survives the index for a step that failed on it.
  const net = step({ events: [ev("info", line), ev("error", "curl: (56) CONNECT tunnel failed, response 403")] });
  assert.equal(runFailure(runFromSummary(summarizeRun(run(net))))!.host, "api.example.com");
  // A row from before the facts: the class from the text, no figure invented.
  const old = summarizeRun(run(s));
  delete old.steps[0].failureFacts;
  const f = runFailure(runFromSummary(old))!;
  assert.equal(f.kind, "memory");
  assert.equal(f.message, "The agent ran out of memory.");
});

test("runFailure keeps agent and reason as they were, and adds the explanation beside them", () => {
  const r = runFailure(run(step({ events: [ev("error", "exit code 3")] })))!;
  assert.equal(r.agent, "writer");
  assert.equal(r.reason, "exit code 3");
  assert.equal(r.class, "user_code_error");
  assert.equal(r.kind, "code");
});

test("a run that failed with no failed step still says why: a stop, or a budget between groups", () => {
  const done = step({ status: "completed", events: [ev("error", "over budget — $1.2000 spent of the flow's $1.00 (budget: in the flow file); the remaining steps were not run")] });
  const r = runFailure(run(done))!;
  assert.equal(r.kind, "budget");
  assert.equal(r.agent, "writer");
  // The same through the runs index, which keeps that one error on the
  // completed step's row (Codex review).
  const listed = runFailure(runFromSummary(summarizeRun(run(done))))!;
  assert.deepEqual([listed.kind, listed.agent, listed.message], [r.kind, r.agent, r.message]);
  // An error on a completed step of a run that did NOT fail stays off the row.
  const fine = { ...run(step({ status: "completed", events: [ev("error", "attempt 1: exit 1")] })), status: "completed" } as RunRecord;
  assert.equal(summarizeRun(fine).steps[0].error, undefined);
  const stopped = { ...run(step({ status: "completed" })), stopRequested: true } as RunRecord;
  assert.deepEqual([runFailure(stopped)!.kind, runFailure(stopped)!.class, runFailure(stopped)!.reason], ["stopped", "cancelled", "stopped by a person"]);
  // Nothing to say: still null, as before.
  assert.equal(runFailure(run(step({ status: "completed" }))), null);
});

test("where own keys are off the refusal says the account needs a plan, never to add an API key", () => {
  const text = "no plan: this platform runs every model call on its own models, and this account has no plan — pick one in Billing → Plans";
  assert.ok(NO_PLAN.test(text));
  const e = explainFailure(text);
  assert.deepEqual([e.class, e.kind], ["policy_denied", "credential"]);
  assert.match(e.fix ?? "", /Billing → Plans/);
  assert.doesNotMatch(`${e.message} ${e.fix}`, /API key|Settings → Models/);
  assert.equal(NO_PLAN.test("no plan: something a step said"), false);
});

test("no model key is the account's setting, not a platform error (customer bench, 20 Nov 2026)", () => {
  const e = explainFailure(
    "no model key: this account runs on its own API key, and none is set. Add one in Settings → Models (or `foldrun account model set <provider> --key …`), or write a provider: block in AGENTS.md",
  );
  assert.deepEqual([e.class, e.kind], ["policy_denied", "credential"]);
  assert.match(e.fix ?? "", /Settings → Models/);
  // A step's own error that merely starts the same way is not the refusal.
  assert.notEqual(explainFailure("no model key found in fixture (exit 1)").kind, "credential");
});

// ---- FOL-657: every failed step and every failed attempt says why, in a fixed kind.
test("withStepFailures: a failed step and each failed attempt carry failure, with the run's kinds", () => {
  const step = {
    agent: "coder", status: "failed", size: "large",
    reserved: { cpus: 2, memGiB: 4 },
    events: [
      { t: "2026-12-02T10:00:05.000Z", type: "error", text: refusalText({ level: "trusted" }, "api.example.com") },
      { t: "2026-12-02T10:10:05.000Z", type: "error", text: "timed out after 600s (timeout: in the flow file)" },
    ],
    tries: [
      { attempt: 1, status: "failed", costUsd: 0, tokens: null, computeSecs: 5, startedAt: "2026-12-02T10:00:00.000Z", finishedAt: "2026-12-02T10:00:06.000Z", error: refusalText({ level: "trusted" }, "api.example.com") },
      { attempt: 2, status: "failed", costUsd: 0, tokens: null, computeSecs: 600, startedAt: "2026-12-02T10:00:10.000Z", finishedAt: "2026-12-02T10:10:06.000Z", error: "timed out after 600s (timeout: in the flow file)" },
    ],
  } as unknown as StepRecord;
  const done = { agent: "writer", status: "completed", events: [], tries: [{ attempt: 1, status: "completed", costUsd: 0, tokens: null, computeSecs: 1, startedAt: "x", finishedAt: "y" }] } as unknown as StepRecord;
  const run = withStepFailures({ steps: [done, step] });
  assert.equal(run.steps[0], done, "a step that did not fail is handed back as it was");
  const s = run.steps[1] as StepRecord & { failure: { kind: string; reason: string }; tries: { failure?: { kind: string; host?: string } }[] };
  assert.equal(s.failure.kind, "timeout");
  assert.equal(s.failure.reason, "timed out after 600s (timeout: in the flow file)");
  assert.equal(s.tries[0].failure?.kind, "network");
  assert.equal(s.tries[0].failure?.host, "api.example.com");
  assert.equal(s.tries[1].failure?.kind, "timeout");
  for (const f of [s.failure, s.tries[0].failure!, s.tries[1].failure!]) assert.ok((FAILURE_KINDS as readonly string[]).includes(f.kind));
  assert.equal((step as { failure?: unknown }).failure, undefined, "the record itself is not changed");
});

test("stepFailure: a security stop says only the fixed sentence, on the step and the attempt", () => {
  const ev = securityStopEvent(new Date("2026-12-02T10:00:01.000Z"));
  const step = { agent: "a", status: "failed", events: [ev], tries: [{ attempt: 1, status: "failed", costUsd: 0, tokens: null, computeSecs: 1, startedAt: "2026-12-02T10:00:00.000Z", finishedAt: "2026-12-02T10:00:02.000Z", error: SECURITY_STOP }] } as unknown as StepRecord;
  assert.equal(stepFailure(step)?.kind, "security");
  assert.equal(attemptFailure(step, 0)?.kind, "security");
  assert.doesNotMatch(attemptFailure(step, 0)!.reason, /found|scan/);
});

test("each try is read from its own events; the last does not inherit an earlier try's refusal (FOL-657, Codex)", () => {
  const host = "api.example.com";
  const at = (iso: string, type: "error" | "info", text: string) => ({ t: iso, type, text });
  const s = step({
    events: [
      at("2026-11-05T00:00:10Z", "info", `${refusalText({ level: "trusted" } as never, host)} Refused.`),
      at("2026-11-05T00:00:20Z", "error", "script exited (code 1)"),
      at("2026-11-05T00:01:10Z", "error", "script exited (code 1)"),
    ],
    tries: [
      { n: 1, status: "failed", startedAt: "2026-11-05T00:00:00Z", finishedAt: "2026-11-05T00:00:30Z", error: "script exited (code 1)" },
      { n: 2, status: "failed", startedAt: "2026-11-05T00:01:00Z", finishedAt: "2026-11-05T00:01:20Z", error: "script exited (code 1)" },
    ] as never,
  });
  assert.equal(attemptFailure(s, 0)!.kind, "network", "try 1 was refused a site");
  assert.notEqual(attemptFailure(s, 1)!.kind, "network", "try 2 was not");
  assert.equal(stepFailure(s)!.kind, attemptFailure(s, 1)!.kind, "the step fails for its last try's reason");
});

test("a try's full last error is read, not the 500-character excerpt on the record (FOL-657, Codex)", () => {
  const long = `${"x".repeat(600)} OOMKilled`;
  const s = step({
    events: [{ t: "2026-11-05T00:00:20Z", type: "error", text: long }],
    tries: [{ n: 1, status: "failed", startedAt: "2026-11-05T00:00:00Z", finishedAt: "2026-11-05T00:00:30Z", error: long.slice(0, 500) }] as never,
  });
  assert.equal(stepFailure(s)!.kind, "memory");
  assert.equal(attemptFailure(s, 0)!.kind, "memory");
});

test("Codex round 2 (FOL-657): legacy records, the run agrees with its step, an earlier try's limit, types", () => {
  // No times on the events: an earlier try is read by its own stored error alone.
  const legacy = step({
    events: [{ type: "error", text: "sandbox ended: OOMKilled (exit 137)" }, { type: "error", text: "timed out after 600s (timeout: in the flow file)" }] as never,
    tries: [
      { n: 1, status: "failed", startedAt: "2026-11-05T00:00:00Z", finishedAt: "2026-11-05T00:00:30Z", error: "sandbox ended: OOMKilled (exit 137)" },
      { n: 2, status: "failed", startedAt: "2026-11-05T00:01:00Z", finishedAt: "2026-11-05T00:11:00Z", error: "timed out after 600s (timeout: in the flow file)" },
    ] as never,
  });
  assert.equal(attemptFailure(legacy, 0)!.kind, "memory");
  assert.equal(attemptFailure(legacy, 1)!.kind, "timeout");

  // The run's failure is its failed step's: an earlier try's refusal is not it.
  const s = step({
    events: [
      { t: "2026-11-05T00:00:10Z", type: "info", text: `${refusalText({ level: "trusted" } as never, "api.example.com")} Refused.` },
      { t: "2026-11-05T00:00:20Z", type: "error", text: "script exited (code 1)" },
      { t: "2026-11-05T00:01:10Z", type: "error", text: "script exited (code 1)" },
    ],
    tries: [
      { n: 1, status: "failed", startedAt: "2026-11-05T00:00:00Z", finishedAt: "2026-11-05T00:00:30Z", error: "script exited (code 1)" },
      { n: 2, status: "failed", startedAt: "2026-11-05T00:01:00Z", finishedAt: "2026-11-05T00:01:20Z", error: "script exited (code 1)" },
    ] as never,
  });
  assert.equal(runFailure(run(s))!.kind, stepFailure(s)!.kind);

  // A try that ran before a size-up does not claim the larger limit.
  const sized = step({
    size: "heavy", reserved: { cpus: 4, memGiB: 16 },
    events: [{ t: "2026-11-05T00:00:20Z", type: "error", text: "sandbox ended: OOMKilled (exit 137)" }],
    tries: [
      { n: 1, status: "failed", startedAt: "2026-11-05T00:00:00Z", finishedAt: "2026-11-05T00:00:30Z", error: "sandbox ended: OOMKilled (exit 137)" },
      { n: 2, status: "completed", startedAt: "2026-11-05T00:01:00Z", finishedAt: "2026-11-05T00:02:00Z" },
    ] as never,
    status: "completed",
  });
  const early = attemptFailure(sized, 0)!;
  assert.equal(early.kind, "memory");
  assert.equal(early.allowed ?? null, null, "the limit it ran under is not on the record");
  assert.doesNotMatch(early.message, /16 GiB/);

  // The enriched run keeps the record's own fields, typed.
  const typed = withStepFailures(run(s));
  assert.equal(typed.steps[0].agent, "writer");
  assert.equal(typed.steps[0].failure?.kind, stepFailure(s)!.kind);
});

test("Codex round 3 (FOL-657): the runs index reads the last try's error; a stored error stands in for none", () => {
  // Try 1 ran out of memory; the retry failed without an error event.
  const s = step({
    events: [{ t: "2026-11-05T00:00:20Z", type: "error", text: "sandbox ended: OOMKilled (exit 137)" }],
    tries: [
      { n: 1, status: "failed", startedAt: "2026-11-05T00:00:00Z", finishedAt: "2026-11-05T00:00:30Z", error: "sandbox ended: OOMKilled (exit 137)" },
      { n: 2, status: "failed", startedAt: "2026-11-05T00:01:00Z", finishedAt: "2026-11-05T00:01:20Z" },
    ] as never,
  });
  const full = runFailure(run(s))!;
  assert.notEqual(full.kind, "memory", "the retry did not run out of memory");
  assert.equal(runFailure(runFromSummary(summarizeRun(run(s))))!.kind, full.kind, "the list says what the run says");

  // No events at all, a timeout kept on the last try's row: the step says timeout too.
  const bare = step({ events: [], tries: [{ n: 1, status: "failed", startedAt: "2026-11-05T00:00:00Z", finishedAt: "2026-11-05T00:10:00Z", error: "timed out after 600s (timeout: in the flow file)" }] as never });
  assert.equal(stepFailure(bare)!.kind, "timeout");
  assert.equal(attemptFailure(bare, 0)!.kind, "timeout");
});

test("the runs index keeps the explanation of a long error whose cause is past its 500-character excerpt (FOL-657, Codex)", () => {
  const long = `${"x".repeat(600)} OOMKilled`;
  const s = step({
    events: [{ t: "2026-11-05T00:00:20Z", type: "error", text: long }],
    tries: [{ n: 1, status: "failed", startedAt: "2026-11-05T00:00:00Z", finishedAt: "2026-11-05T00:00:30Z", error: long.slice(0, 500) }] as never,
  });
  assert.equal(runFailure(run(s))!.kind, "memory");
  assert.equal(runFailure(runFromSummary(summarizeRun(run(s))))!.kind, "memory");
});

test("a run: command's own failure is the account's code, not foldrun's (FOL-740)", () => {
  for (const text of ["run: the command exited 3 — boom", "run: the command exited 1", "run: the command killed by SIGTERM — partial"]) {
    const f = explainFailure(text, step({ events: [ev("error", text)] }));
    assert.equal(f.class, "user_code_error", text);
    assert.equal(f.kind, "code", text);
  }
  // The sandbox could not start the shell at all: still the platform's.
  assert.equal(explainFailure("run: the command could not start (spawn bash ENOENT)").class, "platform_error");
  // The run and its failed step agree.
  const s = step({ events: [ev("error", "run: the command exited 3")] });
  assert.equal(runFailure(run(s))?.class, "user_code_error");
  assert.equal(stepFailure(s)?.kind, "code");
});

test("a person's stop is why, whatever the sandbox said as it was removed (FOL-740)", () => {
  const events = [ev("info", "asking: which colour?"), ev("error", "cancelled by ana@example.com — sandbox destroyed"), ev("error", "sandbox ended: pod gone")];
  const s = step({ events });
  const f = stepFailure(s);
  assert.equal(f?.class, "cancelled");
  assert.equal(f?.kind, "stopped");
  assert.match(f?.message ?? "", /cancelled by ana@example\.com/);
  // The runs index keeps facts, not events: it says the same.
  const facts = failureFactsOf(s);
  assert.equal(facts?.stopped, true);
  assert.equal(explainFailure("sandbox ended: pod gone", { events: [], failureFacts: facts }).class, "cancelled");
  // The run: a stop requested wins over the step's last error.
  const r = { ...run(s), stopRequested: true, stoppedBy: "ana@example.com" } as RunRecord;
  assert.equal(runFailure(r)?.class, "cancelled");
  assert.equal(runFailure(r)?.agent, "writer");
  // Without the stop, pod gone is still the platform's.
  assert.equal(stepFailure(step({ events: [ev("error", "sandbox ended: pod gone")] }))?.class, "platform_error");
});

test("Codex r1 (FOL-740): a step's own early stop-like line, a lost stop line, an earlier real failure, stderr, the run length limit", () => {
  // A line a step printed early does not relabel its own later failure.
  const forged = step({ events: [ev("error", "stopped by a person — sandbox destroyed"), ev("error", "verify `npm test` failed", { check: true })] });
  assert.notEqual(stepFailure(forged)?.class, "cancelled");
  assert.equal(failureFactsOf(forged)?.stopped, undefined);
  // The stop line written over by a later save: the run's own flag reads a bare sandbox end as the stop.
  const bare = step({ events: [ev("error", "sandbox ended: pod gone")] });
  const stopped = { ...run(bare), stopRequested: true, stoppedBy: "ana@example.com" } as RunRecord;
  assert.equal(runFailure(stopped)?.class, "cancelled");
  assert.equal(withStepFailures(stopped).steps[0].failure?.class, "cancelled");
  // A step that had already failed on its own is still why, stop or not.
  const real = step({ events: [ev("error", "run: the command exited 3")] });
  assert.equal(runFailure({ ...run(real), stopRequested: true, stoppedBy: "ana@example.com" } as RunRecord)?.class, "user_code_error");
  // The command's own stderr is not the platform's word.
  assert.equal(explainFailure("run: the command exited 1 — expected OOMKilled, got Completed").class, "user_code_error");
  // A SIGKILL is read without its stderr: here nothing says why, so it is not called the account's code.
  assert.notEqual(explainFailure("run: the command killed by SIGKILL — some output").class, "user_code_error");
  // The run length limit sets the same flag: not a person.
  const limited = { ...run(bare), stopRequested: true, stoppedBy: "the run length limit" } as RunRecord;
  assert.equal(withStepFailures(limited).steps[0].failure?.class, "platform_error");
  // The index keeps who stopped it.
  assert.equal(summarizeRun(stopped).stoppedBy, "ana@example.com");
  assert.equal(runFailure(runFromSummary(summarizeRun(stopped)))?.class, "cancelled");
});

test("Codex r2 (FOL-740): an OOM beside a stop, any failed step first, stops mid-check and before the command, the run length limit", () => {
  // A sibling's own OOM is not relabelled by a stop elsewhere in the run.
  const oom = step({ agent: "a", events: [ev("error", "sandbox ended: OOMKilled (exit 137)")] });
  const gone = step({ agent: "b", events: [ev("error", "sandbox ended: pod gone")] });
  const both = { ...run(gone), steps: [gone, oom], stopRequested: true, stoppedBy: "ana@example.com" } as RunRecord;
  assert.notEqual(withStepFailures(both).steps[1].failure?.class, "cancelled");
  // The stop is the run's reason only when every failed step failed of it.
  assert.notEqual(runFailure(both)?.class, "cancelled");
  // Stops written by a check and by a command not yet started.
  assert.equal(explainFailure("verify `npm test` → stopped by a person mid-check").class, "cancelled");
  assert.equal(explainFailure("run: the run was stopped before the command started — the command did not run").class, "cancelled");
  // The run length limit is a timeout, between groups too.
  const lim = { ...run(step({ status: "completed", events: [] })), stopRequested: true, stoppedBy: "the run length limit" } as RunRecord;
  assert.equal(runFailure(lim)?.class, "timeout");
  // A try's failure agrees with its step's under the run's stop.
  const tried = step({ events: [ev("error", "sandbox ended: pod gone")], tries: [{ startedAt: "2026-11-05T00:00:00Z", finishedAt: "2026-11-05T00:01:00Z", status: "failed" }] as never });
  const r = withStepFailures({ ...run(tried), stopRequested: true, stoppedBy: "ana@example.com" } as RunRecord);
  assert.equal((r.steps[0].tries as { failure?: { class: string } }[])[0].failure?.class, "cancelled");
});

test("Codex r3 (FOL-740): a run: command refused a site keeps the site", () => {
  const line = `${refusalText({ level: "trusted" }, "api.example.com")} Refused.`;
  const s = step({ events: [ev("info", line), ev("error", "run: the command exited 6 — curl: (56)")] });
  const f = explainFailure("run: the command exited 6 — curl: (56)", s);
  assert.deepEqual([f.class, f.kind, f.host], ["policy_denied", "network", "api.example.com"]);
});

test("a run: line refused before it starts is the flow's setting, with a fix; wanting a sandbox stays the install's", () => {
  const why = (reason: string) => explainFailure(`run: ${reason} — the command did not run`);
  const bash = why("this agent may not use Bash (its tools:, disallowedTools: or permissionMode: plan), and a run: line runs with the agent's own rights");
  assert.deepEqual([bash.class, bash.kind], ["policy_denied", "code"]);
  assert.match(bash.fix ?? "", /Bash in its tools:/);
  for (const r of ["the command is empty", "verify: judge: is a model call; a run: line checks its work with contains:, matches:, file: or a shell command", "a tool.before hook refused it", "the shell check refused it"]) {
    const f = why(r);
    assert.deepEqual([f.class, f.kind], ["policy_denied", "code"], r);
    assert.ok(f.fix, r);
  }
  for (const r of ["a run: line runs only inside its sandbox, and this executor is not in one", "a run: line runs only in an isolated sandbox, and agents here run in this process with no sandbox — set FOLDRUN_RUN_ISOLATION=container (Docker) to run it on this machine", "the lambda executor does not say it runs commands, so nothing is sent to it"]) {
    assert.equal(why(r).class, "platform_error", r);
  }
  // A stop before the command started is still a stop; the command's own exit is still its code.
  assert.equal(why("the run was stopped before the command started").class, "cancelled");
  assert.equal(explainFailure("run: the command exited 2 — boom").class, "user_code_error");
});

test("old and new compute pool messages produce the same scoped refusal", () => {
  for (const [old, current, scope] of [["workspace", "project", "workspace"], ["account", "organization", "account"]]) {
    const legacy = explainFailure(`this step holds 8 GiB, more than this ${old}'s 4 GiB for all its running steps`);
    const renamed = explainFailure(`this step holds 8 GiB, more than this ${current}’s 4 GiB for all its running steps`);
    assert.equal(renamed.class, "policy_denied");
    assert.equal(renamed.scope, scope);
    assert.equal(renamed.allowed, 4);
    assert.deepEqual(renamed, legacy);
  }
});

test("exit 143 after a requested stop remains stopped on the run, step and index", () => {
  const s = step({ events: [ev("error", "sandbox ended: Error (exit 143)")] });
  const r = { ...run(s), stopRequested: true };
  assert.equal(runFailure(r)?.kind, "stopped");
  assert.equal(withStepFailures(r).steps[0].failure?.kind, "stopped");
  assert.equal(runFailure(runFromSummary(summarizeRun(r)))?.kind, "stopped");
  assert.notEqual(runFailure(run(s))?.kind, "stopped");
});

test("optional steps need a platform diagnosis, not the catch-all platform_error class", () => {
  const optional = (reason: string) => step({ optional: true, events: [ev("error", reason)] });
  for (const reason of [
    "Claude Code returned an error result: API Error: 503 Service unavailable",
    "Claude is busy right now. Please try again.",
    "Bad gateway (HTTP 502)",
    "API Error: 529 overloaded_error",
    "sandbox ended: pod gone",
    "worker restarted",
  ]) assert.ok(failsRun(optional(reason)), reason);
  for (const reason of [
    "something odd",
    "verify: expected HTTP 503",
    "run: the command exited 2 — upstream HTTP 503",
    "tool failed (HTTP 503)",
    "the credential was refused (HTTP 401)",
    "loop exhausted: after 1 cycle the result still does not say \"PASS\"",
  ]) assert.ok(!failsRun(optional(reason)), reason);
  const writer = optional("Claude is busy right now. Please try again (HTTP 503)");
  assert.equal(failsRun({ ...writer, carriedFrom: "old" }), false);
  assert.equal(failsRun({ ...writer, rescueOf: "scout" }), false);
  assert.equal(failsRun({ ...writer, subagentOf: "scout" }), false);
  assert.equal(runFailure({ ...run(writer), steps: [optional("agent gave up"), writer] })?.kind, "platform");
});

test("a note on output files that were not kept is never why a step failed (run-my2ihude-8rw7, 25 Dec 2026)", () => {
  const why = "verify `matches: ^GOOD` → no match";
  const note = "outputs: video-checker/f/f02.png was not kept: its name cannot be stored (differs from another file of this agent only by upper and lower case)";
  const at = (s: number) => `2026-12-25T05:23:${String(s).padStart(2, "0")}.000Z`;
  const step = {
    agent: "reel-poster", status: "failed", startedAt: at(0), finishedAt: at(21),
    tries: [{ status: "failed", startedAt: at(0), finishedAt: at(21), error: why }],
    events: [{ t: at(16), type: "error", text: why }, { t: at(25), type: "error", text: note }],
  } as unknown as StepRecord;
  assert.equal(stepFailure(step)?.reason, why);
  assert.equal(stepFailure(step)?.kind, "check");
  assert.equal(attemptFailure(step, 0)?.reason, why);
  const run = { id: "r", flow: "f", status: "failed", steps: [step], startedAt: at(0), finishedAt: at(21) } as unknown as RunRecord;
  assert.equal(runFailure(run)?.reason, why);
});

test("saved runs: the note does not hide a stop, a check's own words, or carry a file name with a line break", () => {
  const note = (name: string) => ({ t: "2026-12-25T05:23:25.000Z", type: "error", text: `outputs: w/${name} was not kept: its name cannot be stored` });
  const stepWith = (events: object[]) => ({ agent: "w", status: "failed", events }) as unknown as StepRecord;
  const e = (text: string, more: object = {}) => ({ t: "2026-12-25T05:23:16.000Z", type: "error", text, ...more });
  const stopped = [e("stopped by a person"), e("sandbox ended: pod gone")];
  assert.equal(stepFailure(stepWith([...stopped, note("a.png")]))?.kind, stepFailure(stepWith(stopped))?.kind);
  assert.equal(stepFailure(stepWith([...stopped, note("a.png")]))?.kind, "stopped");
  assert.equal(failureFactsOf(stepWith([e("the draft cites no source", { check: true }), note("a.png")]))?.check, true);
  assert.equal(stepFailure(stepWith([e("verify `x` → no match"), note("a\nb.txt")]))?.reason, "verify `x` → no match");
});
