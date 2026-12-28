// FOL-667: the runner's side of a run: step — sandbox only, no model credential, never re-run by itself.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseDriverLine, type RunInContainerArgs, type ContainerStepOutcome } from "../src/run-container.ts";
import { startFlowRun, waitForRun, commandExitedZero, actedThenFailedCheck, commandRetrySafe, commandAttemptFrom, commandEndUnknown, commandRescueSafe } from "../src/runner.ts";
import { registerPlatform, platform } from "../src/platform.ts";
import { parseFlow, type FlowStep } from "../src/store.ts";

type Fake = (args: RunInContainerArgs) => Promise<ContainerStepOutcome>;

async function withWs(iso: string | undefined, fake: Fake | null, files: Record<string, string>, body: () => Promise<void>, noCommands = false) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-cmdrun-"));
  const prev = { data: process.env.FOLDRUN_DATA, iso: process.env.FOLDRUN_RUN_ISOLATION };
  process.env.FOLDRUN_DATA = root;
  if (iso) process.env.FOLDRUN_RUN_ISOLATION = iso;
  else delete process.env.FOLDRUN_RUN_ISOLATION;
  const prevIso = platform.isolation;
  const prevRuns = platform.runsCommands;
  if (fake) registerPlatform({ isolation: { fake }, runsCommands: (k: string) => k === "fake" && !noCommands });
  try {
    const ws = path.join(root, "acme/workspaces/desk");
    fs.mkdirSync(path.join(ws, "runs"), { recursive: true });
    fs.writeFileSync(path.join(ws, "AGENTS.md"), "---\nname: desk\n---\n");
    for (const [rel, text] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(ws, rel)), { recursive: true });
      fs.writeFileSync(path.join(ws, rel), text);
    }
    await body();
  } finally {
    registerPlatform({ isolation: prevIso, runsCommands: prevRuns });
    for (const [k, v] of [["FOLDRUN_DATA", prev.data], ["FOLDRUN_RUN_ISOLATION", prev.iso]] as const) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    fs.rmSync(root, { recursive: true, force: true });
  }
}

const AGENT = { "agents/builder/agent.md": "---\nname: builder\ndescription: builds\ntools: [code]\n---\n\nBuild.\n" };
const step = (extra: Partial<FlowStep> = {}): FlowStep => ({ agent: "builder", instruction: "build it", group: 1, optional: false, run: "npm test", ...extra });
const ok = (result: string): ContainerStepOutcome => ({ status: "completed", result, costUsd: 0, usage: null, timing: { sandboxMs: 1, firstOutputMs: null, totalMs: 10 } } as ContainerStepOutcome);

test("in this process (no sandbox) a command step is refused, nothing runs", async () => {
  await withWs(undefined, null, AGENT, async () => {
    const run = startFlowRun("acme", "desk", [step()], "f");
    const { run: done } = await waitForRun("acme", "desk", run.id, 20_000);
    assert.equal(done?.status, "failed");
    const s = done!.steps[0]!;
    assert.ok(s.events.some((e) => e.type === "error" && /^run: a run: line runs only in an isolated sandbox/.test(e.text)), JSON.stringify(s.events));
  });
});

