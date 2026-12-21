// The three orchestration patterns beyond plain groups: bounded evaluator
// loops (`loop:`/`until:`), dynamic fan-out (`each:`/`max:`), and consults
// (`agents:` — tested at the gathering layer; the tool call itself is a
// model call). All exercised through real runs with the stub executor, so
// the mechanics are proven end to end at zero cost.
//
//   node --test tests/flow-patterns.test.ts

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CONTEXT_CHARS, createFlowRun, driveRun, startFlowRun, waitForRun } from "../src/runner.ts";
import { parseFlow, readRun, runFilePath, writeRun, type FlowStep, type RunRecord } from "../src/store.ts";
import { gatherConsults, buildConsultTools, resolveConsults } from "../src/agent-tools.ts";
import { parseModels } from "../src/catalog.ts";
import { applyPatternEdit } from "../src/flow-patterns.ts";

import { platform, registerPlatform, type IsolatedStepRunner } from "../src/platform.ts";
import type { ContainerStepInput, ContainerStepOutcome, RunInContainerArgs } from "../src/run-container.ts";

async function withExecutor(
  executor: (args: RunInContainerArgs) => Promise<ContainerStepOutcome>,
  body: () => Promise<void>,
) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-patterns-"));
  const previous = { FOLDRUN_DATA: process.env.FOLDRUN_DATA, FOLDRUN_RUN_ISOLATION: process.env.FOLDRUN_RUN_ISOLATION };
  const isolation = platform.isolation;
  process.env.FOLDRUN_DATA = root;
  process.env.FOLDRUN_RUN_ISOLATION = "pattern-test";
  registerPlatform({ isolation: { "pattern-test": executor } });
  try {
    const ws = path.join(root, "acme/workspaces/desk");
    for (const name of ["writer", "peer", "editor", "summary", "lead", "a", "b"]) {
      const dir = path.join(ws, "agents", name);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, "agent.md"), `---\nname: ${name}\ndescription: test\n---\n`);
    }
    fs.writeFileSync(path.join(ws, "AGENTS.md"), "---\nname: desk\n---\n");
    await body();
  } finally {
    registerPlatform({ isolation });
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(root, { recursive: true, force: true });
  }
}

const answer = (result: string): ContainerStepOutcome => ({ status: "completed", result, costUsd: 0 });

function startCheckpoint(steps: FlowStep[]): RunRecord {
  const run = createFlowRun("acme", "desk", steps, "patterns", "running");
  writeRun("acme", "desk", run);
  return run;
}

async function driveCheckpoint(id: string): Promise<RunRecord> {
  await driveRun("acme", "desk", readRun("acme", "desk", id)!);
  return readRun("acme", "desk", id)!;
}

// Simulate the disk as it was at the crash. A normal write of this old
// snapshot over the completed first drive must be rejected.
function restoreCheckpoint(run: RunRecord) {
  fs.writeFileSync(runFilePath("acme", "desk", run.id), JSON.stringify(run));
}

// Copy the exact on-disk checkpoint as it's committed. Replaying it after
// the first drive simulates losing the driver at that boundary.
function captureCheckpoint(t: TestContext, id: string, match: (run: RunRecord) => boolean) {
  const file = runFilePath("acme", "desk", id);
  const rename = fs.renameSync;
  let saved: RunRecord | undefined;
  t.mock.method(fs, "renameSync", (...args: Parameters<typeof rename>) => {
    rename(...args);
    if (args[1] !== file || saved) return;
    const record = readRun("acme", "desk", id)!;
    if (match(record)) saved = record;
  });
  return () => {
    assert.ok(saved, "the boundary was committed");
    return saved;
  };
}

/** A workspace whose agents answer from stub.md scripts instead of a model. */
async function withStubbedRun(
  agents: Record<string, string>, // name → stub.md content ("\n---\n"-separated answers)
  steps: FlowStep[],
  body: (finished: NonNullable<ReturnType<typeof readRun>>) => void,
  sandbox?: IsolatedStepRunner,
) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-patterns-"));
  const prevData = process.env.FOLDRUN_DATA;
  const prevStub = process.env.FOLDRUN_STUB_STEP;
  process.env.FOLDRUN_DATA = root;
  const prevIsolation = process.env.FOLDRUN_RUN_ISOLATION;
  const prevRunners = platform.isolation;
  const prevCommands = platform.runsCommands;
  if (sandbox) {
    delete process.env.FOLDRUN_STUB_STEP;
    process.env.FOLDRUN_RUN_ISOLATION = "fake";
    registerPlatform({ isolation: { fake: sandbox }, runsCommands: (kind) => kind === "fake" });
  } else process.env.FOLDRUN_STUB_STEP = "1";
  try {
    const ws = path.join(root, "acme/workspaces/desk");
    fs.writeFileSync(path.join(root, "acme"), "", { flag: "wx" });
    fs.rmSync(path.join(root, "acme"));
    for (const [name, stub] of Object.entries(agents)) {
      const dir = path.join(ws, "agents", name);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, "agent.md"), `---\nname: ${name}\ndescription: stub\ntools: [code]\n---\n\nStub.\n`);
      fs.writeFileSync(path.join(dir, "stub.md"), stub);
    }
    fs.writeFileSync(path.join(ws, "AGENTS.md"), "---\nname: desk\n---\n");

    const run = startFlowRun("acme", "desk", steps, "pattern-test");
    const { run: finished } = await waitForRun("acme", "desk", run.id, 30_000);
    assert.ok(finished, "the run record survived");
    body(finished);
  } finally {
    if (sandbox) {
      platform.isolation = prevRunners;
      platform.runsCommands = prevCommands;
      if (prevIsolation === undefined) delete process.env.FOLDRUN_RUN_ISOLATION;
      else process.env.FOLDRUN_RUN_ISOLATION = prevIsolation;
    }
    if (prevData === undefined) delete process.env.FOLDRUN_DATA;
    else process.env.FOLDRUN_DATA = prevData;
    if (prevStub === undefined) delete process.env.FOLDRUN_STUB_STEP;
    else process.env.FOLDRUN_STUB_STEP = prevStub;
    fs.rmSync(root, { recursive: true, force: true });
  }
}

