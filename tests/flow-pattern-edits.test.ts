// Orchestration patterns as markdown edits (src/flow-patterns.ts). Every
// block the flow canvas offers, and every change to an agent's team, is
// applied and then round-tripped through the parser: the parse must say
// exactly what the pattern promised, and nothing else in the file may move —
// the prose, the comments, the other steps.
//
//   node --test tests/flow-pattern-edits.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import matter from "gray-matter";
import { parseFlow, AGENT_TEMPLATE } from "../src/store.ts";
import {
  applyPatternEdit,
  setStepOptions,
  setStepApprove,
  flowGroups,
  frontmatterList,
  editFrontmatterList,
  setFrontmatterScalar,
  newAgentFile,
  yamlScalar,
  stepSource,
  duplicateStep,
  pasteSteps,
} from "../src/flow-patterns.ts";
import { lintFlow } from "../src/flow-lint.ts";
import { checkFiles } from "../src/deploy.ts";

test("editing an inherited skills field creates an explicit allowlist, even after its last entry is removed", () => {
  const raw = "---\nname: writer\n---\nWrite.\n";
  assert.equal(matter(raw).data.skills, undefined);
  const added = editFrontmatterList(raw, "skills", "research", "add");
  assert.deepEqual(matter(added).data.skills, ["research"]);
  const removed = editFrontmatterList(added, "skills", "research", "remove");
  assert.deepEqual(matter(removed).data.skills, []);
});

const FLOW = `---
name: desk
trigger: schedule
schedule: "0 9 * * 1"   # Monday
---

Prose above the steps stays.

1. [[triage]] — sort the inbox
2. [[bugs]] — fix it
   case: BUG
2. [[docs]] — write it up
   case: DOCS
2. [[general]] — handle the rest
   else: true
3. [[writer]] — draft the digest
4. [[reviewer]] — review it
   loop: 3
   until: APPROVED
5. [[publisher]] — one post per line
   each: lines
   max: 5
   on-fail: [[fixer]]
6!. [[sender]] — send it
   ask: Which list?

Notes below the last step are prose.
`;

const parse = (raw: string) => parseFlow("desk.md", raw);

/** Everything outside the steps, byte for byte. */
const frame = (raw: string) => {
  const lines = raw.split("\n");
  return [lines.slice(0, 8).join("\n"), raw.slice(raw.indexOf("Notes below"))];
};

// ---------- palette blocks → markdown ----------

const onlyStep = (raw: string, agentName: string) => parse(raw).steps.find((s) => s.agent === agentName)!;

test("Chain: a new step in its own group at the drop column", () => {
  const out = applyPatternEdit(FLOW, { op: "insert", target: "editor", instruction: "tighten it", at: { rail: 4 } });
  const s = parse(out).steps;
  assert.deepEqual(flowGroups(s).map((g) => g.map((i) => s[i].agent)), [
    ["triage"], ["bugs", "docs", "general"], ["writer"], ["reviewer"], ["editor"], ["publisher"], ["sender"],
  ]);
  assert.equal(onlyStep(out, "editor").instruction, "tighten it");
  assert.deepEqual(frame(out), frame(FLOW));
});

test("Parallel: a new step joins an existing group", () => {
  const out = applyPatternEdit(FLOW, { op: "insert", target: "editor", at: { column: 2 } });
  const s = parse(out).steps;
  assert.equal(onlyStep(out, "editor").group, onlyStep(out, "writer").group);
  assert.equal(flowGroups(s).length, 6);
});

test("Run another flow: [[flow:x]] as a step", () => {
  const out = applyPatternEdit(FLOW, { op: "insert", target: "digest", subflow: true, at: { rail: 6 } });
  assert.match(out, /^7\. \[\[flow:digest\]\]$/m);
  assert.equal(parse(out).steps.at(-1)!.subflow, "digest");
});

test("Router: a triage step then one group of case:/else: branches", () => {
  const out = applyPatternEdit("1. [[writer]]\n", {
    op: "router",
    router: "triage",
    instruction: "reply BUG or DOCS",
    rail: 1,
    cases: [{ value: "BUG", target: "bugs" }, { value: "DOCS", target: "docs" }],
    else: "general",
  });
  assert.equal(out, "1. [[writer]]\n2. [[triage]] — reply BUG or DOCS\n3. [[bugs]]\n   case: BUG\n3. [[docs]]\n   case: DOCS\n3. [[general]]\n   else: true\n");
  const s = parse(out).steps;
  assert.deepEqual(s.map((x) => [x.agent, x.group, x.case ?? (x.else ? "else" : "")]), [
    ["writer", 1, ""], ["triage", 2, ""], ["bugs", 3, "BUG"], ["docs", 3, "DOCS"], ["general", 3, "else"],
  ]);
  assert.throws(() => applyPatternEdit("1. [[a]]\n", { op: "router", router: "t", rail: 1, cases: [] }), /at least one case/);
});

test("Fan-out: each: lines | items | rows of <path>, with max", () => {
  for (const each of ["lines", "items", "rows of ../../storage/leads.csv"]) {
    const out = applyPatternEdit(FLOW, { op: "options", step: 4, set: { each, max: "8" } });
    const s = onlyStep(out, "writer");
    assert.equal(s.each, each.split(" ")[0]);
    assert.equal(s.max, 8);
    assert.equal(s.problems, undefined);
    assert.match(out, new RegExp(`3\\. \\[\\[writer\\]\\] — draft the digest\\n   each: ${each.replace(/[./]/g, "\\$&")}\\n   max: 8\\n4\\.`));
  }
  assert.throws(() => applyPatternEdit(FLOW, { op: "options", step: 4, set: { each: "columns" } }), /lines, items, or rows/);
});

test("Evaluator loop: loop + until + verify: judge:, existing lines rewritten in place", () => {
  const out = applyPatternEdit(FLOW, { op: "options", step: 5, set: { loop: "2", until: "SHIP IT", verify: "judge: cites every source" } });
  const s = onlyStep(out, "reviewer");
  assert.equal(s.loop, 2);
  assert.equal(s.until, "SHIP IT");
  assert.equal(s.verify, "judge: cites every source");
  assert.match(out, /4\. \[\[reviewer\]\] — review it\n   loop: 2\n   until: SHIP IT\n   verify: judge: cites every source\n/);
  assert.throws(() => applyPatternEdit(FLOW, { op: "options", step: 5, set: { loop: "9" } }), /1 to 5/);
});