test("in a sandbox: the command, its stdin and files go in; no model key or translator; no model line", async () => {
  const inputs: RunInContainerArgs[] = [];
  const fake: Fake = async (args) => {
    inputs.push(args);
    if (inputs.length === 2) {
      args.emit("info", "run: npm test", { commandStarted: true });
      args.emit("info", "run: the command exited 0", { exitCode: 0 });
    }
    return inputs.length === 1 ? ({ ...ok("[1,2]"), data: [1, 2] } as ContainerStepOutcome) : ok("tested");
  };
  await withWs("fake", fake, AGENT, async () => {
    const run = startFlowRun("acme", "desk", [
      { agent: "builder", instruction: "list", group: 1, optional: false, output: "json" },
      step({ group: 2 }),
    ], "f");
    const { run: done } = await waitForRun("acme", "desk", run.id, 20_000);
    assert.equal(inputs.length, 2, JSON.stringify(done?.steps.map((s) => s.events)));
    const a = inputs[1]!;
    assert.equal(a.input.command, "npm test");
    assert.equal(a.input.translator ?? null, null);
    assert.equal(a.input.commandStdin, "[1,2]");
    assert.match(a.input.commandFiles?.previous ?? "", /\[1,2\]/);
    assert.ok(!Object.keys(a.env).some((k) => /^ANTHROPIC_(API_KEY|AUTH_TOKEN)$|^CLAUDE_CODE_OAUTH_TOKEN$/.test(k)), Object.keys(a.env).join(","));
    assert.deepEqual(a.input.mcpServers, {});
    assert.deepEqual(a.input.apis, []);
    assert.equal(a.input.second, undefined);
    assert.equal(done?.status, "completed");
  });
});

test("a command step is no colleague: a message to it would never be read", async () => {
  const told: unknown[] = [];
  const fake: Fake = async ({ input, emit }) => {
    if (input.command === undefined) {
      told.push(input.peers?.siblings.map((p) => `${p.agent}#${p.step}`));
      return ok("done");
    }
    emit("info", "run: npm test", { commandStarted: true });
    emit("info", "run: the command exited 0", { exitCode: 0 });
    return ok("tested");
  };
  const files = { ...AGENT, "agents/writer/agent.md": "---\nname: writer\ndescription: writes\ntools: [peers]\n---\n\nWrite.\n" };
  await withWs("fake", fake, files, async () => {
    const run = startFlowRun("acme", "desk", [step({ agent: "writer", run: undefined }), step({ agent: "writer", run: undefined, instruction: "two" }), step()], "f");
    const { run: done } = await waitForRun("acme", "desk", run.id, 20_000);
    assert.equal(done?.status, "completed", JSON.stringify(done?.steps.map((s) => s.events)));
    assert.deepEqual(told.sort(), [["writer#0"], ["writer#1"]]);
  });
});

test("Existing case and when rules find the last result across a silent command", async () => {
  const fake: Fake = async ({ input, emit }) => {
    if (input.command === "true") {
      emit("info", "run: true", { commandStarted: true });
      emit("info", "run: the command exited 0", { exitCode: 0 });
      return { ...ok(""), result: null };
    }
    return ok(input.prompt.startsWith("classify") ? "READY" : "branch ran");
  };
  await withWs("fake", fake, AGENT, async () => {
    const raw = "1. [[builder]] — classify\n2. [[builder]]\n   run: true\n"
      + "3. [[builder]]\n   case: READY\n3. [[builder]]\n   else:\n3. [[builder]]\n   when: READY\n";
    const run = startFlowRun("acme", "desk", parseFlow("f.md", raw).steps, "f");
    const { run: done } = await waitForRun("acme", "desk", run.id, 20_000);
    assert.equal(done?.status, "completed");
    assert.equal(done.steps[0].result, "READY");
    assert.ok(!done.steps[1].result, "the command ran silently");
    assert.equal(done.steps[2].status, "completed");
    assert.equal(done.steps[3].status, "skipped");
    assert.equal(done.steps[4].status, "completed");
  });
});

test("Command previous files keep full parallel results", async () => {
  const long = "L".repeat(40_000) + " end of the first answer";
  const short = "second answer";
  let previous: string | undefined;
  const fake: Fake = async ({ input, emit }) => {
    if (input.prompt.startsWith("first answer")) return ok(long);
    if (input.prompt.startsWith("second answer")) return ok(short);
    previous = input.commandFiles?.previous;
    emit("info", "run: npm test", { commandStarted: true });
    emit("info", "run: the command exited 0", { exitCode: 0 });
    return ok("tested");
  };
  await withWs("fake", fake, AGENT, async () => {
    const run = startFlowRun("acme", "desk", [
      step({ run: undefined, instruction: "first answer" }),
      step({ run: undefined, instruction: "second answer" }),
      step({ group: 2 }),
    ], "f");
    const { run: done } = await waitForRun("acme", "desk", run.id, 20_000);
    assert.equal(done?.status, "completed", JSON.stringify(done?.steps.map((s) => s.events.filter((e) => e.type === "error"))));
    assert.equal(previous, `## Result from builder\n\n${long}\n\n## Result from builder\n\n${short}`);
  });
});

