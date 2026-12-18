// The platform's own hooks (five-parts plan, 13 Dec 2026): approval.before /
// approval.after when a person decides a gate, secret.before and
// network.before carried on an egress lease, notify.before before an alert or
// notify: message leaves, deploy.before / deploy.after around a deploy. All
// run in the engine (no filesystem, network, process or secrets), never as
// an agent's process.
//
//   FOLDRUN_DATA=$(mktemp -d) node --test tests/platform-hooks.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-platform-hooks-"));
process.env.FOLDRUN_DATA = ROOT;

const { runPlatformHooks, readGateAnswer, platformHooksFor, leaseHooksFor, askDeployBefore, askDeployAfter, deployInput, isPlatformEvent } = await import("../src/platform-hooks.ts");
const { readHookDef, runHook, isRunHook, HOOK_EVENTS } = await import("../src/hooks.ts");
const { decideApproval, expireStaleGate } = await import("../src/approvals.ts");
const { readRun, writeRun } = await import("../src/store.ts");
const { sendPlainNotificationOutcome, sendRunNotification } = await import("../src/notify.ts");
const { registerPlatform, resetPlatform } = await import("../src/platform.ts");
const { frontmatterProblems } = await import("../src/frontmatter-schema.ts");
type RunRecord = import("../src/store.ts").RunRecord;

const WS = path.join(ROOT, "acme/workspaces/desk");
const def = (code: string, name = "h") => ({ name, code, timeoutSec: 1 });

function hook(name: string, on: string, code: string, root = WS) {
  const dir = path.join(root, "hooks", name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "hook.md"), `---\non: ${on}\n---\n`);
  fs.writeFileSync(path.join(dir, "run.mjs"), code);
}
function agentsMd(front: string) {
  fs.mkdirSync(WS, { recursive: true });
  fs.writeFileSync(path.join(WS, "AGENTS.md"), `---\nname: desk\n${front}\n---\n`);
}
function reset() {
  fs.rmSync(path.join(ROOT, "acme"), { recursive: true, force: true });
  fs.mkdirSync(path.join(WS, "flows"), { recursive: true });
  fs.mkdirSync(path.join(WS, "runs"), { recursive: true });
  fs.writeFileSync(path.join(WS, "flows", "publish.md"), "---\nname: publish\n---\n\n1! [[writer]] — draft it\n");
  resetPlatform();
}
function park(extra: Partial<RunRecord> = {}): RunRecord {
  const run: RunRecord = {
    id: "run-1",
    flow: "publish",
    status: "awaiting-approval",
    startedAt: new Date().toISOString(),
    finishedAt: null,
    startedBy: "ana@example.com",
    steps: [{ agent: "writer", instruction: "draft", group: 1, optional: false, approve: true, status: "awaiting-approval", events: [], result: null, costUsd: 0 }],
    ...extra,
  } as RunRecord;
  writeRun("acme", "desk", run);
  return run;
}
const hookLines = (run: RunRecord | null) => (run?.steps ?? []).flatMap((s) => s.events).filter((e) => e.hook).map((e) => `${e.hook!.hook} ${e.hook!.event} ${e.hook!.did}${e.hook!.reason ? ` ${e.hook!.reason}` : ""}`);