const step = (agent: string, group: number, extra: Partial<FlowStep> = {}): FlowStep => ({
  agent,
  instruction: `do the ${agent} thing`,
  group,
  optional: false,
  ...extra,
});

// ---------------------------------------------------------------- parsing

test("loop, until, each and max parse from indented options, clamped", () => {
  const flow = parseFlow(
    "f.md",
    `1. [[maker]] — produce a list
2. [[worker]] — handle one item
   each: lines
   max: 99
3. [[editor]] — judge it
   loop: 99
   until: APPROVED
`,
  );
  assert.equal(flow.steps[1].each, "lines");
  assert.equal(flow.steps[1].max, 20, "max clamps to 20");
  assert.equal(flow.steps[2].loop, 5, "loop clamps to 5");
  assert.equal(flow.steps[2].until, "APPROVED");
});

// ---------------------------------------------------------------- fan-out

test("each: one instance per line of the previous result, results labeled per item", () =>
  withStubbedRun(
    {
      maker: "alpha\nbeta\ngamma",
      worker: "handled",
      closer: "done",
    },
    [step("maker", 1), step("worker", 2, { each: "lines" }), step("closer", 3)],
    (run) => {
      assert.equal(run.status, "completed");
      const template = run.steps.find((s) => s.each);
      assert.equal(template?.status, "skipped");
      assert.match(template?.skipReason ?? "", /expanded into 3 items/);

      const instances = run.steps.filter((s) => s.item);
      assert.deepEqual(instances.map((s) => s.item), ["alpha", "beta", "gamma"]);
      assert.ok(instances.every((s) => s.status === "completed"));

      // The next group sees which answer came from which item.
      const closer = run.steps.find((s) => s.agent === "closer");
      assert.equal(closer?.status, "completed");
      for (const inst of instances) {
        assert.match(inst.result ?? "", new RegExp(`item: ${inst.item}`));
      }
    },
  ));

test("each: the cap holds and says so; markdown bullets are unwrapped", () =>
  withStubbedRun(
    {
      maker: "- one\n- two\n- three\n- four",
      worker: "handled",
    },
    [step("maker", 1), step("worker", 2, { each: "lines", max: 2 })],
    (run) => {
      const instances = run.steps.filter((s) => s.item);
      assert.deepEqual(instances.map((s) => s.item), ["one", "two"]);
      const template = run.steps.find((s) => s.each);
      assert.ok(
        template?.events.some((e) => /capped at 2/.test(e.text)),
        "the drop is logged, not silent",
      );
    },
  ));

test("each: with nothing to fan over, the step skips and the flow continues", () =>
  withStubbedRun(
    {
      maker: "", // stub answers empty
      worker: "handled",
      closer: "done",
    },
    [step("maker", 1), step("worker", 2, { each: "lines" }), step("closer", 3)],
    (run) => {
      assert.equal(run.status, "completed");
      const template = run.steps.find((s) => s.each);
      assert.equal(template?.status, "skipped");
      assert.match(template?.skipReason ?? "", /no items/);
    },
  ));

// ---------------------------------------------------------------- loops

// Capture the inputs at the sandbox boundary, after the real prompt has been built.
async function withReview(reviews: string[], steps: FlowStep[], check: (
  run: NonNullable<ReturnType<typeof readRun>>, calls: Record<string, ContainerStepInput[]>,
) => void) {
  const agents = Object.fromEntries(steps.map((s) => [s.agent, ""]));
  const calls: Record<string, ContainerStepInput[]> = {};
  await withStubbedRun(agents, steps, (run) => {
    assert.equal(run.status, "completed", JSON.stringify(run.steps.map((s) => s.events)));
    check(run, calls);
  }, async ({ input, emit }) => {
    const agent = path.basename(input.agentRel);
    const attempts = calls[agent] ??= [];
    attempts.push(input);
    if (input.command) {
      emit("info", "run: command started", { commandStarted: true });
      emit("info", "run: the command exited 0", { exitCode: 0 });
    }
    const result = agent === "editor" ? reviews[attempts.length - 1] : "draft";
    return {
      status: "completed", result, conclusion: result.split("\n===\n")[1],
      costUsd: 0, timing: { sandboxMs: 1, firstOutputMs: null, totalMs: 1 },
    };
  });
}