test("a command whose stderr reads like a dropped connection is not run again by itself", async () => {
  let n = 0;
  const fake: Fake = async (args) => {
    n++;
    args.emit("info", "run: npm test", { commandStarted: true });
    args.emit("error", "run: the command exited 1 — Error: connect ECONNREFUSED Connection refused; API Error: 529 overloaded", { exitCode: 1 });
    return { status: "failed", result: null, costUsd: 0, usage: null, timing: { sandboxMs: 1, firstOutputMs: null, totalMs: 10 } } as ContainerStepOutcome;
  };
  await withWs("fake", fake, AGENT, async () => {
    const run = startFlowRun("acme", "desk", [step()], "f");
    const { run: done } = await waitForRun("acme", "desk", run.id, 30_000);
    assert.equal(done?.status, "failed");
    assert.equal(n, 1, "one go");
    const s = done!.steps[0]!;
    assert.ok(s.events.some((e) => e.commandStarted === true));
    assert.ok(s.events.some((e) => e.exitCode === 1));
  });
});

test("the container decoder keeps the command's marks and nothing else", () => {
  const p = parseDriverLine(JSON.stringify({ e: "event", type: "error", text: "x", commandStarted: true, exitCode: 2, exitSignal: "SIGTERM" }));
  assert.ok(p && p.e === "event");
  assert.equal((p as { commandStarted?: true }).commandStarted, true);
  assert.equal((p as { exitCode?: number }).exitCode, 2);
  assert.equal((p as { exitSignal?: string }).exitSignal, "SIGTERM");
  const bad = parseDriverLine(JSON.stringify({ e: "event", type: "info", text: "x", commandStarted: "yes", exitCode: 1.5, exitSignal: "rm -rf" }));
  assert.equal((bad as { commandStarted?: unknown }).commandStarted, undefined);
  assert.equal((bad as { exitCode?: unknown }).exitCode, undefined);
  assert.equal((bad as { exitSignal?: unknown }).exitSignal, undefined);
});

test("an executor that says completed without an exit code from the command has not passed the step", async () => {
  const fake: Fake = async () => ok("I did it");
  await withWs("fake", fake, AGENT, async () => {
    const run = startFlowRun("acme", "desk", [step()], "f");
    const { run: done } = await waitForRun("acme", "desk", run.id, 20_000);
    assert.equal(done?.status, "failed");
    assert.ok(done!.steps[0]!.events.some((e) => /finished without running the command/.test(e.text)));
  });
});

test("an empty run: or a turn limit beside it is refused at run time too, never a model turn", async () => {
  let called = 0;
  const fake: Fake = async () => (called++, ok("x"));
  await withWs("fake", fake, AGENT, async () => {
    for (const extra of [{ run: "" }, { maxTurns: 3 }]) {
      const run = startFlowRun("acme", "desk", [step(extra)], "f");
      const { run: done } = await waitForRun("acme", "desk", run.id, 20_000);
      assert.equal(done?.status, "failed", JSON.stringify(extra));
      assert.ok(done!.steps[0]!.events.some((e) => e.type === "error" && /^run: /.test(e.text)), JSON.stringify(done!.steps[0]!.events));
    }
    assert.equal(called, 0, "no sandbox, no model");
  });
});