test("Approval gate: ! on, off, and approve: true for an optional step", () => {
  const on = applyPatternEdit(FLOW, { op: "approve", step: 4, on: true });
  assert.match(on, /^3!\. \[\[writer\]\] — draft the digest$/m);
  assert.equal(onlyStep(on, "writer").approve, true);
  const off = applyPatternEdit(on, { op: "approve", step: 4, on: false });
  assert.equal(off, FLOW);
  const optional = "1?. [[a]] — x\n";
  const gated = setStepApprove(optional, 0, true);
  assert.equal(gated, "1?. [[a]] — x\n   approve: true\n");
  assert.equal(parse(gated).steps[0].approve, true);
  assert.equal(parse(gated).steps[0].optional, true);
  assert.equal(setStepApprove(gated, 0, false), optional);
  const was = applyPatternEdit(FLOW, { op: "approve", step: 7, on: false });
  assert.match(was, /^6\. \[\[sender\]\] — send it$/m);
});

test("Ask a person before: ask: <question>, and cleared with null", () => {
  const out = applyPatternEdit(FLOW, { op: "options", step: 0, set: { ask: "Which inbox?" } });
  assert.equal(onlyStep(out, "triage").ask, "Which inbox?");
  assert.equal(applyPatternEdit(out, { op: "options", step: 0, set: { ask: null } }), FLOW);
});

test("Wait: wait: 30m and wait: event; a bad duration is refused", () => {
  const a = applyPatternEdit(FLOW, { op: "options", step: 4, set: { wait: "30m" } });
  assert.equal(onlyStep(a, "writer").waitSecs, 1800);
  const b = applyPatternEdit(a, { op: "options", step: 4, set: { wait: "event" } });
  assert.equal(onlyStep(b, "writer").waitFor, "event");
  assert.equal(onlyStep(b, "writer").waitSecs, undefined);
  assert.equal((b.match(/wait:/g) ?? []).length, 1, "rewritten in place, not added twice");
  assert.throws(() => applyPatternEdit(FLOW, { op: "options", step: 4, set: { wait: "soon" } }), /duration/);
});

test("Rescue: on-fail: [[agent]], replacing an existing one", () => {
  const out = applyPatternEdit(FLOW, { op: "options", step: 6, set: { "on-fail": "editor" } });
  assert.equal(onlyStep(out, "publisher").onFail, "editor");
  assert.match(out, /   on-fail: \[\[editor\]\]\n/);
  assert.equal((out.match(/on-fail/g) ?? []).length, 1);
  assert.throws(() => setStepOptions(FLOW, 6, { "on-fail": "Bad Name" }));
});

test("options land under the step, never after the prose below the last step", () => {
  const out = applyPatternEdit(FLOW, { op: "options", step: 7, set: { wait: "4h" } });
  assert.match(out, /   ask: Which list\?\n   wait: 4h\n\nNotes below/);
  assert.deepEqual(frame(out), frame(FLOW));
});

// ---------- dock actions → agent frontmatter ----------

const AGENT_MD = `---
name: lead   # the orchestrator
description: Runs the desk.
model: max
tools: [read, write]  # keep narrow
agents:
  - editor   # house style
subagents: [researcher]
---

# lead

Prose, with a colon: and a --- rule below.

---
`;

const bodyOf = (raw: string) => raw.slice(raw.indexOf("\n---\n", 4) + 5);

test("Orchestrator + workers: subagents: add/remove, flow style kept, comments and prose byte-for-byte", () => {
  const added = editFrontmatterList(AGENT_MD, "subagents", "writer", "add");
  assert.match(added, /^subagents: \[researcher, writer\]$/m);
  assert.deepEqual(matter(added).data.subagents, ["researcher", "writer"]);
  assert.equal(bodyOf(added), bodyOf(AGENT_MD));
  assert.equal(added.replace("subagents: [researcher, writer]", "subagents: [researcher]"), AGENT_MD, "only that line changed");
  assert.equal(editFrontmatterList(added, "subagents", "writer", "add"), added, "adding twice is a no-op");
  const removed = editFrontmatterList(added, "subagents", "writer", "remove");
  assert.equal(removed, AGENT_MD);
  const empty = editFrontmatterList(AGENT_MD, "subagents", "researcher", "remove");
  assert.match(empty, /^subagents: \[\]$/m);
  assert.deepEqual(matter(empty).data.subagents, []);
});