test("loop: winds back one group until the marker appears", () =>
  withReview(["needs work", "APPROVED\nship draft v2"],
    [step("writer", 1), step("editor", 2, { loop: 3, until: "APPROVED" })],
    (run, calls) => {
      const [writer, editor] = run.steps;
      assert.equal(calls.writer.length, 2);
      assert.doesNotMatch(calls.writer[0].prompt, /sent back|needs work/);
      assert.ok(calls.writer[1].prompt.includes("Your last result was sent back by [[editor]] (round 1 of 3). It said:\n\nneeds work\n\nYour draft from the last pass:\ndraft\n\nFix exactly what it names, then reply again."));
      assert.equal(editor.loopNotes, undefined);
      assert.ok(calls.editor.every((call) => !call.prompt.includes("sent back by")));
      assert.match(editor.result ?? "", /APPROVED/);
      assert.equal(editor.loopRemaining, 2);
      assert.ok(editor.events.some((e) => /winding back/.test(e.text)));
      assert.ok(writer.events.some((e) => e.type === "info" && e.text === "loop: sent back with [[editor]]'s notes (round 1 of 3)"));
    },
  ));

test("loop: only the latest review reaches each step sent back", () => {
  const fullReview = "😀".repeat(8000);
  const longReview = "🚀".repeat(8001);
  return withReview([fullReview, "earlier turn\n===\n" + longReview, "APPROVED"], [
    step("writer", 1), step("builder", 1, { run: "build" }), step("editor", 2, { loop: 2, until: "APPROVED" }),
  ], (run, calls) => {
    const reply = "🚀".repeat(7993) + "… (cut)";
    assert.ok(calls.writer[1].prompt.includes(fullReview));
    assert.doesNotMatch(calls.writer[2].prompt, /😀|earlier turn/);
    assert.ok(calls.writer[2].prompt.includes(reply));
    assert.deepEqual(calls.builder.map((input) => input.commandFiles?.loop_notes), [undefined, fullReview, reply]);
    for (const s of run.steps.filter((s) => s.group === 1)) {
      assert.deepEqual(s.loopNotes, { from: "editor", reply, round: 2, of: 2, criticGroup: 2, draft: "draft" });
    }
  });
});

test("loop: context: inputs excludes review notes on agent and command retries", () =>
  withReview(["revise the opening", "APPROVED"], [
    step("writer", 1, { context: "inputs" }),
    step("builder", 1, { context: "inputs", run: "build" }),
    step("editor", 2, { loop: 1, until: "APPROVED" }),
  ], (run, calls) => {
    for (const s of run.steps.filter((s) => s.context === "inputs")) {
      assert.equal(s.loopNotes, undefined);
      const events = s.events.filter((e) => e.text.startsWith("loop: sent back"));
      assert.deepEqual(events.map((e) => e.text), ["loop: sent back (context: inputs — the reviewer's notes are not passed)"]);
    }
    for (const attempts of [calls.writer, calls.builder]) {
      assert.equal(attempts.length, 2);
      assert.doesNotMatch(attempts[1].prompt, /sent back by|revise the opening/);
    }
    assert.ok(calls.builder[1].commandFiles);
    assert.equal(Object.hasOwn(calls.builder[1].commandFiles, "loop_notes"), false);
  }));

test("loop: exhausting the budget without the marker fails the step, with the reason", () =>
  withStubbedRun(
    {
      writer: "draft",
      editor: "needs work",
    },
    [step("writer", 1), step("editor", 2, { loop: 1, until: "APPROVED" })],
    (run) => {
      assert.equal(run.status, "failed");
      const editor = run.steps.find((s) => s.agent === "editor")!;
      assert.equal(editor.status, "failed");
      assert.ok(editor.events.some((e) => /loop exhausted/.test(e.text)));
    },
  ));

// ---------------------------------------------------------------- consults