test("an executor that does not say it runs commands is never sent a command step", async () => {
  let called = 0;
  const fake: Fake = async () => (called++, ok("x"));
  await withWs("fake", fake, AGENT, async () => {
    const run = startFlowRun("acme", "desk", [step()], "f");
    const { run: done } = await waitForRun("acme", "desk", run.id, 20_000);
    assert.equal(done?.status, "failed");
    assert.equal(called, 0);
    assert.ok(done!.steps[0]!.events.some((e) => /does not say it runs commands/.test(e.text)));
  }, true);
});

test("the exit and the acted check read from the command's own start line (a re-attached driver's record)", () => {
  const events = [
    { type: "info", text: "run: deploy", commandStarted: true as const },
    { type: "info", text: "run: the command exited 0", exitCode: 0 },
    { type: "info", text: "driver changed mid-run — re-attaching" },
    { type: "error", text: "verify `test -s x` → failed", check: true },
  ];
  assert.equal(commandExitedZero(events), true);
  assert.equal(commandExitedZero([{ commandStarted: true }, { exitCode: 1 }]), false);
  assert.equal(commandExitedZero([{ exitCode: 0 }]), false, "no start line, no proof");
  assert.equal(actedThenFailedCheck(events), true);
});

test("retry: runs a command again only after a known failed exit, never after an unknown end", () => {
  const started = { text: "run: x", commandStarted: true as const };
  assert.equal(commandRetrySafe([]), false, "no start line is not proof it never ran (a stalled log)");
  assert.equal(commandRetrySafe([started, { exitCode: 2 }]), true, "known non-zero");
  assert.equal(commandRetrySafe([started, { exitCode: null, exitSignal: "SIGTERM" }]), true, "known signal (its timeout)");
  assert.equal(commandRetrySafe([started]), false, "no end came back");
  assert.equal(commandRetrySafe([started, { exitCode: 0 }]), false, "exit 0, failed after");
  assert.equal(commandRetrySafe([{ text: "driver changed mid-run — re-attaching" }]), false, "re-attached: the start may be off this record");
});

test("the attempt boundary is the launch's own mark, so an earlier cycle's exit 0 is not this one's", () => {
  const events = [{ commandStarted: true as const }, { exitCode: 0 }, { text: "loop: again" }] as { commandStarted?: true; exitCode?: number }[];
  const from = commandAttemptFrom({ tryEventsFrom: 2, events: events as never }, 3);
  assert.equal(from, 2);
  assert.equal(commandExitedZero(events.slice(from)), false);
  assert.equal(commandAttemptFrom({ tryEventsFrom: 99, events: events as never }, 3), 3, "a mark past the record is ignored");
});

test("a command step gets only the secrets its agent declares, never a tool's", async () => {
  const seen: RunInContainerArgs[] = [];
  const fake: Fake = async (args) => {
    seen.push(args);
    args.emit("info", "run: npm test", { commandStarted: true });
    args.emit("info", "run: the command exited 0", { exitCode: 0 });
    return ok("ok");
  };
  const files = {
    "agents/builder/agent.md": "---\nname: builder\ndescription: builds\ntools: [code]\nsecrets: [OWN_TOKEN]\napis: [{name: crm, base: 'https://crm.example.com', headers: {authorization: 'Bearer ${CRM_KEY}'}}]\n---\n\nBuild.\n",
  };
  await withWs("fake", fake, files, async () => {
    const { setSecret } = await import("../src/secrets.ts");
    setSecret("acme", "OWN_TOKEN", "own-value-123456");
    setSecret("acme", "CRM_KEY", "crm-value-123456");
    const run = startFlowRun("acme", "desk", [step()], "f");
    const { run: done } = await waitForRun("acme", "desk", run.id, 20_000);
    assert.equal(done?.status, "completed", JSON.stringify(done?.steps[0]?.events.map((e) => e.text)));
    const env = seen[0]!.env;
    assert.ok(Object.values(env).some((v) => v === "own-value-123456"), "its own secret is there");
    assert.ok(!Object.values(env).some((v) => typeof v === "string" && v.includes("crm-value-123456")), "the tool's key is not");
    assert.ok(!Object.keys(env).includes("CRM_KEY"));
  });
});