test("Consult: agents: in block style stays block style, comments kept", () => {
  const added = editFrontmatterList(AGENT_MD, "agents", "critic", "add");
  assert.match(added, /agents:\n  - editor   # house style\n  - critic\nsubagents/);
  assert.deepEqual(matter(added).data.agents, ["editor", "critic"]);
  assert.equal(editFrontmatterList(added, "agents", "critic", "remove"), AGENT_MD);
  const none = editFrontmatterList(AGENT_MD, "agents", "editor", "remove");
  assert.match(none, /^agents: \[\]\nsubagents/m);
  assert.deepEqual(matter(none).data.agents, []);
  assert.deepEqual(frontmatterList(AGENT_MD, "agents"), ["editor"]);
});

test("Can ask me: ask in tools:, trailing comment kept; an absent key is added before the fence", () => {
  const on = editFrontmatterList(AGENT_MD, "tools", "ask", "add");
  assert.match(on, /^tools: \[read, write, ask\]  # keep narrow$/m);
  assert.deepEqual(matter(on).data.tools, ["read", "write", "ask"]);
  assert.equal(editFrontmatterList(on, "tools", "ask", "remove"), AGENT_MD);
  const bare = "---\nname: x\n---\n\nBody.\n";
  const withTools = editFrontmatterList(bare, "tools", "ask", "add");
  assert.equal(withTools, "---\nname: x\ntools: [ask]\n---\n\nBody.\n");
  assert.equal(editFrontmatterList(bare, "tools", "ask", "remove"), bare);
  // [[wikilinks]] and quotes are the same name.
  assert.deepEqual(frontmatterList('---\nsubagents: ["[[a]]", \'b\']\n---\n', "subagents"), ["a", "b"]);
  assert.equal(editFrontmatterList('---\nsubagents: ["[[a]]", b]\n---\n', "subagents", "a", "remove"), "---\nsubagents: [b]\n---\n");
});

test("worker description: set, replaced (including a folded block), quoted when YAML needs it", () => {
  const set = setFrontmatterScalar("---\nname: w\nmodel: fast\n---\nBody: stays.\n", "description", "Finds sources: fast");
  assert.equal(set, '---\nname: w\ndescription: "Finds sources: fast"\nmodel: fast\n---\nBody: stays.\n');
  assert.equal(matter(set).data.description, "Finds sources: fast");
  const folded = "---\nname: w\ndescription: >\n  old words\n  more\nmodel: fast\n---\nB\n";
  assert.equal(setFrontmatterScalar(folded, "description", "New one"), "---\nname: w\ndescription: New one\nmodel: fast\n---\nB\n");
  assert.equal(setFrontmatterScalar(AGENT_MD, "description", "Leads."), AGENT_MD.replace("Runs the desk.", "Leads."));
  // Every line deeper than the key is its value's, blank lines inside included (Codex).
  for (const old of ["---\nname: w\nmodel:\n\n  max\neffort: low\n---\nB\n", "---\nname: w\nmodel: claude-\n  opus\neffort: low\n---\nB\n", "---\nname: w\n\"model\": |\n  max\n\n  more\n\neffort: low\n---\nB\n"]) {
    const next = setFrontmatterScalar(old, "model", "default");
    const data = matter(next).data;
    assert.equal(data.model, "default", next);
    assert.equal(data.effort, "low", next);
  }
  assert.equal(yamlScalar("yes"), '"yes"');
  assert.equal(yamlScalar("Plain words, fine"), "Plain words, fine");
  assert.equal(yamlScalar("# not a comment"), '"# not a comment"');
});

test("New agent: template answered, everything else as the template wrote it", async () => {
  const t = AGENT_TEMPLATE("scout");
  const out = newAgentFile(t, { description: "Scouts leads", model: "fast" });
  const m = matter(out);
  assert.equal(m.data.name, "scout");
  assert.equal(m.data.description, "Scouts leads");
  assert.equal(m.data.model, "fast");
  assert.equal(m.content, matter(t).content);
  assert.equal(newAgentFile(t, {}), t);
});

test("CRLF files keep CRLF", () => {
  const crlf = AGENT_MD.replace(/\n/g, "\r\n");
  const out = editFrontmatterList(crlf, "subagents", "w", "add");
  assert.ok(!/[^\r]\n/.test(out), "a bare LF crept in");
  assert.deepEqual(matter(out).data.subagents, ["researcher", "w"]);
});

// ---------- duplicate, copy, paste ----------

/** What `check` would call an error: the parser's per-step problems and
 *  the lint's errors. A copy or a paste may never add one. */
const errorCount = (raw: string) => {
  const f = parse(raw);
  return f.steps.flatMap((s) => s.problems ?? []).length + lintFlow(f).filter((w) => w.level === "error").length;
};
const shape = (raw: string) => {
  const s = parse(raw).steps;
  return flowGroups(s).map((g) => g.map((i) => s[i].agent));
};

test("stepSource: the step line and its indented options, never the prose after", () => {
  assert.equal(stepSource(FLOW, 6), "5. [[publisher]] — one post per line\n   each: lines\n   max: 5\n   on-fail: [[fixer]]");
  assert.equal(stepSource(FLOW, 7), "6!. [[sender]] — send it\n   ask: Which list?");
  assert.equal(stepSource(FLOW, 0), "1. [[triage]] — sort the inbox");
  assert.throws(() => stepSource(FLOW, 99), /no agent line/);
});

test("Duplicate: the copy runs beside the original, options and marker kept, nothing else moves", () => {
  const out = duplicateStep(FLOW, 6);
  assert.match(out, /(5\. \[\[publisher\]\] — one post per line\n   each: lines\n   max: 5\n   on-fail: \[\[fixer\]\]\n){2}6!\./);
  assert.deepEqual(shape(out)[4], ["publisher", "publisher"]);
  assert.deepEqual(frame(out), frame(FLOW));
  const s = parse(out).steps.filter((x) => x.agent === "publisher");
  assert.deepEqual(s.map((x) => [x.each, x.max, x.onFail]), [["lines", 5, "fixer"], ["lines", 5, "fixer"]]);
  // A case: branch copies into its own group, so it still routes.
  const c = duplicateStep(FLOW, 1);
  assert.deepEqual(shape(c)[1], ["bugs", "bugs", "docs", "general"]);
  const gate = duplicateStep(FLOW, 7);
  assert.equal(parse(gate).steps.filter((x) => x.agent === "sender" && x.approve && x.ask === "Which list?").length, 2);
  assert.ok(errorCount(out) <= errorCount(FLOW));
  assert.equal(applyPatternEdit(FLOW, { op: "duplicate", step: 6 }), out);
  assert.throws(() => duplicateStep(FLOW, 42), /no agent line 43/);
});

test("Paste: a copied step round-trips into the same flow at a rail, a column, first and last", () => {
  const src = stepSource(FLOW, 7);
  const first = pasteSteps(FLOW, src, { rail: 0 });
  assert.deepEqual(shape(first.text)[0], ["sender"]);
  assert.deepEqual(first.indices, [0]);
  const s0 = parse(first.text).steps[0];
  assert.equal(s0.approve, true);
  assert.equal(s0.ask, "Which list?");
  assert.match(first.text, /^1!\. \[\[sender\]\] — send it\n   ask: Which list\?$/m);
  assert.ok(errorCount(first.text) <= errorCount(FLOW));

  const last = pasteSteps(FLOW, src, { rail: 6 });
  assert.deepEqual(shape(last.text).at(-1), ["sender"]);
  assert.equal(shape(last.text).length, 7);
  assert.deepEqual(last.indices, [8]);

  const beside = pasteSteps(FLOW, stepSource(FLOW, 4), { column: 2 });
  assert.deepEqual(shape(beside.text)[2], ["writer", "writer"]);
  assert.deepEqual(beside.indices, [5]);
  assert.equal(applyPatternEdit(FLOW, { op: "paste", text: stepSource(FLOW, 4), at: { column: 2 } }), beside.text);

  // The prose above the steps and below the last one stays put.
  for (const t of [first.text, beside.text]) {
    assert.match(t, /Prose above the steps stays\.\n\n1/);
    assert.match(t, /   ask: Which list\?\n\nNotes below the last step are prose\.\n$/);
  }
});

test("Paste: several blocks keep their parallel groups, into a different flow", () => {
  const copied = [stepSource(FLOW, 1), stepSource(FLOW, 2), stepSource(FLOW, 3), stepSource(FLOW, 4)].join("\n");
  const other = "---\nname: other\n---\n\n1. [[intake]] — read it\n2. [[closer]] — wrap up\n\nTrailing prose.\n";
  const out = pasteSteps(other, `\n${copied}\n\n`, { rail: 1 });
  assert.deepEqual(shape(out.text), [["intake"], ["bugs", "docs", "general"], ["writer"], ["closer"]]);
  assert.deepEqual(out.indices, [1, 2, 3, 4]);
  const s = parse(out.text).steps;
  assert.deepEqual(s.slice(1, 4).map((x) => x.case ?? (x.else ? "else" : "")), ["BUG", "DOCS", "else"]);
  assert.match(out.text, /4\. \[\[closer\]\] — wrap up\n\nTrailing prose\.\n$/);
  assert.ok(errorCount(out.text) <= errorCount(other));
  // Into an empty flow.
  const empty = pasteSteps("---\nname: e\n---\n", copied, { rail: 0 });
  assert.deepEqual(shape(empty.text), [["bugs", "docs", "general"], ["writer"]]);
  // Indented copies (from a code block) are fine.
  const indented = pasteSteps(other, "  3. [[writer]] — x\n     retry: 2", { column: 0 });
  assert.equal(parse(indented.text).steps.find((x) => x.agent === "writer")!.retry, 2);
});

test("Paste refuses what is not copied steps, and what would add a check error", () => {
  assert.throws(() => pasteSteps(FLOW, "", { rail: 0 }), /nothing to paste/);
  assert.throws(() => pasteSteps(FLOW, "just some prose", { rail: 0 }), /not a copied agent line/);
  assert.throws(() => pasteSteps(FLOW, "1. [[writer]]\nloose prose", { rail: 0 }), /not a copied agent line/);
  assert.throws(() => pasteSteps(FLOW, stepSource(FLOW, 0), { column: 9 }), /no agents at number 10/);
  assert.throws(() => pasteSteps(FLOW, stepSource(FLOW, 0), { rail: 99 }), /no place/);
  // A verify: written as a sentence is a check error the flow did not have.
  assert.throws(() => pasteSteps(FLOW, "1. [[writer]]\n   verify: the reply names the file", { rail: 6 }), /would leave the flow with an error/);
  // A bad option inside the paste is the parser's problem, and refused.
  assert.throws(() => pasteSteps(FLOW, "1. [[writer]]\n   loop: 9", { rail: 6 }), /error/);
});

// Options the parser gives a step after a blank line (audit, 2026-10-01):
// Duplicate copied only the step line, so the options moved to the copy;
// Copy dropped them.
test("Duplicate and Copy take the options after a blank line too", () => {
  const f = "1. [[x]]\n2. [[a]]\n\n   approve: true\n   verify: contains: done\n3. [[b]]\n";
  assert.equal(stepSource(f, 1), "2. [[a]]\n   approve: true\n   verify: contains: done");
  const s = parse(duplicateStep(f, 1)).steps.filter((x) => x.agent === "a");
  assert.deepEqual(s.map((x) => [x.approve, x.verify]), [[true, "contains: done"], [true, "contains: done"]]);
});

test("CRLF: setting an option already there rewrites it, once, and the file stays CRLF", () => {
  const crlf = "1. [[x]] — go\r\n   retry: 1\r\n2. [[a]] — then\r\n";
  const out = setStepOptions(crlf, 0, { retry: "2" });
  assert.equal(out, "1. [[x]] — go\r\n   retry: 2\r\n2. [[a]] — then\r\n");
  assert.equal(parse(crlf).steps.length, 2);
  assert.equal(parse(out).steps[0].retry, 2);
});

// ---------- the agent's rules: every option a line may carry ----------

test("Rules: every option of an agent line is written and read back as set", () => {
  const out = applyPatternEdit("1. [[writer]] — draft it\n2. [[editor]] — tighten it\n", {
    op: "options",
    step: 1,
    set: {
      verify: "contains: Sources",
      retry: "{times: 2, model: sonnet, effort: high}",
      "on-fail": "writer",
      when: "READY",
      each: "rows of workspace/storage/a.csv",
      max: "8",
      parallel: "3",
      delegate: "writer, [[editor]]",
      ask: "Which tone?",
      preview: "draft/*.md,  draft/img.png",
      wait: "90s",
      timeout: "15m",
      max_turns: "20",
      limits: "{web.search: 10}",
      output: "json",
      schema: '{"type":"array"}',
      inputs: "workspace/storage/a.csv, workspace/knowledge/*.md",
      context: "inputs",
    },
  });
  const s = parseFlow("f.md", out).steps[1];
  assert.deepEqual(s.problems ?? [], []);
  assert.equal(s.verify, "contains: Sources");
  assert.equal(s.retry, 2);
  assert.equal(s.onFail, "writer");
  assert.equal(s.when, "READY");
  assert.equal(s.each, "rows");
  assert.equal(s.max, 8);
  assert.equal(s.parallel, 3);
  assert.deepEqual(s.delegate, ["writer", "editor"]);
  assert.match(out, /delegate: \[\[writer\]\], \[\[editor\]\]/);
  assert.equal(s.ask, "Which tone?");
  assert.deepEqual(s.preview, ["draft/*.md", "draft/img.png"]);
  assert.equal(s.waitSecs, 90);
  assert.equal(s.timeout, 900);
  assert.equal(s.maxTurns, 20);
  assert.deepEqual(s.limits, { "web.search": 10 });
  assert.deepEqual(s.retryModels, ["sonnet"]);
  assert.equal(s.retryEffort, "high");
  assert.equal(s.output, "json");
  assert.deepEqual(s.schema, { type: "array" });
  assert.deepEqual(s.inputs, ["storage/a.csv", "knowledge/*.md"]);
  assert.equal(s.context, "inputs");
  // The other line is untouched.
  assert.match(out, /^1\. \[\[writer\]\] — draft it\n2\. \[\[editor\]\] — tighten it\n/);
});

test("editing an instruction leaves a removed option alone, and the editor cannot set it", () => {
  const raw = "1. [[writer]] — draft it\n   max_output_tokens: 4000\n";
  assert.equal(applyPatternEdit(raw, { op: "instruction", step: 0, text: "rewrite it" }), raw.replace("draft it", "rewrite it"));
  assert.throws(() => applyPatternEdit(raw, { op: "options", step: 0, set: { max_output_tokens: "100" } as never }), /not an option/);
});

test("clearing legacy model and effort preserves same-named schema properties", () => {
  const raw = "1. [[writer]]\n   model: haiku\n   model: sonnet\n   effort: high\n   schema:\n     properties:\n       model: {type: string}\n       effort: {type: string}\n";
  const cleared = applyPatternEdit(raw, { op: "options", step: 0, set: { model: null, effort: null } });
  assert.equal(cleared, "1. [[writer]]\n   schema:\n     properties:\n       model: {type: string}\n       effort: {type: string}\n");
});

test("Rules: run:, reuse: and a cleared option; reuse on a writer is refused by the parser", () => {
  const cmd = applyPatternEdit("1. [[tester]] — test\n", { op: "options", step: 0, set: { run: "npm test" } });
  assert.equal(parseFlow("f.md", cmd).steps[0].run, "npm test");
  assert.equal(applyPatternEdit(cmd, { op: "options", step: 0, set: { run: null } }), "1. [[tester]] — test\n");
  assert.throws(() => applyPatternEdit("1. [[a]]\n", { op: "options", step: 0, set: { effort: "lots" } as never }), /not an option/);
  assert.throws(() => applyPatternEdit("1. [[a]]\n", { op: "options", step: 0, set: { context: "some" } }), /all or inputs/);
  assert.throws(() => applyPatternEdit("1. [[a]]\n", { op: "options", step: 0, set: { nope: "1" } as never }), /not an option/);
  assert.throws(() => applyPatternEdit("1. [[a]]\n", { op: "options", step: 0, set: { timeout: "soon" } }), /timeout/);
});

test("Rules: a schema YAML block is replaced and cleared whole, and its properties are not options", () => {
  const flow = "1. [[a]] — list them\n   output: json\n   schema:\n     type: object\n     required: [retry]\n     properties:\n       retry: {type: number}\n   retry: 1\n";
  const set = applyPatternEdit(flow, { op: "options", step: 0, set: { schema: '{"type":"array"}', retry: "2" } });
  assert.equal(set, "1. [[a]] — list them\n   output: json\n   schema: {\"type\":\"array\"}\n   retry: 2\n");
  const cleared = applyPatternEdit(flow, { op: "options", step: 0, set: { schema: null } });
  assert.equal(cleared, "1. [[a]] — list them\n   output: json\n   retry: 1\n");
});

test("Rules: a new problem is refused even when an old one goes in the same edit", () => {
  const flow = "1. [[a]]\n   retry: 9\n";
  assert.throws(() => applyPatternEdit(flow, { op: "options", step: 0, set: { retry: "1", wait: "soon" } }));
  assert.equal(parseFlow("f.md", applyPatternEdit(flow, { op: "options", step: 0, set: { retry: "1" } })).steps[0].retry, 1);
});

test("Optional: the ? marker on and off, keeping an approval gate in both orders", () => {
  const plain = "1. [[a]] — x\n";
  const opt = applyPatternEdit(plain, { op: "optional", step: 0, on: true });
  assert.equal(opt, "1?. [[a]] — x\n");
  assert.equal(applyPatternEdit(opt, { op: "optional", step: 0, on: false }), plain);
  // Approval first, then optional: the gate becomes approve: true.
  const gated = applyPatternEdit(plain, { op: "approve", step: 0, on: true });
  assert.equal(gated, "1!. [[a]] — x\n");
  const both = applyPatternEdit(gated, { op: "optional", step: 0, on: true });
  const s = parseFlow("f.md", both).steps[0];
  assert.equal(s.optional, true);
  assert.equal(s.approve, true);
  // Optional first, then approval: approve: true too.
  const both2 = applyPatternEdit(opt, { op: "approve", step: 0, on: true });
  assert.deepEqual([parseFlow("f.md", both2).steps[0].optional, parseFlow("f.md", both2).steps[0].approve], [true, true]);
  // Off keeps the gate.
  const off = applyPatternEdit(both, { op: "optional", step: 0, on: false });
  assert.deepEqual([parseFlow("f.md", off).steps[0].optional, parseFlow("f.md", off).steps[0].approve], [false, true]);
});

test("Instruction: the text after the agent's name, as one edit in a batch", () => {
  const out = applyPatternEdit("1. [[a]] — old\n   retry: 1\n", { op: "instruction", step: 0, text: "new words" });
  assert.equal(parseFlow("f.md", out).steps[0].instruction, "new words");
  assert.match(out, /retry: 1/);
  assert.throws(() => applyPatternEdit("1. [[a]]\n", { op: "instruction", step: 3, text: "x" }), /no agent line/);
});

// Codex review of the widened writer (13 Dec 2026): each one, as a case.
test("only an empty schema: takes a block; a deeper line under another option stays its own", () => {
  const raw = `---\nname: f\n---\n\n1. [[a]] — x\n   retry: 1\n     approve: true\n`;
  const out = applyPatternEdit(raw, { op: "options", step: 0, set: { retry: "2" } });
  assert.match(out, /retry: 2\n {5}approve: true/);
  assert.equal(parseFlow("f.md", out).steps[0].approve, true);
});

test("a schema block with a blank line inside is cleared whole", () => {
  const raw = `---\nname: f\n---\n\n1. [[a]] — x\n   output: json\n   schema:\n     type: object\n\n     required: [id]\n   retry: 1\n`;
  const out = applyPatternEdit(raw, { op: "options", step: 0, set: { schema: null } });
  assert.doesNotMatch(out, /required|type: object/);
  assert.match(out, /output: json\n {3}retry: 1/);
});

test("a comma inside a glob's braces stays the glob's own", () => {
  const raw = `---\nname: f\n---\n\n1. [[a]] — x\n`;
  const out = applyPatternEdit(raw, { op: "options", step: 0, set: { inputs: "workspace/storage/*.{csv,json}, workspace/a.md" } });
  assert.match(out, /inputs: workspace\/storage\/\*\.\{csv,json\}, workspace\/a\.md/);
});

test("an empty string clears on-fail and limits as null does", () => {
  const raw = `---\nname: f\n---\n\n1. [[a]] — x\n   on-fail: [[b]]\n   limits: {web.search: 3}\n`;
  const out = applyPatternEdit(raw, { op: "options", step: 0, set: { "on-fail": "", limits: "" } });
  assert.doesNotMatch(out, /on-fail|limits/);
});

test("an instruction edit replaces its wrapped lines and renumbers nothing", () => {
  const raw = `---\nname: f\n---\n\n10. [[a]] — first part\n    and its wrap\n    retry: 1\n\n20. [[b]] — y\n`;
  const out = applyPatternEdit(raw, { op: "instruction", step: 0, text: "new words" });
  assert.equal(out, `---\nname: f\n---\n\n10. [[a]] — new words\n    retry: 1\n\n20. [[b]] — y\n`);
  assert.equal(parseFlow("f.md", out).steps[0].instruction, "new words");
});

test("approve: false and else: false are written as given", () => {
  const raw = `---\nname: f\n---\n\n1!. [[a]] — x\n`;
  const out = applyPatternEdit(raw, { op: "options", step: 0, set: { approve: "false" } });
  assert.match(out, /approve: false/);
  assert.ok(!parseFlow("f.md", out).steps[0].approve);
});

test("a rule written twice: the set lands on what runs, a clear drops both", () => {
  const raw = `---\nname: f\n---\n\n1. [[a]] — x\n   retry: 1\n   retry: 2\n`;
  const set = applyPatternEdit(raw, { op: "options", step: 0, set: { retry: "3" } });
  assert.equal(parseFlow("f.md", set).steps[0].retry, 3);
  assert.equal(set.match(/retry:/g)?.length, 1);
  const cleared = applyPatternEdit(raw, { op: "options", step: 0, set: { retry: null } });
  assert.doesNotMatch(cleared, /retry:/);
});

test("Review and repeat inserts a worker and bounded critic atomically", () => {
  const out = applyPatternEdit(FLOW, {
    op: "review", rail: 5, worker: "drafter", workerInstruction: "Draft it", critic: "verifier",
    criticInstruction: "Check every source.",
  });
  const draft = onlyStep(out, "drafter");
  const critic = onlyStep(out, "verifier");
  assert.equal(draft.instruction, "Draft it");
  assert.equal(critic.group, draft.group + 1);
  assert.equal(critic.loop, 2);
  assert.equal(critic.until, "APPROVED");
  assert.match(critic.instruction!, /Check every source.*APPROVED.*line of its own/);
  assert.deepEqual(frame(out), frame(FLOW));
  assert.throws(() => applyPatternEdit(FLOW, { op: "review", rail: 5, worker: "a", critic: "b", until: " " }), /approval marker/);
  assert.throws(() => applyPatternEdit(FLOW, { op: "review", rail: 5, worker: "a", critic: "b", loop: 6 }), /1 to 5/);
});

test("Compare keep repeated candidate slots and their individual instructions in order", () => {
  const edit = {
    op: "compare", rail: 0, candidates: [
      { target: "writer", instruction: "Use prose" },
      { target: "writer", instruction: "Use bullets" },
    ], judge: "editor", judgeInstruction: "Prefer citations.", mode: "pick",
  } as const;
  const candidates = [...edit.candidates];
  for (const mode of ["pick", "combine"] as const) {
    const parsed = parse(applyPatternEdit("", { ...edit, candidates, mode })).steps;
    assert.deepEqual(parsed.slice(0, 2).map((s) => [s.agent, s.group, s.instruction, s.optional]), [
      ["writer", 1, "Use prose", false], ["writer", 1, "Use bullets", false],
    ]);
    assert.equal(parsed[2].group, 2);
    assert.match(parsed[2].instruction!, mode === "pick" ? /Prefer citations.*Pick one/ : /Prefer citations.*Combine the best/);
  }
  assert.throws(() => applyPatternEdit("", { ...edit, candidates: candidates.slice(0, 1) }), /2 to 4/);
  assert.throws(() => applyPatternEdit("", { ...edit, candidates, judgeInstruction: "" }), /rubric/);
});

test("Choose workers and Run together round-trip their groups and agent instructions", () => {
  const workers = parse(applyPatternEdit("", {
    op: "workers", rail: 0, coordinator: "lead", instruction: "Choose for each request",
    roster: ["writer", "editor"], summary: { target: "publisher", instruction: "Summarize their work" },
  })).steps;
  assert.deepEqual(workers.map((s) => [s.agent, s.group, s.instruction, s.delegate]), [
    ["lead", 1, "Choose for each request", ["writer", "editor"]],
    ["publisher", 2, "Summarize their work", undefined],
  ]);
  const parallel = parse(applyPatternEdit("", {
    op: "parallel", rail: 0, targets: [{ target: "writer", instruction: "Draft" }, { target: "editor" }, { target: "reviewer" }],
  })).steps;
  assert.deepEqual(parallel.map((s) => [s.agent, s.group]), [["writer", 1], ["editor", 1], ["reviewer", 1]]);
  assert.equal(parallel[0].instruction, "Draft");
  assert.throws(() => applyPatternEdit("", { op: "parallel", rail: 0, targets: [{ target: "a" }] }), /at least two/);
  assert.throws(() => applyPatternEdit("", { op: "workers", rail: 0, coordinator: "lead", roster: [] }), /1 to 5/);
});

test("Router can read a preceding group with any number of cases", () => {
  const cases = ["one", "two", "three", "four"].map((value) => ({ value, target: value }));
  const edit = { op: "router", rail: 1, cases, else: "other" } as const;
  const out = parse(applyPatternEdit("1. [[writer]]\n1. [[checker]]\n", edit)).steps;
  assert.deepEqual(out.map((s) => s.group), [1, 1, 2, 2, 2, 2, 2]);
  assert.deepEqual(out.slice(2, 6).map((s) => s.case), cases.map((c) => c.value));
  assert.ok(out[6].else);
  for (const raw of ["1. [[lead]]\n   delegate: [[writer]]\n", "1. [[flow:nested]]\n"]) {
    assert.throws(() => applyPatternEdit(raw, edit), /not eligible/);
  }
  assert.throws(() => applyPatternEdit("", { ...edit, rail: 0 }), /not eligible/);
});

test("Router inserts branches immediately after the selected decision step's group", () => {
  const raw = "1. [[research]]\n2. [[decide]]\n2. [[peer]]\n3. [[summarize]]\n";
  const edit = {
    op: "router", rail: 3, step: 1, cases: [{ value: "READY", target: "publish" }],
  } as const;
  const out = parse(applyPatternEdit(raw, edit)).steps;
  assert.deepEqual(out.map((s) => [s.agent, s.group]), [
    ["research", 1], ["decide", 2], ["peer", 2], ["publish", 3], ["summarize", 4],
  ]);
  assert.throws(() => applyPatternEdit(raw, { ...edit, step: 9 }), /existing decision step/);
  assert.throws(() => applyPatternEdit(raw, { ...edit, router: "new-decider" }), /existing decision step/);
});

test("Gap helpers attach gates and fallback to the selected group, or insert a complete new step", () => {
  const approval = applyPatternEdit(FLOW, { op: "gap", action: "approval", rail: 2 });
  assert.equal(onlyStep(approval, "writer").approve, true);
  const overridden = "1!. [[writer]]\n   approve: false\n";
  assert.equal(parse(applyPatternEdit(overridden, { op: "gap", action: "approval", rail: 0 })).steps[0].approve, true);
  const ask = applyPatternEdit("", { op: "gap", action: "ask", rail: 0, add: { target: "writer" }, question: "Which draft?" });
  assert.equal(onlyStep(ask, "writer").ask, "Which draft?");
  const wait = applyPatternEdit(FLOW, { op: "gap", action: "wait", rail: 6, add: { target: "writer-next" }, wait: "event" });
  assert.equal(onlyStep(wait, "writer-next").waitFor, "event");
  const fallback = { op: "gap", action: "fallback", rail: 2, target: "backup" } as const;
  assert.throws(() => applyPatternEdit(FLOW, fallback), /preceding group/);
  assert.equal(onlyStep(applyPatternEdit(FLOW, { ...fallback, step: 2 }), "docs").onFail, "backup");
  assert.throws(() => applyPatternEdit(FLOW, { ...fallback, step: 4 }), /preceding group/);
  const command = applyPatternEdit(FLOW, { op: "gap", action: "command", rail: 6, target: "checker", command: "node check.mjs" });
  assert.equal(onlyStep(command, "checker").run, "node check.mjs");
  assert.throws(() => applyPatternEdit(FLOW, { op: "gap", action: "command", rail: 6, target: "checker", command: "one\ntwo" }), /one line/);
});

test("Atomic presets refuse to insert into the groups a route or loop connects", () => {
  for (const rail of [1, 3]) {
    assert.throws(() => applyPatternEdit(FLOW, { op: "parallel", rail, targets: [{ target: "a" }, { target: "b" }] }), /route or loop/);
    assert.throws(() => applyPatternEdit(FLOW, { op: "gap", action: "command", rail, target: "a", command: "pwd" }), /route or loop/);
    assert.throws(() => applyPatternEdit(FLOW, { op: "router", rail, router: "a", cases: [{ value: "yes", target: "b" }] }), /route or loop/);
  }
});

test("Pattern insertion preserves upstream results for conditions and fan-outs", () => {
  const edit = { op: "parallel", rail: 1, targets: [{ target: "a" }, { target: "b" }] } as const;
  const flow = (option: string) => `1. [[writer]]\n   output: json\n2. [[reader]]\n   ${option}\n`;
  for (const option of ["when: APPROVED", "when: ROWS", "each: lines"]) {
    assert.throws(() => applyPatternEdit(flow(option), edit), /result condition|result fan-out/);
  }
  for (const option of ["when: rows of storage/items.csv", "each: rows of storage/items.csv"]) {
    assert.deepEqual(parse(applyPatternEdit(flow(option), edit)).steps.map((s) => s.agent), ["writer", "a", "b", "reader"]);
  }
});

test("A first group cannot supply a route marker past a silent step", () => {
  const flow = "1. [[writer]]\n   run: true\n2. [[reader]]\n   case: READY\n2. [[backup]]\n   else:\n";
  const edit = { op: "gap", action: "command", rail: 0, target: "writer", command: "echo READY" } as const;
  assert.throws(() => applyPatternEdit(flow, edit), /dependent route/);
});

test("The router preset refuses to bind to a group whose only required step is a command", () => {
  const flow = "1. [[classifier]]\n2. [[command]]\n   run: true\n2?. [[optional]]\n";
  const edit = { op: "router", rail: 2, cases: [{ value: "READY", target: "reader" }] } as const;
  assert.throws(() => applyPatternEdit(flow, edit), /preceding group can finish silently/);
  assert.equal(onlyStep(applyPatternEdit(flow, { ...edit, router: "decider" }), "reader").case, "READY");
});

test("Pattern insertion allows a text-only parallel group before a JSON fan-out", () => {
  const flow = "1. [[producer]]\n   output: json\n2. [[worker]]\n   each: items\n";
  const out = applyPatternEdit(flow, { op: "parallel", rail: 1, targets: [{ target: "a" }, { target: "b" }] });
  assert.deepEqual(parse(out).steps.map((s) => [s.agent, s.group, s.output, s.each]), [
    ["producer", 1, "json", undefined],
    ["a", 2, undefined, undefined],
    ["b", 2, undefined, undefined],
    ["worker", 3, undefined, "items"],
  ]);
});

test("Pattern insertion protects routing across groups that can be skipped", () => {
  const edit = { op: "parallel", rail: 1, targets: [{ target: "a" }, { target: "b" }] } as const;
  const prefix = "1. [[classifier]]\n2. [[reader]]\n   when: rows of storage/items.csv\n3. [[worker]]\n   each: rows of storage/items.csv\n";
  for (const option of ["when: READY", "case: READY"]) {
    assert.throws(() => applyPatternEdit(`${prefix}4. [[publisher]]\n   ${option}\n`, edit), /route or loop/);
    const flow = `${prefix}3. [[fallback]]\n   output: json\n4. [[publisher]]\n   ${option}\n`;
    assert.equal(onlyStep(applyPatternEdit(flow, edit), "publisher").group, 5);
  }
});

test("Pattern insertion protects routing across silent command and model groups", () => {
  const edit = { op: "parallel", rail: 1, targets: [{ target: "a" }, { target: "b" }] } as const;
  for (const command of ["   run: true\n", ""]) {
    for (const option of ["case: READY", "when: READY"]) {
      const flow = `1. [[decider]]\n2. [[silent]]\n${command}3. [[publisher]]\n   ${option}\n`;
      assert.throws(() => applyPatternEdit(flow, edit), /route or loop/);
    }
  }
});

test("Gate edits refuse approval and event waits together unless the gate is replaced", () => {
  const approval = { op: "gap", action: "approval", rail: 0 } as const;
  const wait = { op: "gap", action: "wait", rail: 0, wait: "EVENT" } as const;
  const withEvent = "1. [[writer]]\n   wait: event\n";
  for (const edit of [approval, { op: "approve", step: 0, on: true }, { op: "options", step: 0, set: { approve: "true" } }] as const) {
    assert.throws(() => applyPatternEdit(withEvent, edit), /approval cannot be combined with wait: event/);
  }
  for (const withApproval of ["1!. [[writer]]\n", "1?. [[writer]]\n   approve: true\n"]) {
    assert.throws(() => applyPatternEdit(withApproval, wait), /approval cannot be combined with wait: event/);
    const delay = onlyStep(applyPatternEdit(withApproval, { ...wait, wait: "90s" }), "writer");
    assert.equal(delay.approve, true);
    assert.equal(delay.waitSecs, 90);
    const event = applyPatternEdit(withApproval, { op: "options", step: 0, set: { approve: "false", wait: "event" } });
    assert.equal(onlyStep(event, "writer").approve, false);
    assert.equal(onlyStep(event, "writer").waitFor, "event");
  }
  const replaced = onlyStep(applyPatternEdit(withEvent, { op: "options", step: 0, set: { wait: null, approve: "true" } }), "writer");
  assert.equal(replaced.approve, true);
  assert.equal(replaced.waitFor, undefined);
});

test("Gate edits reject questions combined with event waits in either order", () => {
  const ask = { op: "gap", action: "ask", rail: 0, question: "Which draft?" } as const;
  const wait = { op: "gap", action: "wait", rail: 0, wait: "EVENT" } as const;
  assert.throws(() => applyPatternEdit("1. [[writer]]\n   wait: event\n", ask), /ask: cannot be combined with wait: event/);
  const withAsk = applyPatternEdit("1. [[writer]]\n", ask);
  assert.throws(() => applyPatternEdit(withAsk, wait), /ask: cannot be combined with wait: event/);
  const withDelay = onlyStep(applyPatternEdit(withAsk, { ...wait, wait: "90s" }), "writer");
  assert.equal(withDelay.ask, "Which draft?");
  assert.equal(withDelay.waitSecs, 90);
});

test("Hand-written conflicting gates warn in check and new approval plus ask edits are refused", () => {
  const flows = [
    ["1!. [[writer]]\n   wait: event\n", "approval cannot be combined with wait: event"],
    ["1. [[writer]]\n   approve: true\n   wait: EVENT\n", "approval cannot be combined with wait: event"],
    ["1. [[writer]]\n   ask: Which draft?\n   wait: event\n", "ask: cannot be combined with wait: event"],
    ["1!. [[writer]]\n   ask: Which draft?\n", "approval cannot be combined with ask:"],
  ] as const;
  for (const [content, message] of flows) {
    const findings = checkFiles([{ path: "flows/desk.md", content }]);
    assert.equal(findings.find((f) => f.message === message)?.level, "warn", content);
  }
  const ask = "1. [[writer]]\n   ask: Which draft?\n";
  assert.throws(() => setStepApprove(ask, 0, true), /approval cannot be combined with ask:/);
  assert.throws(() => setStepOptions("1!. [[writer]]\n", 0, { ask: "Which draft?" }), /approval cannot be combined with ask:/);
  assert.doesNotThrow(() => setStepOptions(ask, 0, { ask: null, approve: "true" }));
});

test("Making a step optional preserves its existing approval and question gates", () => {
  const raw = "1!. [[writer]]\n   ask: Which draft?\n";
  const out = applyPatternEdit(raw, { op: "optional", step: 0, on: true });
  assert.equal(out, "1?. [[writer]]\n   ask: Which draft?\n   approve: true\n");
  const step = onlyStep(out, "writer");
  assert.equal(step.optional, true);
  assert.equal(step.approve, true);
  assert.equal(step.ask, "Which draft?");
});

test("Review preset rejects approval markers the runner would strip", () => {
  const edit = { op: "review", rail: 0, worker: "writer", critic: "editor" } as const;
  for (const until of ["APPROVED!", "**APPROVED**", "'APPROVED.'"]) {
    assert.throws(() => applyPatternEdit("", { ...edit, until }), /approval marker.*punctuation/);
  }
  const critic = onlyStep(applyPatternEdit("", { ...edit, until: '"READY: SHIP"' }), "editor");
  assert.equal(critic.until, "READY: SHIP");
  assert.match(critic.instruction!, /write "READY: SHIP" on a line of its own/);
});

test("Review preset rejects markers that could resolve to workspace paths", () => {
  const edit = { op: "review", rail: 0, worker: "writer", critic: "editor" } as const;
  assert.throws(() => applyPatternEdit("", { ...edit, until: "[[storage]]" }), /approval marker.*wiki link/);
});