test("gatherConsults reads personas and reports what does not exist", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-consult-"));
  try {
    const ws = path.join(root, "desk");
    fs.mkdirSync(path.join(ws, "agents/researcher"), { recursive: true });
    fs.writeFileSync(
      path.join(ws, "agents/researcher/agent.md"),
      "---\nname: researcher\nmodel: haiku\n---\n\nYou research things thoroughly.\n",
    );
    const { consults, missing } = gatherConsults(ws, ["researcher", "nobody", "../escape"]);
    assert.equal(consults.length, 1);
    assert.match(consults[0].systemPrompt, /You research things thoroughly/);
    assert.match(consults[0].systemPrompt, /being consulted/);
    assert.equal(consults[0].model, "haiku", "the family, as written");
    assert.deepEqual(missing, ["nobody", "../escape"]);
    // A colleague still stored on a retired tier word is consulted on its family (FOL-753 M1c).
    fs.mkdirSync(path.join(ws, "agents/old"), { recursive: true });
    fs.writeFileSync(path.join(ws, "agents/old/agent.md"), "---\nname: old\nmodel: cheap\n---\n\nOld.\n");
    const again = gatherConsults(ws, ["old"]);
    assert.equal(again.consults[0]?.model, "haiku");
    assert.equal(again.refused, undefined);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("consults inherit project and team model and effort independently", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-consult-defaults-"));
  const previous = process.env.FOLDRUN_DATA;
  process.env.FOLDRUN_DATA = root;
  t.after(() => {
    if (previous === undefined) delete process.env.FOLDRUN_DATA;
    else process.env.FOLDRUN_DATA = previous;
    fs.rmSync(root, { recursive: true, force: true });
  });
  const tenant = "acme";
  const projectDir = path.join(root, tenant, "workspaces/desk");
  const dir = path.join(projectDir, "agents/researcher");
  fs.mkdirSync(dir, { recursive: true });
  const agentFile = path.join(dir, "agent.md");
  const projectFile = path.join(projectDir, "AGENTS.md");
  const write = (file: string, settings: string) => fs.writeFileSync(file, `---\n${settings}\n---\nResearch.\n`);
  write(path.join(root, tenant, "AGENTS.md"), "model: fable\neffort: medium");
  write(projectFile, "model: opus\neffort: ' '");
  write(agentFile, "model: ' '");

  const settings = () => {
    const [{ model, effort }] = gatherConsults(projectDir, ["researcher"], { tenant, projectDir }).consults;
    return [model, effort];
  };
  assert.deepEqual(settings(), ["opus", "medium"]);
  write(projectFile, "effort: high");
  assert.deepEqual(settings(), ["fable", "high"]);
  write(agentFile, "model: haiku\neffort: quick");
  assert.deepEqual(settings(), ["haiku", "low"]);

  write(agentFile, "model: ' '");
  write(projectFile, "model: openai/gpt-5.5\neffort: max");
  const { consults } = gatherConsults(projectDir, ["researcher"], { tenant, projectDir });
  const models = parseModels({ data: [
    { id: "gpt-5.5", supported_parameters: ["reasoning"], reasoning: { supported_efforts: ["high"] } },
  ] });
  const [resolved] = resolveConsults(consults, {}, { baseUrl: "https://gateway.test", fetchedAt: "", models },
    { kind: "foldrun", provider: "openai", tiers: {} }, () => {});
  assert.deepEqual([resolved.model, resolved.effort], ["gpt-5.5", "high"]);
  assert.deepEqual([consults[0].model, consults[0].effort], ["openai/gpt-5.5", "max"]);
});

test("consult tools exist exactly when colleagues are declared", () => {
  assert.equal(buildConsultTools([], {}, () => {}).server, null);
  const built = buildConsultTools(
    [{ name: "fact-checker", systemPrompt: "check", model: "haiku", effort: null }],
    {},
    () => {},
  );
  assert.ok(built.server);
  assert.deepEqual(built.toolNames, ["mcp__foldrun_agents__consult_fact_checker"]);
  assert.equal(built.drainCost(), 0);
});

// ---------------------------------------------------------------- routing

test("case: first match wins, later cases and else are routed past", () =>
  withStubbedRun(
    {
      // A verdict leads the line. Written as prose — "this looks like a BUG"
      // — routing no longer matches it, deliberately: a label picked out of
      // a sentence is how "not a COMPLAINT, a QUESTION" reached the
      // complaints handler.
      classifier: "BUG: the parser drops wrapped lines",
      debugger: "fixed it",
      writer: "here is prose",
      triager: "unclear",
    },
    [
      step("classifier", 1),
      step("debugger", 2, { case: "BUG" }),
      step("writer", 2, { case: "QUESTION" }),
      step("triager", 2, { else: true }),
    ],
    (run) => {
      assert.equal(run.status, "completed");
      const by = (name: string) => run.steps.find((s) => s.agent === name)!;
      assert.equal(by("debugger").status, "completed");
      assert.equal(by("writer").status, "skipped");
      assert.match(by("writer").skipReason ?? "", /routed past/);
      assert.equal(by("triager").status, "skipped");
      assert.match(by("triager").skipReason ?? "", /routed past/);
    },
  ));

test("case: nothing matches, the else route runs", () =>
  withStubbedRun(
    {
      classifier: "I honestly cannot tell what this is.",
      debugger: "fixed it",
      writer: "here is prose",
      triager: "escalating to a human",
    },
    [
      step("classifier", 1),
      step("debugger", 2, { case: "BUG" }),
      step("writer", 2, { case: "QUESTION" }),
      step("triager", 2, { else: true }),
    ],
    (run) => {
      assert.equal(run.status, "completed");
      const by = (name: string) => run.steps.find((s) => s.agent === name)!;
      assert.equal(by("debugger").status, "skipped");
      assert.match(by("debugger").skipReason ?? "", /not matched/);
      assert.equal(by("writer").status, "skipped");
      assert.equal(by("triager").status, "completed");
      assert.match(by("triager").result ?? "", /escalating/);
    },
  ));

test("when: stays independent — two markers in one group both run", () =>
  withStubbedRun(
    {
      // Each marker leads a line, which is how a verdict is written and
      // what `when:` now looks for. It used to be a substring search
      // anywhere in the text, which meant an agent saying a marker was
      // ABSENT still opened the gate — see markerPresent.
      classifier: "URGENT: the roof\nIMPORTANT: the gutters",
      a: "ran",
      b: "ran too",
    },
    [
      step("classifier", 1),
      step("a", 2, { when: "URGENT" }),
      step("b", 2, { when: "IMPORTANT" }),
    ],
    (run) => {
      assert.equal(run.steps.filter((s) => s.status === "completed").length, 3, "both whens ran");
    },
  ));

// Routing reads the PREVIOUS group's result, as documented — not every
// earlier group joined. The prompt gets all of them (a group-3 reporter
// should see what group 1 measured), but a gate that read the whole
// history let a verdict two groups back open a branch a later group had
// already overruled.
test("case: and when: read the previous group's result, not every earlier group", () =>
  withStubbedRun(
    {
      classifier: "BUG: looks like the parser",
      debugger: "QUESTION: is it actually reproducible?",
      fixer: "fixing",
      asker: "asking",
      auditor: "audited",
    },
    [
      step("classifier", 1),
      step("debugger", 2),
      step("fixer", 3, { case: "BUG" }),
      step("asker", 3, { case: "QUESTION" }),
      step("auditor", 3, { when: "BUG" }),
    ],
    (run) => {
      assert.equal(run.status, "completed");
      const by = (name: string) => run.steps.find((s) => s.agent === name)!;
      assert.equal(by("asker").status, "completed", "the previous group said QUESTION");
      assert.equal(by("fixer").status, "skipped", "group 1's BUG is history, not the previous result");
      assert.match(by("fixer").skipReason ?? "", /not matched/);
      assert.equal(by("auditor").status, "skipped");
      assert.match(by("auditor").skipReason ?? "", /condition not met/);
    },
  ));

test("a group that was routed past entirely is looked through — the previous RESULT is what counts", () =>
  withStubbedRun(
    {
      classifier: "BUG: the parser",
      writer: "prose",
      fixer: "fixed",
    },
    [
      step("classifier", 1),
      // Group 2 has one branch and it is not taken: the group produces nothing.
      step("writer", 2, { case: "QUESTION" }),
      step("fixer", 3, { case: "BUG" }),
    ],
    (run) => {
      const by = (name: string) => run.steps.find((s) => s.agent === name)!;
      assert.equal(by("writer").status, "skipped");
      assert.equal(by("fixer").status, "completed", "the nearest group that produced a result is the classifier");
    },
  ));


test("review prompts receive only the latest critique after a checkpoint reload", async (t) => {
  const calls: Record<string, string[]> = {};
  const first = "unique first critique " + "🦊".repeat(8_000);
  let reviews = 0;
  await withExecutor(async ({ input }) => {
    const label = /^do the (\w+) thing/.exec(input.prompt)?.[1] ?? "";
    (calls[label] ??= []).push(input.prompt);
    if (label === "editor") return answer([first, "unique second critique", "APPROVED"][reviews++]!);
    return answer(label === "writer" ? '{"draft":true}' : "done");
  }, async () => {
    const run = startCheckpoint([
      step("a", 1),
      step("writer", 2, { context: "all", output: "json" }),
      step("peer", 2),
      step("editor", 3, { loop: 3, until: "APPROVED" }),
      step("summary", 4),
    ]);
    const captured = captureCheckpoint(t, run.id, (r) =>
      r.steps[1].status === "pending" && r.steps[3].loopRemaining === 2);
    assert.equal((await driveCheckpoint(run.id)).status, "completed");
    assert.doesNotMatch(calls.writer[0], /sent back by/);
    assert.doesNotMatch(calls.peer[0], /sent back by/);
    const checkpoint = captured();
    assert.equal(checkpoint.steps[1].data, undefined);
    const saved = checkpoint.steps[1].loopNotes!;
    assert.equal(Array.from(saved.reply).length, 8_000);
    assert.match(saved.reply, /… \(cut\)$/);
    assert.equal(saved.draft, '{"draft":true}');
    assert.ok(checkpoint.steps.slice(0, 1).concat(checkpoint.steps.slice(3)).every((s) => !s.loopNotes));
    for (const labels of Object.values(calls)) labels.length = 0;
    reviews = 1;
    // Simulate a parallel peer's notes saved by #480 before the optional fields existed.
    const { from, reply, round, of } = checkpoint.steps[2].loopNotes!;
    checkpoint.steps[2].loopNotes = { from, reply, round, of };
    restoreCheckpoint(checkpoint);
    const done = await driveCheckpoint(run.id);
    assert.equal(done.status, "completed");
    assert.equal(done.steps[3].loopRemaining, 1, "APPROVED stops with a revision still available");
    assert.equal(calls.writer.length, 2);
    assert.match(calls.writer[0], /Your last result was sent back by \[\[editor\]\] \(round 1 of 3\)/);
    assert.equal(calls.writer[0].match(/unique first critique/g)?.length, 1);
    assert.match(calls.writer[0], /Your draft from the last pass:\n\{"draft":true\}\n\nFix exactly/);
    assert.ok(calls.peer[0].includes(`Your last result was sent back by [[editor]] (round 1 of 3). It said:\n\n${reply}\n\nFix exactly what it names, then reply again.`));
    assert.match(calls.writer[1], /round 2 of 3\)\. It said:\n\nunique second critique/);
    assert.doesNotMatch(calls.writer[1], /unique first critique/);
    for (const prompt of [...calls.editor, ...calls.summary]) assert.doesNotMatch(prompt, /sent back by/);
  });
});

