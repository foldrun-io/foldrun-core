// The three orchestration patterns beyond plain groups: bounded evaluator
// loops (`loop:`/`until:`), dynamic fan-out (`each:`/`max:`), and consults
// (`agents:` — tested at the gathering layer; the tool call itself is a
// model call). All exercised through real runs with the stub executor, so
// the mechanics are proven end to end at zero cost.
//
//   node --test tests/flow-patterns.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { platform, registerPlatform, type IsolatedStepRunner } from "../src/platform.ts";
import type { ContainerStepInput } from "../src/run-container.ts";
import { startFlowRun, waitForRun } from "../src/runner.ts";
import { parseFlow, readRun, type FlowStep } from "../src/store.ts";
import { gatherConsults, buildConsultTools } from "../src/agent-tools.ts";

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
      assert.ok(calls.writer[1].prompt.includes("Your last result was sent back by [[editor]] (round 1 of 3). It said:\n\nneeds work\n\nFix exactly what it names, then reply again."));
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
      assert.deepEqual(s.loopNotes, { from: "editor", reply, round: 2, of: 2 });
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

test("consult tools exist exactly when colleagues are declared", () => {
  assert.equal(buildConsultTools([], {}, () => {}).server, null);
  const built = buildConsultTools(
    [{ name: "fact-checker", systemPrompt: "check", model: "haiku" }],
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