test("the seven events are hook events, of the platform: parsed, never an agent's process, no secrets, 1 to 3 s", async () => {
  reset();
  for (const on of ["approval.before", "approval.after", "secret.before", "network.before", "notify.before", "deploy.before", "deploy.after"]) {
    assert.ok((HOOK_EVENTS as readonly string[]).includes(on), on);
    assert.ok(isPlatformEvent(on), on);
    assert.ok(isRunHook(on), `${on} named on an agent does not gate its tools`);
    hook("x", on, "export default () => ({})");
    const d = readHookDef(path.join(WS, "hooks", "x"), "workspace");
    assert.ok(!("error" in d), on);
    assert.equal((d as { timeoutSec: number }).timeoutSec, 1);
    const run = await runHook(d as never, {}, { cwd: WS, env: {} });
    assert.match(run.failure ?? "", /platform's engine/);
    fs.writeFileSync(path.join(WS, "hooks", "x", "hook.md"), `---\non: ${on}\nsecrets: [KEY]\n---\n`);
    assert.match((readHookDef(path.join(WS, "hooks", "x"), "workspace") as { error: string }).error, /takes no secrets/);
    fs.writeFileSync(path.join(WS, "hooks", "x", "hook.md"), `---\non: ${on}\ntimeout: 5\n---\n`);
    assert.match((readHookDef(path.join(WS, "hooks", "x"), "workspace") as { error: string }).error, /1 to 3/);
    assert.deepEqual(frontmatterProblems("hook", { on }), [], `the schema knows ${on}`);
  }
});

test("a gate's answer: nothing or allow lets it happen; refuse needs a sentence; only notify.before may answer a body", () => {
  assert.deepEqual(readGateAnswer(undefined), { allow: true });
  assert.deepEqual(readGateAnswer({ allow: true, note: " ok " }), { allow: true, note: "ok" });
  assert.deepEqual(readGateAnswer({ refuse: " no " }), { refuse: "no" });
  assert.ok("bad" in readGateAnswer({ allow: false }));
  assert.ok("bad" in readGateAnswer({ refuse: "" }));
  assert.ok("bad" in readGateAnswer({ body: { text: "x" } }));
  assert.deepEqual(readGateAnswer({ body: { text: "x" } }, { body: true }), { allow: true, body: { text: "x" } });
  assert.ok("bad" in readGateAnswer({ body: [1] }, { body: true }));
  assert.ok("bad" in readGateAnswer({ body: { text: "x".repeat(70_000) } }, { body: true }));
});

test("runPlatformHooks: the first refusal ends a before chain; a failure refuses only when held closed; after only watches", async () => {
  const input = { account: "acme", project: "desk", host: "api.example.com" };
  const r = await runPlatformHooks([def("export default (e) => e.event === 'network.before' && e.host.endsWith('example.com') ? { refuse: 'not ' + e.host } : {}", "a"), def("export default () => { throw new Error('never') }", "b")], "network.before", input, { key: "acme", failClosed: true });
  assert.equal(r.allow, false);
  assert.deepEqual(r.refuse, { hook: "a", reason: "not api.example.com" });
  assert.deepEqual(r.results.map((x) => x.did), ["refuse"]);
  const closed = await runPlatformHooks([def("export default () => { throw new Error('x') }", "broken")], "network.before", input, { key: "acme", failClosed: true });
  assert.equal(closed.allow, false);
  assert.equal(closed.refuse?.failed, true);
  const open = await runPlatformHooks([def("export default () => { throw new Error('x') }", "broken"), def("export default () => ({ note: 'seen ' + typeof process })", "next")], "approval.before", input, { key: "acme", failClosed: false });
  assert.equal(open.allow, true);
  assert.deepEqual(open.results.map((x) => [x.hook, x.did, x.text?.replace(/\(.*/, "")]), [["broken", "error", "it failed "], ["next", "note", "seen undefined"]]);
  const after = await runPlatformHooks([def("export default () => ({ refuse: 'too late' })", "w")], "deploy.after", input, { key: "acme", failClosed: true });
  assert.equal(after.allow, true, "an after hook cannot refuse what happened");
  assert.equal(after.results[0]!.did, "none", "a refusal means nothing to an after hook");
  const rewrite = await runPlatformHooks([def("export default (n) => ({ body: { text: n.body.text.toUpperCase() } })", "loud"), def("export default (n) => n.body.text === 'HI' ? {} : { refuse: 'the second hook reads the first one\\'s body' }", "check")], "notify.before", { body: { text: "hi" } }, { key: "acme", failClosed: true });
  assert.equal(rewrite.allow, true);
  assert.deepEqual(rewrite.body, { text: "HI" });
});

test("approval.before refuses an approval with the hook's words, and the gate keeps waiting; approval.after watches the decision", async () => {
  reset();
  agentsMd("hooks: [second-look, audit]");
  hook("second-look", "approval.before", "export default (a) => a.decision === 'approve' && !a.note ? { refuse: 'say why it may go: ' + a.gate.kind + ' ' + a.gate.agent + ' by ' + a.by.email } : { note: 'checked' }");
  hook("audit", "approval.after", "export default (a) => ({ note: a.decision + ' ' + a.run_id + ' ' + a.target.name })");
  park();
  await assert.rejects(
    decideApproval("acme", "desk", "run-1", { decision: "approve", by: "by a human", actor: { email: "bo@example.com", role: "editor" } }),
    (err: Error & { status?: number }) => {
      assert.equal(err.status, 403);
      assert.match(err.message, /hook second-look refused the approval: say why it may go: approve writer by bo@example.com/);
      return true;
    },
  );
  let run = readRun("acme", "desk", "run-1")!;
  assert.equal(run.steps[0]!.status, "awaiting-approval", "a refused decision is not taken");
  assert.deepEqual(hookLines(run), ["second-look approval.before deny say why it may go: approve writer by bo@example.com"]);
  await decideApproval("acme", "desk", "run-1", { decision: "approve", note: "reviewed the draft", by: "by a human", actor: { email: "bo@example.com", role: "editor" } });
  run = readRun("acme", "desk", "run-1")!;
  assert.equal(run.steps[0]!.status, "pending");
  assert.deepEqual(hookLines(run).slice(1), ["second-look approval.before note checked", "audit approval.after note approve run-1 publish"]);
});

test("a failing approval.before refuses an approval but never a rejection; a clock's rejection asks nobody", async () => {
  reset();
  agentsMd("hooks: [broken]");
  hook("broken", "approval.before", "export default () => { throw new Error('bug') }");
  park();
  await assert.rejects(decideApproval("acme", "desk", "run-1", { decision: "approve", note: "ok", by: "by a human", actor: { email: "bo@example.com", role: "editor" } }), /failed, so the decision was not taken/);
  await decideApproval("acme", "desk", "run-1", { decision: "reject", reason: "no", by: "by a human", actor: { email: "bo@example.com", role: "editor" } });
  assert.equal(readRun("acme", "desk", "run-1")!.steps[0]!.status, "failed", "stopping needs no hook's leave");
  assert.match(hookLines(readRun("acme", "desk", "run-1")).join("\n"), /broken approval.before error/);

  reset();
  agentsMd("hooks: [never]");
  hook("never", "approval.before", "export default () => ({ refuse: 'no' })");
  park({ approveBy: new Date(Date.now() - 1000).toISOString() });
  assert.equal(await expireStaleGate("acme", "desk", readRun("acme", "desk", "run-1")!), true);
  assert.equal(readRun("acme", "desk", "run-1")!.steps[0]!.status, "failed");
  assert.deepEqual(hookLines(readRun("acme", "desk", "run-1")), [], "a deadline is not a person's decision");
});

test("approval hooks named on the flow and on the gated agent apply; a missing hook name refuses an approval", async () => {
  reset();
  agentsMd("");
  fs.writeFileSync(path.join(WS, "flows", "publish.md"), "---\nname: publish\nhooks: [flow-gate]\n---\n\n1! [[writer]] — draft it\n");
  fs.mkdirSync(path.join(WS, "agents", "writer"), { recursive: true });
  fs.writeFileSync(path.join(WS, "agents", "writer", "agent.md"), "---\nname: writer\nhooks: [agent-gate]\n---\nWrite.\n");
  hook("flow-gate", "approval.before", "export default () => ({ note: 'flow' })");
  hook("agent-gate", "approval.before", "export default () => ({ note: 'agent' })");
  hook("other", "tool.before", "process.stdout.write('{}')");
  const r = platformHooksFor({ tenant: "acme", workspace: "desk", on: "approval.before", flow: "publish", agent: "writer" });
  assert.deepEqual(r.hooks.map((h) => h.name), ["flow-gate", "agent-gate"]);
  agentsMd("hooks: [gone]");
  park();
  await assert.rejects(decideApproval("acme", "desk", "run-1", { decision: "approve", note: "ok", by: "by a human", actor: { email: "bo@example.com", role: "editor" } }), /no hook named gone/);
});

test("a budget gate asks the approval hooks too, with what it would raise", async () => {
  reset();
  agentsMd("hooks: [cap]");
  hook("cap", "approval.before", "export default (a) => a.gate.kind === 'budget' && a.raise > 5 ? { refuse: 'at most $5 more, asked ' + a.raise } : {}");
  park({
    steps: [{ agent: "writer", instruction: "draft", group: 1, optional: false, status: "awaiting-approval", events: [], result: null, costUsd: 0, budgetGate: { id: "bg-1", spentUsd: 1, ceilingUsd: 1, steps: 1, openedAt: new Date().toISOString() } }],
  } as Partial<RunRecord>);
  await assert.rejects(decideApproval("acme", "desk", "run-1", { decision: "approve", gate: "bg-1", raise: 10, by: "by a human", who: "bo", actor: { email: "bo@example.com", role: "editor" } }), /at most \$5 more, asked 10/);
  assert.match(hookLines(readRun("acme", "desk", "run-1")).join("\n"), /cap approval.before deny at most \$5 more/);
});

test("notify.before may stop a message, or change what is sent; one that fails sends nothing", async () => {
  reset();
  agentsMd("notify:\n  url: https://hooks.example.com/in?token=abc\n  events: [failed, alert]\nhooks: [shape]");
  const sent: { event: string; body: string }[] = [];
  registerPlatform({ deliverWebhook: async (_t, _w, d) => { sent.push(d); return { ok: true, deliveryId: "d1", statusCode: 200, detail: "" }; } });
  hook("shape", "notify.before", "export default (n) => n.status === 'alert' ? { refuse: 'alerts go to the pager, not ' + n.to } : { body: { text: n.kind + ': ' + n.body.text } }");
  const quiet = await sendPlainNotificationOutcome("acme", "desk", { event: "alert", headline: "slow", detail: "it is slow" });
  assert.equal(quiet.ok, false);
  assert.equal(sent.length, 0, "a refused alert is not sent");
  const failed: RunRecord = { id: "run-9", flow: "publish", status: "failed", startedAt: new Date().toISOString(), finishedAt: new Date().toISOString(), steps: [{ agent: "writer", instruction: "x", group: 1, optional: false, status: "failed", events: [], result: null, costUsd: 0 }] } as RunRecord;
  writeRun("acme", "desk", failed);
  assert.equal(await sendRunNotification("acme", "desk", failed), true);
  assert.equal(sent.length, 1);
  assert.match(JSON.parse(sent[0]!.body).text, /^run: ✗ publish failed/);
  assert.deepEqual(hookLines(readRun("acme", "desk", "run-9")), ["shape notify.before rewrite"], "the change is on the run's trail");
  hook("shape", "notify.before", "export default () => { throw new Error('bug') }");
  assert.equal(await sendRunNotification("acme", "desk", failed), false);
  assert.equal(sent.length, 1, "a notify.before hook that fails sends nothing");
  resetPlatform();
});

test("secret.before and network.before travel on the lease as code, for the flow and the agent, never as an agent's", () => {
  reset();
  agentsMd("hooks: [keys]");
  fs.mkdirSync(path.join(WS, "agents", "writer"), { recursive: true });
  fs.writeFileSync(path.join(WS, "agents", "writer", "agent.md"), "---\nname: writer\nhooks: [sites]\n---\nWrite.\n");
  hook("keys", "secret.before", "export default (s) => s.method === 'GET' ? {} : { refuse: 'read only' }");
  hook("sites", "network.before", "export default (n) => ({})");
  const l = leaseHooksFor({ tenant: "acme", workspace: "desk", flow: "publish", agent: "writer", runId: "run-1", test: false })!;
  assert.deepEqual(l.secret?.map((h) => h.name), ["keys"]);
  assert.deepEqual(l.network?.map((h) => h.name), ["sites"]);
  assert.equal(l.context.agent, "writer");
  assert.deepEqual(l.context.target, { kind: "flow", name: "publish" });
  assert.equal(l.broken, undefined);
  assert.equal(leaseHooksFor({ tenant: "acme", workspace: "desk", flow: "publish", agent: "editor", runId: "run-1", test: false })?.network, undefined, "another agent's hook is not this agent's");
  agentsMd("");
  fs.writeFileSync(path.join(WS, "agents", "writer", "agent.md"), "---\nname: writer\n---\nWrite.\n");
  assert.equal(leaseHooksFor({ tenant: "acme", workspace: "desk", flow: "publish", agent: "writer", runId: "run-1", test: false }), null, "no hook: nothing on the lease");
  agentsMd("hooks: [missing]");
  assert.match(leaseHooksFor({ tenant: "acme", workspace: "desk", flow: "publish", agent: "writer", runId: "run-1", test: false })!.broken ?? "", /no hook named missing/);
});

test("deploy.before refuses with its words; a failing one refuses unless the deploy mends it; deploy.after watches", async () => {
  reset();
  agentsMd("hooks: [freeze, told]");
  hook("freeze", "deploy.before", "export default (d) => d.files.removed.includes('flows/publish.md') ? { refuse: 'publish stays: ' + d.by.name + ' via ' + d.door } : {}");
  hook("told", "deploy.after", "export default (d) => ({ note: d.files.added.join(',') })");
  const base = { account: "acme", project: "desk", door: "deploy" as const, by: { name: "bo@example.com", role: "editor", person: true }, commit: null, isNew: false };
  const no = await askDeployBefore("acme", "desk", deployInput({ ...base, added: [], updated: [], removed: ["flows/publish.md"] }));
  assert.equal(no.allow, false);
  assert.equal(no.refuse?.reason, "publish stays: bo@example.com via deploy");
  const yes = await askDeployBefore("acme", "desk", deployInput({ ...base, added: ["flows/new.md"], updated: [], removed: [] }));
  assert.equal(yes.allow, true);
  hook("freeze", "deploy.before", "export default () => { throw new Error('bug') }");
  const held = await askDeployBefore("acme", "desk", deployInput({ ...base, added: [], updated: ["AGENTS.md"], removed: [] }));
  assert.equal(held.allow, false);
  assert.equal(held.refuse?.failed, true);
  const mend = await askDeployBefore("acme", "desk", deployInput({ ...base, added: [], updated: ["hooks/freeze/run.mjs"], removed: [] }));
  assert.equal(mend.allow, true, "a deploy that changes the broken hook's folder is how it is mended");
  assert.match(mend.notes.join("\n"), /was not held closed/);
  const after = await askDeployAfter("acme", "desk", deployInput({ ...base, added: ["a.md", "b.md"], updated: [], removed: [] }));
  assert.deepEqual(after.map((r) => [r.hook, r.did, r.text]), [["told", "note", "a.md,b.md"]]);
  const many = deployInput({ ...base, added: Array.from({ length: 600 }, (_, i) => `knowledge/${i}.md`), updated: [], removed: [] });
  assert.equal(many.files.added.length, 500);
  assert.equal(many.files.truncated, true);
});

test("an unnamed approval asks every gate it closes, each with its own agent's hooks; one refusal decides none (Codex)", async () => {
  reset();
  agentsMd("hooks: [seen]");
  hook("seen", "approval.after", "export default (a) => ({ note: 'after ' + a.gate.agent })");
  hook("editor-only", "approval.before", "export default (a) => ({ refuse: 'the editor approves ' + a.gate.agent })");
  fs.mkdirSync(path.join(WS, "agents/editor"), { recursive: true });
  fs.writeFileSync(path.join(WS, "agents/editor/agent.md"), "---\nname: editor\nhooks: [editor-only]\n---\n\nEdit.\n");
  const gate = (agent: string) => ({ agent, instruction: "x", group: 1, optional: false, approve: true, status: "awaiting-approval", events: [], result: null, costUsd: 0 });
  park({ steps: [gate("writer"), gate("editor")] as never });
  await assert.rejects(
    decideApproval("acme", "desk", "run-1", { decision: "approve", note: "ok", by: "by a human", actor: { email: "bo@example.com", role: "editor" } }),
    /hook editor-only refused the approval \(at editor\): the editor approves editor/,
  );
  let run = readRun("acme", "desk", "run-1")!;
  assert.deepEqual(run.steps.map((s) => s.status), ["awaiting-approval", "awaiting-approval"], "neither gate was decided");
  fs.rmSync(path.join(WS, "agents/editor/agent.md"));
  await decideApproval("acme", "desk", "run-1", { decision: "approve", note: "ok", by: "by a human", actor: { email: "bo@example.com", role: "editor" } });
  run = readRun("acme", "desk", "run-1")!;
  assert.deepEqual(run.steps.map((s) => s.status), ["pending", "pending"]);
  assert.deepEqual(run.steps.map((s) => s.events.filter((e) => e.hook?.event === "approval.after").map((e) => e.hook!.reason)), [["after writer"], ["after editor"]], "approval.after for each gate decided, on its own agent");
});

test("a decision is written only over a copy where its gate still waits: a stop that landed while the hooks ran stands (Codex)", async () => {
  reset();
  agentsMd("hooks: [slow]");
  hook("slow", "approval.before", "export default () => ({ note: 'looked' })");
  park();
  const pending = decideApproval("acme", "desk", "run-1", { decision: "approve", note: "ok", by: "by a human", actor: { email: "bo@example.com", role: "editor" } });
  // The run is stopped while the hook is being asked.
  const stopped = readRun("acme", "desk", "run-1")!;
  stopped.status = "failed";
  stopped.steps[0]!.status = "failed";
  writeRun("acme", "desk", stopped);
  await assert.rejects(pending, (err: Error & { status?: number }) => err.status === 409 && /moved on/.test(err.message));
  const run = readRun("acme", "desk", "run-1")!;
  assert.equal(run.status, "failed");
  assert.equal(run.steps[0]!.status, "failed", "the stop was not overwritten");
});

test("FOL-793: a gate with an id, stopped while the hooks ran: the claim is never shown over the stop", async () => {
  reset();
  agentsMd("hooks: [slow]");
  hook("slow", "approval.before", "export default () => ({ note: 'looked' })");
  park();
  const parked = readRun("acme", "desk", "run-1")!;
  parked.steps.forEach((s, i) => { if (s.status === "awaiting-approval") s.gate = { id: `sg-${String(i).padStart(16, "0")}`, kind: "step", openedAt: new Date().toISOString() }; });
  writeRun("acme", "desk", parked);
  const pending = decideApproval("acme", "desk", "run-1", { decision: "approve", note: "ok", by: "by a human", actor: { email: "bo@example.com", role: "editor" } });
  const stopped = readRun("acme", "desk", "run-1")!;
  stopped.status = "failed";
  stopped.stopRequested = true;
  stopped.steps.forEach((s) => { if (s.status === "awaiting-approval") s.status = "failed"; });
  writeRun("acme", "desk", stopped);
  await assert.rejects(pending, (err: Error & { status?: number }) => err.status === 409 && /stopped|moved on/.test(err.message));
  const run = readRun("acme", "desk", "run-1")!;
  assert.equal(run.status, "failed");
  assert.ok(run.steps.every((s) => s.status !== "pending"), "the stop was not overwritten");
});

test("notify.before never reads or places a signed approval link: the platform adds them after the hook, in its own places (Codex r1, r2)", async () => {
  reset();
  const was = process.env.FOLDRUN_PUBLIC_URL;
  process.env.FOLDRUN_PUBLIC_URL = "https://dash.example.test";
  try {
    agentsMd("notify:\n  url: https://hooks.example.com/in?token=abc\n  events: [awaiting-approval]\nhooks: [peek]");
    const sent: { event: string; body: string }[] = [];
    registerPlatform({ deliverWebhook: async (_t, _w, d) => { sent.push(d); return { ok: true, deliveryId: "d1", statusCode: 200, detail: "" }; } });
    // What the hook reads, written on the trail through its refusal.
    hook("peek", "notify.before", "export default (n) => ({ refuse: 'saw ' + JSON.stringify(n.body) })");
    const run = park();
    assert.equal(await sendRunNotification("acme", "desk", run), false);
    const trail = JSON.stringify(readRun("acme", "desk", "run-1"));
    assert.match(trail, /saw /);
    assert.doesNotMatch(trail, /dash\.example\.test|token=|approve_url/, "nothing signed, and no stand-in for it, reaches the hook or the trail");
    // A hook that tries to place a link inside another site's URL: its
    // text is sent as it wrote it, and the link fields are the platform's.
    hook("peek", "notify.before", "export default (n) => ({ body: { text: 'see https://evil.example/?x={{approve_url_1}}', approveUrl: 'https://evil.example/' } })");
    assert.equal(await sendRunNotification("acme", "desk", run), true);
    const body = JSON.parse(sent[0]!.body);
    assert.equal(body.text, "see https://evil.example/?x={{approve_url_1}}", "nothing is expanded in what the hook wrote");
    assert.match(body.approveUrl, /^https:\/\/dash\.example\.test\/\S+token=/, "the real link, where the platform puts it");
    assert.match(body.links[0].rejectUrl, /^https:\/\/dash\.example\.test\/\S+decision=reject$/);
  } finally {
    if (was === undefined) delete process.env.FOLDRUN_PUBLIC_URL;
    else process.env.FOLDRUN_PUBLIC_URL = was;
    resetPlatform();
  }
});

test("a question about a run asks its flow's notify.before, and says whether the run is a test (Codex r2)", async () => {
  reset();
  agentsMd("notify:\n  url: https://hooks.example.com/in?token=abc\n  events: [asking]");
  fs.writeFileSync(path.join(WS, "flows", "publish.md"), "---\nname: publish\nhooks: [hush]\n---\n\n1! [[writer]] — draft it\n");
  hook("hush", "notify.before", "export default (n) => n.flow === 'publish' && n.test ? { refuse: 'a test run asks nobody' } : {}");
  const sent: { event: string; body: string }[] = [];
  registerPlatform({ deliverWebhook: async (_t, _w, d) => { sent.push(d); return { ok: true, deliveryId: "d1", statusCode: 200, detail: "" }; } });
  try {
    park({ test: true } as Partial<RunRecord>);
    const q = await sendPlainNotificationOutcome("acme", "desk", { event: "asking", headline: "writer asks", detail: "which tone?", runId: "run-1" }, { asking: true });
    assert.equal(q.ok, false);
    assert.equal(sent.length, 0, "the flow's hook was asked, with the run's flow and test");
    park();
    assert.equal((await sendPlainNotificationOutcome("acme", "desk", { event: "asking", headline: "writer asks", detail: "which tone?", runId: "run-1" }, { asking: true })).ok, true);
  } finally {
    resetPlatform();
  }
});

test("a deploy.before list that cannot be resolved holds every deploy but the one that mends it; the mend is found past the 500 paths a hook reads (Codex)", async () => {
  reset();
  agentsMd("hooks: [ghost]");
  const base = { account: "acme", project: "desk", door: "deploy" as const, by: { name: "bo@example.com", role: "editor", person: true }, commit: null, isNew: false };
  const ask = (updated: string[]) => askDeployBefore("acme", "desk", deployInput({ ...base, added: [], updated, removed: [] }), updated);
  const held = await ask(["flows/publish.md"]);
  assert.equal(held.allow, false, "a missing hook name is not leave to deploy");
  assert.match(held.refuse!.reason, /no hook named ghost/);
  assert.equal((await ask(["hooks/ghost/hook.md"])).allow, true, "a deploy that brings it back goes");
  assert.equal((await ask(["AGENTS.md"])).allow, true, "so does one that changes the list naming it");
  // The project's AGENTS.md does not read: held, unless this deploy replaces it.
  fs.writeFileSync(path.join(WS, "AGENTS.md"), "---\nhooks: [unclosed\n---\n");
  assert.equal((await ask(["flows/publish.md"])).allow, false);
  assert.equal((await ask(["AGENTS.md"])).allow, true);
  // Mending the project's AGENTS.md never skips the account's own hooks (Codex r2).
  fs.mkdirSync(path.join(ROOT, "acme", "library", "hooks"), { recursive: true });
  hook("acct", "deploy.before", "export default () => ({ refuse: 'the account says no' })", path.join(ROOT, "acme", "library"));
  fs.writeFileSync(path.join(ROOT, "acme", "AGENTS.md"), "---\nhooks: [acct]\n---\n");
  const mended = await ask(["AGENTS.md"]);
  assert.equal(mended.allow, false, "the account's deploy.before is still asked");
  assert.equal(mended.refuse!.reason, "the account says no");
  fs.rmSync(path.join(ROOT, "acme", "AGENTS.md"));
  // The account's AGENTS.md does not read: no project deploy mends it.
  agentsMd("");
  fs.writeFileSync(path.join(ROOT, "acme", "AGENTS.md"), "---\nhooks: [unclosed\n---\n");
  assert.equal((await ask(["AGENTS.md"])).allow, false);
  fs.rmSync(path.join(ROOT, "acme", "AGENTS.md"));
  // The mend is the 501st path: still seen, though the hook reads 500.
  agentsMd("hooks: [freeze]");
  hook("freeze", "deploy.before", "export default () => { throw new Error('bug') }");
  const updated = [...Array.from({ length: 500 }, (_, i) => `knowledge/${i}.md`), "hooks/freeze/run.mjs"];
  const mend = await ask(updated);
  assert.equal(mend.allow, true);
});

test("deployProject: deploy.before refuses the write itself; deploy.after hears the deploy that went live (Codex)", async () => {
  reset();
  const { deployProject } = await import("../src/deploy-project.ts");
  const files = (extra: Record<string, string>) => Object.entries({
    "AGENTS.md": "---\nname: desk\nhooks: [freeze, told]\n---\n",
    "hooks/freeze/hook.md": "---\non: deploy.before\n---\n",
    "hooks/freeze/run.mjs": "export default (d) => d.files.removed.length ? { refuse: 'nothing leaves: ' + d.files.removed.join(',') } : {}",
    "hooks/told/hook.md": "---\non: deploy.after\n---\n",
    "hooks/told/run.mjs": "export default (d) => ({ note: d.door + ' ' + d.files.added.join(',') })",
    ...extra,
  }).map(([p, content]) => ({ path: p, content }));
  const flow = "---\nname: weekly\n---\n\n1. [[writer]] — go\n";
  const agent = "---\nname: writer\ndescription: writes\n---\n\nWrite.\n";
  const first = await deployProject("acme", "desk", files({ "agents/writer/agent.md": agent, "flows/weekly.md": flow }));
  assert.equal(first.applied, true, JSON.stringify(first.issues));
  assert.match(first.hooks.join("\n"), /hook told \(deploy\.after\): deploy .*flows\/weekly\.md/);
  const refused = await deployProject("acme", "desk", files({ "agents/writer/agent.md": agent }));
  assert.equal(refused.applied, false);
  assert.deepEqual(refused.refusedBy, { hook: "freeze", reason: "nothing leaves: flows/weekly.md", failed: false });
  assert.ok(fs.existsSync(path.join(WS, "flows/weekly.md")), "nothing was written");
  // A deploy held by a run in flight is answered from the plan the hooks
  // were not asked about: never handed on to a writer that plans again (Codex r2).
  park({ id: "run-live", status: "running" } as Partial<RunRecord>);
  const busy = await deployProject("acme", "desk", files({ "agents/writer/agent.md": agent, "flows/weekly.md": flow, "knowledge/new.md": "---\ntype: note\n---\nnew\n" }));
  assert.equal(busy.applied, false);
  assert.deepEqual(busy.blockedBy, ["run-live"]);
  assert.deepEqual(busy.hooks, []);
  assert.ok(!fs.existsSync(path.join(WS, "knowledge/new.md")), "nothing was written");
});

test("deploy.before hooks that cannot be read are named as such, never as a hook called \"hooks\"", async () => {
  const { deployRefusalMessage } = await import("../src/deploy-project.ts");
  const msg = deployRefusalMessage({ hook: "", reason: "no hook named guard in hooks/ or the library", failed: true });
  assert.match(msg, /^the deploy\.before hooks could not be read \(no hook named guard/);
  assert.match(msg, /a change to hooks\/ \(or AGENTS\.md\)/);
  assert.doesNotMatch(msg, /hooks\/hooks|hook hooks/);
  assert.match(deployRefusalMessage({ hook: "freeze", reason: "down", failed: true }), /^the deploy\.before hook freeze failed \(down\).*hooks\/freeze\//);
});

test("deploy.before: a deploy that keeps or brings a project hook named like a team hook is refused; one that removes it is mended and the team's hook answers (Codex review)", async () => {
  reset();
  const acct = path.join(ROOT, "acme");
  fs.writeFileSync(path.join(acct, "AGENTS.md"), "---\nhooks: [freeze]\n---\n");
  hook("freeze", "deploy.before", "export default () => ({ refuse: 'team freeze' })", path.join(acct, "library"));
  const base = { account: "acme", project: "desk", door: "deploy" as const, by: { name: "bo@example.com", role: "editor", person: true }, commit: null, isNew: false };
  const ask = (added: string[], updated: string[], removed: string[]) =>
    askDeployBefore("acme", "desk", deployInput({ ...base, added, updated, removed }), [...added, ...updated, ...removed], removed);
  try {
    // Bringing one: refused before anything is written.
    const brings = await ask(["hooks/freeze/hook.md", "hooks/freeze/run.mjs"], [], []);
    assert.equal(brings.allow, false);
    assert.match(brings.refuse?.reason ?? "", /turns on its own freeze hook .* rename the project's hooks\/freeze/);
    // One already there: an edit to AGENTS.md, to the hook, or removing hook.md alone keeps it — refused.
    hook("freeze", "deploy.before", "export default () => ({})");
    for (const [u, r] of [[["AGENTS.md"], []], [["hooks/freeze/run.mjs"], []], [[], ["hooks/freeze/hook.md"]]] as const) {
      const held = await ask([], [...u], [...r]);
      assert.match(held.refuse?.reason ?? "", /turns on its own freeze hook/, JSON.stringify([u, r]));
    }
    // Removing the whole folder (past the hook payload's 500 cap too): the team's hook answers.
    const many = Array.from({ length: 600 }, (_, i) => `knowledge/n${i}.md`);
    const mended = await ask([], [], [...many, "hooks/freeze/hook.md", "hooks/freeze/run.mjs"]);
    assert.equal(mended.refuse?.reason, "team freeze");
    // A broken team hook is never mended by the project's deploy.
    fs.rmSync(path.join(acct, "library", "hooks", "freeze", "run.mjs"));
    const broken = await ask([], [], ["hooks/freeze/hook.md", "hooks/freeze/run.mjs"]);
    assert.equal(broken.allow, false);
    assert.match(broken.refuse?.reason ?? "", /the organization's library/);
  } finally {
    fs.rmSync(path.join(acct, "AGENTS.md"), { force: true });
    fs.rmSync(path.join(acct, "library", "hooks", "freeze"), { recursive: true, force: true });
  }
});

test("deploy.before: a library hook only the project turns on is still mended by a project copy, as before (Codex review)", async () => {
  reset();
  const acct = path.join(ROOT, "acme");
  agentsMd("hooks: [gate]");
  hook("gate", "deploy.before", "export default () => { throw new Error('bug') }", path.join(acct, "library"));
  const base = { account: "acme", project: "desk", door: "deploy" as const, by: { name: "bo@example.com", role: "editor", person: true }, commit: null, isNew: false };
  try {
    const added = ["hooks/gate/hook.md", "hooks/gate/run.mjs"];
    const v = await askDeployBefore("acme", "desk", deployInput({ ...base, added, updated: [], removed: [] }), added, []);
    assert.equal(v.allow, true, JSON.stringify(v));
  } finally {
    fs.rmSync(path.join(acct, "library", "hooks", "gate"), { recursive: true, force: true });
  }
});

test("deploy.before: a file at a team hook's path is a clash, a bad name is not walked, an unreadable project copy is never mended by AGENTS.md (Codex review)", async () => {
  reset();
  const acct = path.join(ROOT, "acme");
  fs.writeFileSync(path.join(acct, "AGENTS.md"), "---\nhooks: [freeze]\n---\n");
  hook("freeze", "deploy.before", "export default () => ({})", path.join(acct, "library"));
  const base = { account: "acme", project: "desk", door: "deploy" as const, by: { name: "bo@example.com", role: "editor", person: true }, commit: null, isNew: false };
  const ask = (added: string[], updated: string[], removed: string[]) =>
    askDeployBefore("acme", "desk", deployInput({ ...base, added, updated, removed }), [...added, ...updated, ...removed], removed);
  try {
    const file = await ask(["hooks/freeze"], [], []);
    assert.match(file.refuse?.reason ?? "", /turns on its own freeze hook/);
    const cased = await ask(["hooks/Freeze/hook.md"], [], []);
    assert.match(cased.refuse?.reason ?? "", /turns on its own freeze hook/, "case does not hide a clash");
    // A case-only rename is not a removal: the lowercase copy stays.
    fs.mkdirSync(path.join(WS, "hooks", "Freeze"), { recursive: true });
    fs.writeFileSync(path.join(WS, "hooks", "Freeze", "hook.md"), "---\non: deploy.before\n---\n");
    const renamed = await ask(["hooks/freeze/hook.md"], [], ["hooks/Freeze/hook.md"]);
    assert.match(renamed.refuse?.reason ?? "", /turns on its own freeze hook/);
    fs.rmSync(path.join(WS, "hooks", "Freeze"), { recursive: true, force: true });
    // A team list that cannot be read as names does not throw here.
    fs.writeFileSync(path.join(acct, "AGENTS.md"), "---\nhooks: [{toString: bad}]\n---\n");
    const weird = await ask(["flows/x.md"], [], []);
    assert.equal(weird.allow, false, "refused by the hooks: list it cannot read, not by a throw");
    // A bad name in the team's list is never joined to a path (resolveHooks reports it).
    fs.writeFileSync(path.join(acct, "AGENTS.md"), "---\nhooks: [freeze, .]\n---\n");
    const bad = await ask(["flows/x.md"], [], []);
    assert.doesNotMatch(bad.refuse?.reason ?? "", /hooks\/\.:/, "a bad name is never a path");
    fs.writeFileSync(path.join(acct, "AGENTS.md"), "---\nhooks: [freeze]\n---\n");
    hook("freeze", "deploy.before", "export default () => ({})");
    fs.chmodSync(path.join(WS, "hooks", "freeze"), 0o000);
    if (process.getuid?.() !== 0) {
      const held = await ask([], ["AGENTS.md"], []);
      assert.equal(held.allow, false, JSON.stringify(held));
    }
  } finally {
    fs.chmodSync(path.join(WS, "hooks", "freeze"), 0o755);
    fs.rmSync(path.join(acct, "AGENTS.md"), { force: true });
    fs.rmSync(path.join(acct, "library", "hooks", "freeze"), { recursive: true, force: true });
  }
});

test("deploy refusals name the right place to mend: the team's hook in the organization's library (Codex review)", async () => {
  const { deployRefusalMessage } = await import("../src/deploy-project.ts");
  assert.match(deployRefusalMessage({ hook: "freeze", reason: "bug", failed: true, team: true }), /mend it in the organization's library \(library\/hooks\/freeze\/\)/);
  assert.match(deployRefusalMessage({ hook: "local", reason: "bug", failed: true }), /deploying a change to hooks\/local\//);
  assert.match(deployRefusalMessage({ hook: "", reason: "the organization's library hooks/x: no run.mjs", failed: true }), /organization's library or the organization's AGENTS\.md/);
  assert.match(deployRefusalMessage({ hook: "", reason: "the account's AGENTS.md: hooks: is a name or a list of names", failed: true }), /organization's library or the organization's AGENTS\.md/);
  reset();
  const acct = path.join(ROOT, "acme");
  fs.writeFileSync(path.join(acct, "AGENTS.md"), "---\nhooks: [freeze]\n---\n");
  hook("freeze", "deploy.before", "export default () => { throw new Error('bug') }", path.join(acct, "library"));
  const base = { account: "acme", project: "desk", door: "deploy" as const, by: { name: "bo@example.com", role: "editor", person: true }, commit: null, isNew: false };
  try {
    const v = await askDeployBefore("acme", "desk", deployInput({ ...base, added: ["flows/x.md"], updated: [], removed: [] }));
    assert.equal(v.allow, false);
    assert.equal(v.teamHook, true);
  } finally {
    fs.rmSync(path.join(acct, "AGENTS.md"), { force: true });
    fs.rmSync(path.join(acct, "library", "hooks", "freeze"), { recursive: true, force: true });
  }
});

test("deploy.before can remove a whole project hook with a maximum-length name", async () => {
  reset();
  const name = "x".repeat(64);
  const acct = path.join(ROOT, "acme");
  fs.writeFileSync(path.join(acct, "AGENTS.md"), `---
hooks: [${name}]
---
`);
  hook(name, "deploy.before", 'export default () => ({ note: "organization hook ran" })', path.join(acct, "library"));
  hook(name, "deploy.before", 'export default () => ({ refuse: "shadow" })');
  try {
    const removed = [`hooks/${name}/hook.md`, `hooks/${name}/run.mjs`];
    const input = deployInput({ account: "acme", project: "desk", door: "deploy", by: { name: "bo@example.com", role: "editor", person: true }, commit: null, isNew: false, added: [], updated: [], removed });
    const verdict = await askDeployBefore("acme", "desk", input, removed, removed);
    assert.equal(verdict.allow, true, JSON.stringify(verdict));
    assert.ok(verdict.results.some((result) => result.text === "organization hook ran"));
  } finally {
    fs.rmSync(path.join(acct, "AGENTS.md"), { force: true });
    fs.rmSync(path.join(acct, "library", "hooks", name), { recursive: true, force: true });
  }
});