test("Inputs-only model steps stay inputs-only after a review rewind", async () => {
  const writerPrompts: string[] = [];
  let reviews = 0;
  await withExecutor(async ({ input }) => {
    if (input.prompt.startsWith("do the editor thing")) return answer(reviews++ === 0 ? "unique review notes" : "APPROVED");
    if (input.prompt.startsWith("do the writer thing")) writerPrompts.push(input.prompt);
    return answer("earlier reply");
  }, async () => {
    const run = startCheckpoint([
      step("a", 1),
      step("writer", 2, { context: "inputs", inputs: ["storage/draft.md"] }),
      step("editor", 3, { loop: 1, until: "APPROVED" }),
    ]);
    const done = await driveCheckpoint(run.id);
    assert.equal(done.status, "completed");
    assert.equal(done.steps[1].loopNotes, undefined);
    assert.equal(writerPrompts.length, 2);
    for (const prompt of writerPrompts) {
      assert.match(prompt, /project\/storage\/draft\.md/);
      assert.doesNotMatch(prompt, /sent back by|previous_step_|unique review notes|earlier reply/);
    }
  });
});

test("Reply-only workers receive their own bounded final draft and the matching critique", async () => {
  const draft = "draft one " + "🦊".repeat(8_000);
  const writerPrompts: string[] = [];
  let reviews = 0;
  await withExecutor(async ({ input }) => {
    if (input.prompt.startsWith("do the editor thing")) return answer(["fix the second citation", "fix the title", "APPROVED"][reviews++]!);
    if (input.prompt.startsWith("do the peer thing")) return answer("peer draft");
    writerPrompts.push(input.prompt);
    if (writerPrompts.length === 1) return { ...answer(`Thinking out loud.\n${draft}`), conclusion: draft };
    return answer(`draft ${writerPrompts.length}`);
  }, async () => {
    const run = startCheckpoint([step("writer", 1), step("peer", 1), step("editor", 2, { loop: 2, until: "APPROVED" })]);
    const done = await driveCheckpoint(run.id);
    assert.equal(done.status, "completed");
    assert.equal(writerPrompts.length, 3);
    const revision = writerPrompts[1];
    assert.match(revision, /sent back by[^]*fix the second citation\n\nYour draft from the last pass:\ndraft one [^]*… \(cut\)\n\nFix exactly/);
    const shownDraft = revision.split("Your draft from the last pass:\n")[1].split("\n\nFix exactly")[0];
    assert.equal(Array.from(shownDraft).length, 8_000);
    assert.doesNotMatch(revision, /Thinking out loud|peer draft/);
    assert.match(writerPrompts[2], /fix the title\n\nYour draft from the last pass:\ndraft 2\n\nFix exactly/);
    assert.doesNotMatch(writerPrompts[2], /draft one|fix the second citation/);
    assert.equal(done.steps[0].loopNotes?.draft, "draft 2");
    assert.equal(done.steps[1].loopNotes?.draft, "peer draft");
  });
});