test("plan mode or disallowedTools: [Bash] — the command step is refused before anything is sent", async () => {
  let called = 0;
  const fake: Fake = async () => (called++, ok("x"));
  for (const extra of ["permissionMode: plan", "disallowedTools: [Bash]"]) {
    const files = { "agents/builder/agent.md": `---\nname: builder\ndescription: builds\ntools: [code]\n${extra}\n---\n\nBuild.\n` };
    await withWs("fake", fake, files, async () => {
      const run = startFlowRun("acme", "desk", [step()], "f");
      const { run: done } = await waitForRun("acme", "desk", run.id, 20_000);
      assert.equal(done?.status, "failed", extra);
      assert.ok(done!.steps[0]!.events.some((e) => /may not use Bash/.test(e.text)), JSON.stringify(done!.steps[0]!.events.map((e) => e.text)));
    });
  }
  assert.equal(called, 0);
});

test("a command step's input names no tools but Bash, and no scripts", async () => {
  const seen: RunInContainerArgs[] = [];
  const fake: Fake = async (args) => {
    seen.push(args);
    args.emit("info", "run: npm test", { commandStarted: true });
    args.emit("info", "run: the command exited 0", { exitCode: 0 });
    return ok("ok");
  };
  const files = { "agents/builder/agent.md": "---\nname: builder\ndescription: builds\ntools: [code, web]\n---\n\nBuild.\n" };
  await withWs("fake", fake, files, async () => {
    const run = startFlowRun("acme", "desk", [step()], "f");
    await waitForRun("acme", "desk", run.id, 20_000);
    assert.deepEqual(seen[0]!.input.allowed, ["Bash"]);
    assert.deepEqual(seen[0]!.input.scripts, []);
    assert.equal(seen[0]!.env.FOLDRUN_STEP_MEMORY_BYTES, undefined, "the command does not get the agent's browser");
  });
});

test("a command whose end never came back is not handed to on-fail: — the rescuer could do it again", async () => {
  assert.equal(commandEndUnknown([{ commandStarted: true }]), true);
  assert.equal(commandEndUnknown([{ commandStarted: true }, { exitCode: 3 }]), false);
  assert.equal(commandEndUnknown([{ text: "run: the executor finished without running the command (no exit code came back) — not counted as passed" }]), true);
  assert.equal(commandEndUnknown([{ text: "run: this agent may not use Bash" }]), false);
  const ran: string[] = [];
  const fake: Fake = async (args) => {
    ran.push(args.input.agentRel);
    if (args.input.command) args.emit("info", "run: publish", { commandStarted: true });
    return ok("done");
  };
  const files = { ...AGENT, "agents/fixer/agent.md": "---\nname: fixer\ndescription: fixes\n---\n\nFix.\n" };
  await withWs("fake", fake, files, async () => {
    const run = startFlowRun("acme", "desk", [step({ onFail: "fixer" })], "f");
    const { run: done } = await waitForRun("acme", "desk", run.id, 20_000);
    assert.equal(done?.status, "failed");
    assert.deepEqual(ran, ["agents/builder"], "the rescuer never ran");
    assert.ok(done!.steps[0]!.events.some((e) => /not handing to \[\[fixer\]\]/.test(e.text)), JSON.stringify(done!.steps[0]!.events.map((e) => e.text)));
  });
});

