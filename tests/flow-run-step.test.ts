// FOL-667: a step that runs a command and calls no model — the format layer.
import { test } from "node:test";
import assert from "node:assert/strict";
import { parseFlow, STEP_OPTION_KEYS } from "../src/store.ts";

const flow = (steps: string) => parseFlow("f.md", `---\ntrigger: manual\n---\n\n${steps}\n`);

test("run: is a step option, kept exactly as written — quotes and all", () => {
  assert.ok(STEP_OPTION_KEYS.has("run"));
  const f = flow(`1. [[builder]] — Check the build.\n   run: node "workspace/scripts/check build.mjs" --strict\n   timeout: 600\n   retry: 1`);
  const s = f.steps[0]!;
  assert.equal(s.run, 'node "workspace/scripts/check build.mjs" --strict');
  assert.equal(s.agent, "builder");
  assert.equal(s.instruction, "Check the build.");
  assert.equal(s.timeout, 600);
  assert.equal(s.retry, 1);
  assert.equal(s.problems, undefined);
});

test("a fully quoted run: is not unquoted: the shell reads the quotes", () => {
  const s = flow(`1. [[builder]]\n   run: 'scripts/check build.sh'`).steps[0]!;
  assert.equal(s.run, "'scripts/check build.sh'");
});

test("an empty run: is a problem, never a step that runs nothing", () => {
  const s = flow(`1. [[builder]] — Check.\n   run:`).steps[0]!;
  assert.equal(s.run, "", "still a command step, so it can never fall back to the model");
  assert.deepEqual(s.problems, ["run: — the command is empty"]);
});

test("run: refuses every option that asks for a model or its tool calls", () => {
  const s = flow(
    [
      "1. [[builder]] — Check.",
      "   run: npm test",
      "   model: opus",
      "   effort: high",
      "   max_turns: 3",
      "   delegate: [[a]]",
      "   ask: which branch?",
      "   limits: {web.search: 2}",
      "   verify: judge: the build passed",
    ].join("\n"),
  ).steps[0]!;
  const said = (s.problems ?? []).filter((p) => p.startsWith("run: —")).map((p) => p.split(" cannot")[0]);
  assert.deepEqual(said, [
    "run: — model:",
    "run: — effort:",
    "run: — max_turns:",
    "run: — delegate:",
    "run: — ask:",
    "run: — limits:",
    "run: — verify: judge:",
  ]);
});

test("a removed output limit does not prevent a command step from running", () => {
  const s = flow("1. [[builder]] — Check.\n   run: npm test\n   max_output_tokens: 1000").steps[0]!;
  assert.equal(s.run, "npm test");
  assert.equal(s.problems, undefined);
});

test("run: on a [[flow:…]] target is refused", () => {
  const s = flow(`1. [[flow:other]]\n   run: npm test`).steps[0]!;
  assert.ok(s.problems?.some((p) => p.startsWith("run: — [[flow:other]]")));
});

test("the checks a command step can use stay allowed", () => {
  for (const v of ["contains: ok", "matches: ^PASS", "file: workspace/storage/out.json", "test -s outputs/x"]) {
    const s = flow(`1. [[builder]]\n   run: npm test\n   verify: ${v}\n   output: json\n   each: items\n   when: READY`).steps[0]!;
    assert.equal(s.problems, undefined, v);
  }
});

test("a step without run: is untouched by the run: rules", () => {
  const s = flow(`1. [[writer]] — Draft it.\n   model: opus\n   verify: judge: it is good`).steps[0]!;
  assert.equal(s.run, undefined);
  assert.equal(s.problems, undefined);
});

test("the command pattern writes run: on the step, and refuses it beside a model option", async () => {
  const { applyPatternEdit } = await import("../src/flow-patterns.ts");
  const raw = "---\ntrigger: manual\n---\n\n1. [[builder]] — Build.\n2. [[writer]] — Write.\n   model: opus\n";
  const out = applyPatternEdit(raw, { op: "options", step: 0, set: { run: "npm ci && npm test" } });
  assert.match(out, /1\. \[\[builder\]\] — Build\.\n   run: npm ci && npm test\n2\./);
  assert.equal(applyPatternEdit(out, { op: "options", step: 0, set: { run: null } }), raw);
  assert.throws(() => applyPatternEdit(raw, { op: "options", step: 1, set: { run: "npm test" } }), /model: cannot go with run:/);
  assert.throws(() => applyPatternEdit(raw, { op: "options", step: 0, set: { run: "npm ci\nnpm test" } }), /one line/);
});