test("Revision feedback uses the critic's final turn after long narration", async () => {
  const narration = "Narrating the review. ".repeat(300);
  const conclusion = "Correct the source citation before submitting.";
  const writerPrompts: string[] = [];
  let reviews = 0;
  await withExecutor(async ({ input }) => {
    if (input.prompt.startsWith("do the editor thing")) {
      return reviews++ === 0 ? { ...answer(`${narration}\n${conclusion}`), conclusion } : answer("APPROVED");
    }
    writerPrompts.push(input.prompt);
    return answer("draft");
  }, async () => {
    const run = startCheckpoint([step("writer", 1), step("editor", 2, { loop: 2, until: "APPROVED" })]);
    const done = await driveCheckpoint(run.id);
    assert.equal(done.status, "completed");
    assert.equal(writerPrompts.length, 2);
    assert.match(writerPrompts[1], /Correct the source citation before submitting\./);
    assert.doesNotMatch(writerPrompts[1], /Narrating the review/);
    assert.equal(done.steps[0].loopNotes?.reply, conclusion);
  });
});

test("A fallback taking over a failed revision receives the notes and previous draft", async () => {
  let drafts = 0;
  let reviews = 0;
  const rescues: string[] = [];
  await withExecutor(async ({ input }) => {
    if (input.prompt.includes("<rescue>")) {
      rescues.push(input.prompt);
      return answer("corrected draft");
    }
    if (input.prompt.startsWith("do the editor thing")) {
      return answer(reviews++ === 0 ? "Correct the source citation." : "APPROVED");
    }
    return drafts++ === 0 ? answer("draft with the old citation")
      : { status: "failed", result: null, reason: "revision failed", costUsd: 0 };
  }, async () => {
    const run = startCheckpoint([
      step("writer", 1, { onFail: "a" }),
      step("editor", 2, { loop: 1, until: "APPROVED" }),
    ]);
    const done = await driveCheckpoint(run.id);
    assert.equal(done.status, "completed");
    assert.equal(done.steps[0].result, "corrected draft");
    assert.equal(rescues.length, 1);
    assert.match(rescues[0], /sent back by[^]*Correct the source citation\.\n\nYour draft from the last pass:\ndraft with the old citation\n\nFix exactly/);
  });
});