test("on-fail: takes a command step only on proof it failed or never started, in this attempt", () => {
  const start = { text: "run: publish", commandStarted: true as const };
  assert.equal(commandRescueSafe([start, { exitCode: 1 }]), true, "started, failed");
  assert.equal(commandRescueSafe([{ text: "run: this agent may not use Bash (…) — the command did not run", commandNotRun: true }]), true, "never started");
  assert.equal(commandRescueSafe([{ text: "run: x — the command did not run" }, { exitCode: 0 }]), false, "the same words printed by the command prove nothing");
  assert.equal(commandRescueSafe([start]), false, "no end");
  assert.equal(commandRescueSafe([]), false, "nothing on record (a pod that vanished)");
  assert.equal(commandRescueSafe([start, { exitCode: 0 }, { text: "verify failed" }]), false, "exit 0, failed after");
  // attempt 1 failed before publishing; attempt 2 has only a missing-exit error: its own slice decides
  const events = [start, { exitCode: 2 }, { text: "run: the executor finished without running the command" }];
  assert.equal(commandRescueSafe(events.slice(commandAttemptFrom({ tryEventsFrom: 2, events: events as never }, events.length))), false);
  assert.equal(commandRescueSafe(events.slice(commandAttemptFrom({ events: events as never } as never, events.length))), false, "no launch mark: nothing is this attempt's");
});

test("a command step's network is not widened by a tool it does not get (an MCP server's host)", async () => {
  const grants: { network?: { hosts: string[] } }[] = [];
  const prevEgress = platform.egress;
  registerPlatform({ egress: { ...(prevEgress ?? {}), lease: async (a: { grant: { network?: { hosts: string[] } } }) => (grants.push(a.grant), null) } as never });
  const fake: Fake = async (args) => {
    args.emit("info", "run: npm test", { commandStarted: true });
    args.emit("info", "run: the command exited 0", { exitCode: 0 });
    return ok("ok");
  };
  const files = {
    "agents/builder/agent.md": '---\nname: builder\ndescription: builds\ntools: [code]\nnetwork: [api.mine.example]\nmcpServers: { crm: { url: "https://mcp.crm.example/mcp" } }\n---\n\nBuild.\n',
  };
  try {
    await withWs("fake", fake, files, async () => {
      const run = startFlowRun("acme", "desk", [step()], "f");
      await waitForRun("acme", "desk", run.id, 20_000);
    });
  } finally {
    registerPlatform({ egress: prevEgress });
  }
  assert.ok(grants.length > 0, "a lease was asked for");
  const hosts = grants[0]!.network?.hosts ?? [];
  assert.ok(!hosts.includes("mcp.crm.example"), JSON.stringify(hosts));
  assert.ok(hosts.includes("api.mine.example"), "what the agent declares stays: " + JSON.stringify(hosts));
});

test("a command step refused before it ran is not retried: the refusal holds on every attempt", async () => {
  let called = 0;
  const fake: Fake = async () => (called++, ok("x"));
  const files = { "agents/builder/agent.md": "---\nname: builder\ndescription: builds\ntools: [code]\npermissionMode: plan\n---\n\nBuild.\n" };
  await withWs("fake", fake, files, async () => {
    const run = startFlowRun("acme", "desk", [step({ retry: 2 })], "f");
    const { run: done } = await waitForRun("acme", "desk", run.id, 20_000);
    const ev = done!.steps[0]!.events.map((e) => e.text);
    assert.equal(ev.filter((t) => /may not use Bash/.test(t)).length, 1, JSON.stringify(ev));
    assert.ok(ev.some((t) => /not retried — it was refused before it ran/.test(t)), JSON.stringify(ev));
  });
  assert.equal(called, 0);
});

test("a command step with ask: is refused at once, never parked for an answer nothing reads", async () => {
  let called = 0;
  const fake: Fake = async () => (called++, ok("x"));
  await withWs("fake", fake, AGENT, async () => {
    const run = startFlowRun("acme", "desk", [step({ ask: "which branch?" })], "f");
    const { run: done } = await waitForRun("acme", "desk", run.id, 20_000);
    assert.equal(done?.status, "failed");
    const ev = done!.steps[0]!.events.map((e) => e.text);
    assert.ok(!ev.some((t) => /waiting for an answer/.test(t)), JSON.stringify(ev));
    assert.ok(ev.some((t) => /ask:.*the command did not run/.test(t)), JSON.stringify(ev));
  });
  assert.equal(called, 0);
});