test("The parallel preset labels distinct agents in slot order in the next prompt", async () => {
  const raw = applyPatternEdit("1. [[summary]] — summarize\n", {
    op: "parallel", rail: 0, targets: [{ target: "b", instruction: "second alphabetically" },
      { target: "a", instruction: "first alphabetically" }],
  });
  let prompt = "";
  await withExecutor(async ({ input }) => {
    if (input.prompt.startsWith("second alphabetically")) return answer("B's result");
    if (input.prompt.startsWith("first alphabetically")) return answer("A's result");
    prompt = input.prompt;
    return answer("summarized");
  }, async () => {
    const run = startCheckpoint(parseFlow("parallel.md", raw).steps);
    assert.equal((await driveCheckpoint(run.id)).status, "completed");
  });
  const context = /<previous_step_results>\n([\s\S]*?)\n<\/previous_step_results>/.exec(prompt)?.[1];
  assert.equal(context, "## Candidate 1 (b)\n\nB's result\n\n## Candidate 2 (a)\n\nA's result");
});

test("Parallel handoff preserves full results that fit and shares unused context", async () => {
  const short = "S".repeat(1_000);
  for (const long of ["L".repeat(20_000), "L".repeat(40_000)]) {
    let prompt = "";
    await withExecutor(async ({ input }) => {
      if (input.prompt.startsWith("do the a thing")) return answer(long);
      if (input.prompt.startsWith("do the b thing")) return answer(short);
      prompt = input.prompt;
      return answer("judged");
    }, async () => {
      const run = startCheckpoint([step("a", 1), step("b", 1), step("editor", 2)]);
      assert.equal((await driveCheckpoint(run.id)).status, "completed");
    });
    const context = /<previous_step_results>\n([\s\S]*?)\n<\/previous_step_results>/.exec(prompt)?.[1];
    assert.ok(context);
    const prefix = "## Candidate 1 (a)\n\n";
    const suffix = `\n\n## Candidate 2 (b)\n\n${short}`;
    const marker = "\n…[truncated]";
    const expected = long.length < CONTEXT_CHARS
      ? long
      : long.slice(0, CONTEXT_CHARS - prefix.length - suffix.length - marker.length) + marker;
    assert.equal(context, prefix + expected + suffix);
  }
});

test("A silent parallel group preserves a full earlier result in the next prompt", async () => {
  const earlier = "earlier result ".padEnd(CONTEXT_CHARS, "x");
  let prompt = "";
  await withExecutor(async ({ input }) => {
    if (input.prompt.startsWith("do the writer thing")) return answer(earlier);
    if (/^do the [ab] thing/.test(input.prompt)) return { status: "completed", result: null, costUsd: 0 };
    prompt = input.prompt;
    return answer("summarized");
  }, async () => {
    const run = startCheckpoint([step("writer", 1), step("a", 2), step("b", 2), step("summary", 3)]);
    assert.equal((await driveCheckpoint(run.id)).status, "completed");
  });
  const context = /<previous_step_results>\n([\s\S]*?)\n<\/previous_step_results>/.exec(prompt)?.[1];
  assert.equal(context, earlier);
});