test("a command step with ask: and approve: is refused at the gate: it never parks and never starts (Codex final review)", async () => {
  let called = 0;
  const fake: Fake = async () => (called++, ok("x"));
  await withWs("fake", fake, AGENT, async () => {
    for (const ask of ["which branch?", ""]) {
      const run = startFlowRun("acme", "desk", [step({ ask, approve: true })], "f");
      const { run: done } = await waitForRun("acme", "desk", run.id, 20_000);
      assert.equal(done?.status, "failed", `ask: ${JSON.stringify(ask)}`);
      const ev = done!.steps[0]!.events.map((e) => e.text);
      assert.ok(!ev.some((t) => /waiting for/.test(t)), JSON.stringify(ev));
      assert.ok(ev.some((t) => /ask:.*the command did not run/.test(t)), JSON.stringify(ev));
      // Never started: no start time, no credential asked for, not even the step's clock line.
      const st = done!.steps[0]! as unknown as Record<string, unknown>;
      assert.equal(st.startedAt, undefined, "the step never started");
      assert.equal(st.credential, undefined, "no credential was asked for");
      assert.ok(!ev.some((t) => /^clock:/.test(t)), JSON.stringify(ev));
    }
  });
  assert.equal(called, 0);
});

test("each: items gives a command the element as JSON too, and the step's words as a task file", async () => {
  const seen: RunInContainerArgs[] = [];
  const fake: Fake = async (args) => {
    seen.push(args);
    if (args.input.command) {
      args.emit("info", "run: x", { commandStarted: true });
      args.emit("info", "run: the command exited 0", { exitCode: 0 });
      return ok("ok");
    }
    return { ...ok('["42", 42]'), data: ["42", 42] } as never;
  };
  const files = { ...AGENT, "agents/lister/agent.md": "---\nname: lister\ndescription: lists\n---\n\nList.\n" };
  await withWs("fake", fake, files, async () => {
    const run = startFlowRun("acme", "desk", [
      { agent: "lister", instruction: "List.", group: 1, optional: false, output: "json" },
      { ...step({ instruction: "Check each one." }), group: 2, each: "items" },
    ] as never, "f");
    await waitForRun("acme", "desk", run.id, 20_000);
  });
  const cmd = seen.filter((a) => a.input.command);
  assert.equal(cmd.length, 2, JSON.stringify(seen.map((a) => a.input.agentRel)));
  assert.deepEqual(cmd.map((a) => a.input.commandFiles?.item_json).sort(), ["\"42\"", "42"]);
  assert.ok(cmd.every((a) => a.input.commandFiles?.task === "Check each one."), JSON.stringify(cmd.map((a) => a.input.commandFiles)));
});

test("a gated command step with ask: is refused, and never handed to on-fail: without its approval (Codex r1)", async () => {
  const ran: string[] = [];
  const fake: Fake = async (args) => {
    ran.push(args.input.agentRel);
    return ok("done");
  };
  const files = { ...AGENT, "agents/fixer/agent.md": "---\nname: fixer\ndescription: fixes\n---\n\nFix.\n" };
  await withWs("fake", fake, files, async () => {
    // With approve: and ask:, and with ask: alone (Codex r2): a question nobody answered is a gate too.
    for (const gate of [{ approve: true, ask: "which branch?" }, { ask: "which branch?" }]) {
      const run = startFlowRun("acme", "desk", [step({ ...gate, onFail: "fixer" })], "f");
      const { run: done } = await waitForRun("acme", "desk", run.id, 20_000);
      assert.equal(done?.status, "failed");
      assert.ok(!ran.includes("agents/fixer"), `the rescuer never ran: ${JSON.stringify(ran)}`);
      assert.ok(done!.steps[0]!.events.some((e) => /needs an approval, answer or event it never got/.test(e.text)), JSON.stringify(done!.steps[0]!.events.map((e) => e.text)));
    }
  });
});