test("A silent candidate keeps its slot without taking prompt space from earlier results", async () => {
  const candidate = "## Candidate 2 (editor)\n\nsecond answer";
  const earlier = "earlier result ".padEnd(CONTEXT_CHARS - candidate.length - 4, "x");
  let prompt = "";
  await withExecutor(async ({ input }) => {
    if (input.prompt.startsWith("earlier")) return answer(earlier);
    if (input.prompt.startsWith("silent slot")) return { status: "completed", result: null, costUsd: 0 };
    if (input.prompt.startsWith("second slot")) return answer("second answer");
    prompt = input.prompt;
    return answer("summarized");
  }, async () => {
    const run = startCheckpoint([
      step("writer", 1, { instruction: "earlier" }),
      step("writer", 2, { instruction: "silent slot" }),
      step("editor", 2, { instruction: "second slot" }),
      step("summary", 3),
    ]);
    assert.equal((await driveCheckpoint(run.id)).status, "completed");
  });
  const context = /<previous_step_results>\n([\s\S]*?)\n<\/previous_step_results>/.exec(prompt)?.[1];
  assert.equal(context?.length, earlier.length + candidate.length + 2, "the earlier result fits in full");
  assert.equal(context, `${earlier}\n\n${candidate}`);
});

test("compare: reverse completion preserves slot order and both answers", async () => {
  const conclusion = "first final answer";
  const transcript = "X".repeat(40_000) + "\n" + conclusion;
  const prompts: string[] = [];
  await withExecutor(async ({ input }) => {
    prompts.push(input.prompt);
    if (input.prompt.startsWith("first slot")) return { ...answer(transcript), conclusion };
    return answer("judged");
  }, async () => {
    const run = startCheckpoint([
      step("writer", 1, { instruction: "first slot" }),
      step("writer", 1, { instruction: "second slot" }),
      step("editor", 2),
    ]);
    // Resume with slot two already finished so completion order is reversed
    // even if the executor can only run one step at a time.
    Object.assign(run.steps[1], { status: "completed", result: "second answer" });
    writeRun("acme", "desk", run);

    const done = await driveCheckpoint(run.id);
    assert.equal(done.status, "completed");
    assert.equal(done.steps[0].result, transcript);
    assert.equal(prompts.length, 2);
    assert.match(prompts[0], /^first slot/);
    assert.match(prompts[1], /^do the editor thing/);
    assert.match(prompts[1], /Candidate 1 \(writer\)\n\nfirst final answer[\s\S]*…\[truncated\][\s\S]*Candidate 2 \(writer\)\n\nsecond answer/);
  });
});

test("compare: a required failure stops judging", async () => {
  const ran: string[] = [];
  await withExecutor(async ({ input }) => {
    ran.push(input.agentRel);
    if (input.prompt.startsWith("second slot")) return { status: "failed", result: null, costUsd: 0 };
    return answer("first answer");
  }, async () => {
    const run = startCheckpoint([
      step("writer", 1, { instruction: "first slot" }),
      step("writer", 1, { instruction: "second slot" }),
      step("editor", 2),
    ]);
    const done = await driveCheckpoint(run.id);
    assert.equal(done.status, "failed");
    assert.equal(done.steps[0].status, "completed");
    assert.equal(done.steps[1].status, "failed");
    assert.deepEqual(ran, ["agents/writer", "agents/writer"]);
  });
});

for (const mode of ["zero", "several", "resume"] as const) {
  test(`choose workers: summary gets the outputs for ${mode} picks`, async (t) => {
    const prompts: string[] = [];
    await withExecutor(async ({ input }) => {
      prompts.push(input.prompt);
      if (input.prompt.startsWith("choose")) return answer(mode === "zero" ? "No workers needed." : "Planning note\na: do a\nb: do b");
      if (input.prompt.startsWith("do a")) return answer("worker A output");
      if (input.prompt.startsWith("do b")) return answer("worker B output");
      return answer("summarized");
    }, async () => {
      const run = startCheckpoint([
        step("lead", 1, { instruction: "choose", delegate: ["a", "b"] }),
        step("summary", 2, { instruction: "summarize" }),
      ]);
      const captured = mode === "resume" ? captureCheckpoint(t, run.id, (r) =>
        r.steps.filter((s) => s.pickOf && s.status === "pending").length === 2) : undefined;
      assert.equal((await driveCheckpoint(run.id)).status, "completed");
      if (captured) {
        prompts.length = 0;
        restoreCheckpoint(captured());
        assert.equal((await driveCheckpoint(run.id)).status, "completed");
        assert.equal(prompts.length, 3);
      }
      const synthesis = prompts.find((p) => p.startsWith("summarize"))!;
      if (mode === "zero") {
        assert.equal(prompts.length, 2);
        assert.match(synthesis, /No workers needed[\s\S]*No workers were selected/);
      } else {
        assert.match(synthesis, /worker A output[\s\S]*worker B output/);
        for (const p of prompts.filter((p) => /^do [ab]/.test(p))) assert.match(p, /Planning note/);
      }
    });
  });
}