test("commands check funding on every launch without model fields and refuse retry settings", async () => {
  let launches = 0;
  let checks = 0;
  let refuseAt = Infinity;
  const previous = platform.stepAdmit;
  const previousBackoff = process.env.FOLDRUN_RETRY_BASE_MS;
  process.env.FOLDRUN_RETRY_BASE_MS = "10";
  registerPlatform({
    stepAdmit: async ({ modelChange, model, wireModel, supply, firstGo }) => {
      assert.equal(model, undefined);
      assert.equal(wireModel, undefined);
      assert.ok(!modelChange);
      if (!supply) return null;
      assert.equal(firstGo, true);
      return ++checks === refuseAt ? "no compute credit" : null;
    },
  });
  try {
    await withWs("fake", async (args) => {
      const exitCode = launches++ % 2 === 0 ? 1 : 0;
      args.emit("info", "run: npm test", { commandStarted: true });
      args.emit("info", `run: the command exited ${exitCode}`, { exitCode });
      return exitCode ? { ...ok("failed"), status: "failed" } : ok("passed");
    }, AGENT, async () => {
      const run = startFlowRun("acme", "desk", [step({ retry: 1 })], "f", "haiku");
      const completed = (await waitForRun("acme", "desk", run.id, 20_000)).run;
      assert.equal(completed?.status, "completed", JSON.stringify(completed?.steps[0].events));
      assert.equal(launches, 2, "the count permits a command retry");
      assert.equal(checks, 2);

      const invalid = startFlowRun("acme", "desk", [step({ retry: 1, retryModels: ["opus"], retryEffort: "high" })], "f", "haiku");
      const { run: done } = await waitForRun("acme", "desk", invalid.id, 20_000);
      assert.equal(done?.status, "failed");
      assert.ok(done.steps[0].events.some(e => e.text.includes("a run: line calls no model; retry: takes a count only")));
      assert.equal(launches, 2, "the invalid command never started");
      assert.equal(checks, 2);

      for (const fundedLaunches of [0, 1]) {
        refuseAt = checks + fundedLaunches + 1;
        const launchedBefore = launches;
        const refused = startFlowRun("acme", "desk", [step({ retry: 1 })], "f");
        const { run: failed } = await waitForRun("acme", "desk", refused.id, 20_000);
        assert.equal(failed?.status, "failed");
        assert.equal(failed.billingRefused, "no compute credit");
        assert.equal(launches - launchedBefore, fundedLaunches);
      }
    });
  } finally {
    registerPlatform({ stepAdmit: previous });
    if (previousBackoff === undefined) delete process.env.FOLDRUN_RETRY_BASE_MS;
    else process.env.FOLDRUN_RETRY_BASE_MS = previousBackoff;
  }
});

test("a command runs even when the gateway's default model cannot use tools", async () => {
  const env = { ANTHROPIC_BASE_URL: "https://command-gateway.example", ANTHROPIC_DEFAULT_SONNET_MODEL: "prose-only" };
  const before = new Map(Object.keys(env).map((key) => [key, process.env[key]]));
  let calls = 0;
  try {
    Object.assign(process.env, env);
    await withWs("fake", async (args) => {
      calls++;
      assert.equal(args.input.command, "npm test");
      args.emit("info", "run: npm test", { commandStarted: true });
      args.emit("info", "run: the command exited 0", { exitCode: 0 });
      return ok("tested");
    }, AGENT, async () => {
      const dir = path.join(process.env.FOLDRUN_DATA!, "catalog");
      fs.mkdirSync(dir);
      fs.writeFileSync(path.join(dir, "command-gateway.example.json"), JSON.stringify({
        baseUrl: env.ANTHROPIC_BASE_URL, fetchedAt: new Date().toISOString(),
        models: [{ id: "prose-only", tools: false }],
      }));
      const run = startFlowRun("acme", "desk", [step()], "f");
      const { run: done } = await waitForRun("acme", "desk", run.id, 20_000);
      assert.equal(done?.status, "completed", JSON.stringify(done?.steps[0].events));
      assert.equal(calls, 1);
    });
  } finally {
    for (const [key, value] of before) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});
