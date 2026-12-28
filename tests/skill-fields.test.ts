// Skills written for Claude Code or Codex (FOL-799): who may start one, the
// text the model chooses it by, Codex's agents/openai.yaml, and what check
// says about the fields foldrun does not act on in a skill.
//
//   node --test tests/skill-fields.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { discoverSkills, applicableSkills } from "../src/runner.ts";
import { readSkillFront, skillFlag, skillInvoke, skillChooseText, readCodexSkillYaml, codexSkillYamlProblem, skillPortability, SKILL_FIELDS_ELSEWHERE, SKILL_FIELDS_KODER_ONLY, splitSkillArgs, skillList, skillArgNames, expandSkillBody, skillToolLimit, skillToolRefusal } from "../src/skill-fields.ts";
import { execFileSync } from "node:child_process";
import { frontmatterProblems } from "../src/frontmatter-schema.ts";
import { FRONTMATTER } from "../src/frontmatter-fields.ts";
import { scanFiles } from "../src/scan.ts";

test("a flag reads as Claude Code reads one: true/false, yes/no, on/off, 1/0, any case", () => {
  for (const v of [true, "true", "Yes", "ON", "1", 1]) assert.equal(skillFlag(v), true, String(v));
  for (const v of [false, "false", "No", "off", "0", 0]) assert.equal(skillFlag(v), false, String(v));
  for (const v of [undefined, null, "maybe", 2, {}]) assert.equal(skillFlag(v), undefined, String(v));
});

test("who may start a skill, from Claude Code's two fields and Codex's policy", () => {
  assert.equal(skillInvoke({}), "both");
  assert.equal(skillInvoke({ "disable-model-invocation": true }), "person");
  assert.equal(skillInvoke({ "disable-model-invocation": "yes" }), "person");
  assert.equal(skillInvoke({ "user-invocable": false }), "model");
  assert.equal(skillInvoke({ "disable-model-invocation": true, "user-invocable": "off" }), "nobody");
  assert.equal(skillInvoke({}, { allowImplicit: false }), "person");
  assert.equal(skillInvoke({}, { allowImplicit: true }), "both");
  assert.equal(skillInvoke({ "disable-model-invocation": "maybe" }), "both", "a value no reader takes changes nothing");
});

test("when_to_use joins the description; no description, nothing to choose by", () => {
  assert.equal(skillChooseText({ description: "Deploys the app." }), "Deploys the app.");
  assert.equal(skillChooseText({ description: "Deploys the app.", when_to_use: "the person says ship it" }), "Deploys the app. When to use: the person says ship it");
  assert.equal(skillChooseText({ description: "Deploys the app", when_to_use: "ship it" }), "Deploys the app — When to use: ship it");
  assert.equal(skillChooseText({ when_to_use: "ship it" }), "");
});

test("Codex's agents/openai.yaml: label, short note and policy; a broken file reads as nothing", () => {
  const yaml = 'interface:\n  display_name: "Weather"\n  short_description: "Rain timing"\n  brand_color: "#3B82F6"\npolicy:\n  allow_implicit_invocation: false\n';
  assert.deepEqual(readCodexSkillYaml(yaml), { displayName: "Weather", shortDescription: "Rain timing", allowImplicit: false });
  assert.deepEqual(readCodexSkillYaml("interface: [unclosed"), {});
  assert.deepEqual(readCodexSkillYaml(""), {});
});

function fixture(skills: Record<string, { md: string; codex?: string }>): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-skill-fields-"));
  for (const [name, { md, codex }] of Object.entries(skills)) {
    fs.mkdirSync(path.join(root, "skills", name, "agents"), { recursive: true });
    fs.writeFileSync(path.join(root, "skills", name, "SKILL.md"), md);
    if (codex) fs.writeFileSync(path.join(root, "skills", name, "agents", "openai.yaml"), codex);
  }
  return root;
}

test("the runner never offers a person-only skill to the model, even one skills: names", () => {
  const root = fixture({
    deploy: { md: "---\nname: deploy\ndescription: Ship it.\ndisable-model-invocation: true\n---\nGo.\n" },
    weather: { md: "---\nname: weather\ndescription: Look up the weather.\n---\n", codex: 'interface:\n  display_name: "Weather"\npolicy:\n  allow_implicit_invocation: false\n' },
    background: { md: "---\nname: background\ndescription: House style.\nuser-invocable: false\nwhen_to_use: writing anything\n---\n" },
    plain: { md: "---\nname: plain\ndescription: Plain.\n---\n" },
  });
  try {
    const found = discoverSkills(root);
    const by = Object.fromEntries(found.map((s) => [s.name, s]));
    assert.equal(by.deploy!.invoke, "person");
    assert.equal(by.weather!.invoke, "person");
    assert.equal(by.weather!.label, "Weather");
    assert.equal(by.background!.invoke, "model");
    assert.equal(by.background!.description, "House style. When to use: writing anything");
    assert.equal(by.plain!.invoke, "both");
    assert.deepEqual(applicableSkills(found, null, []).map((s) => s.name), ["background", "plain"]);
    assert.deepEqual(applicableSkills(found, ["deploy", "plain"], []).map((s) => s.name), ["plain"]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("check: every Claude Code skill field is known; the ones not acted on name their foldrun home", () => {
  const front = {
    name: "x",
    description: "X.",
    when_to_use: "always",
    "argument-hint": "[n]",
    "disable-model-invocation": "yes",
    model: "opus",
    context: "fork",
    agent: "Explore",
    hooks: { PreToolUse: [] },
    "allowed-tools": "Bash(git:*) Read",
  };
  const problems = frontmatterProblems("skill", front, () => null);
  assert.deepEqual(problems.filter((p) => p.rule === "config/unknown-field" || p.rule === "config/wrong-type"), []);
  const notes = problems.filter((p) => p.rule === "skill/portability");
  assert.deepEqual(notes.map((p) => p.key).sort(), ["agent", "allowed-tools", "context", "hooks", "model"]);
  assert.ok(notes.every((p) => p.level === "info"));
  assert.match(notes.find((p) => p.key === "model")!.message, /`model:`/);
  // Every field the portability list names is in the one schema.
  const known = new Set(FRONTMATTER.skill.map((f) => f.key));
  for (const key of [...Object.keys(SKILL_FIELDS_ELSEWHERE), ...Object.keys(SKILL_FIELDS_KODER_ONLY)]) assert.ok(known.has(key), key);
  assert.deepEqual(skillPortability({ description: "x" }), []);
});

test("check: a skill nobody may start is reported", () => {
  const problems = frontmatterProblems("skill", { description: "x", "disable-model-invocation": true, "user-invocable": false }, () => null);
  assert.ok(problems.some((p) => p.rule === "skill/config" && p.level === "warn"));
});

test("openai.yaml that opens with the YAML marker `---` (or closes with `...`) still reads (Codex review)", () => {
  assert.deepEqual(readCodexSkillYaml("---\npolicy:\n  allow_implicit_invocation: false\n"), { allowImplicit: false });
  assert.deepEqual(readCodexSkillYaml("---\npolicy:\n  allow_implicit_invocation: false\n...\n"), { allowImplicit: false });
  assert.deepEqual(readCodexSkillYaml("# a comment\n\n---\npolicy:\n  allow_implicit_invocation: false\n"), { allowImplicit: false });
});

test("an unreadable openai.yaml leaves that skill on its SKILL.md and stops nothing else (Codex review)", () => {
  const root = fixture({ a: { md: "---\nname: a\ndescription: A.\n---\n" }, b: { md: "---\nname: b\ndescription: B.\n---\n" } });
  try {
    fs.mkdirSync(path.join(root, "skills", "a", "agents", "openai.yaml"));
    assert.deepEqual(discoverSkills(root).map((s) => [s.name, s.invoke]), [["a", "both"], ["b", "both"]]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("check: a misspelt flag is reported; the Codex policy counts toward 'nobody'; flat skills are checked (Codex review)", () => {
  const typo = frontmatterProblems("skill", { description: "x", "disable-model-invocation": "ture" }, () => null);
  assert.ok(typo.some((p) => p.rule === "config/invalid-value" && p.key === "disable-model-invocation"));
  assert.deepEqual(frontmatterProblems("skill", { description: "x", "user-invocable": "no" }, () => null).filter((p) => p.rule === "config/invalid-value"), []);
  const scanned = scanFiles([
    { path: "skills/w/SKILL.md", content: "---\nname: w\ndescription: W.\nuser-invocable: false\n---\nx\n" },
    { path: "skills/w/agents/openai.yaml", content: "policy:\n  allow_implicit_invocation: false\n" },
    { path: "skills/flat.md", content: "---\nname: flat\ndescription: F.\nmodel: opus\n---\nx\n" },
    { path: "skills/README.md", content: "# Our skills\n" },
    { path: "hooks/skills/hook.md", content: "---\non: tool.before\n---\nx\n" },
    { path: "knowledge/skills/onboarding.md", content: "---\ntitle: Onboarding\nmodel: opus\n---\nx\n" },
  ]);
  assert.deepEqual(scanned.filter((f) => f.file.startsWith("knowledge/") || (f.file.startsWith("hooks/") && /skill/.test(f.rule))), [], "a hook or a note in a folder named skills is not a skill");
  assert.ok(scanned.some((f) => f.rule === "skill/config" && f.file === "skills/w/SKILL.md" && /allow_implicit_invocation/.test(f.message)));
  assert.ok(scanned.some((f) => f.rule === "skill/portability" && f.file === "skills/flat.md"));
  assert.deepEqual(scanned.filter((f) => f.file === "skills/README.md"), [], "a flat file with no frontmatter beside the skills is not reported");
});

test("check: an openai.yaml whose policy cannot be read is reported; a recovered skill is still checked; flat roots only (Codex round 3)", () => {
  assert.match(String(codexSkillYamlProblem("policy:\n  allow_implicit_invocation: flase\n")), /not true or false/);
  assert.match(String(codexSkillYamlProblem("policy: [unclosed")), /not YAML/);
  assert.equal(codexSkillYamlProblem("interface:\n  display_name: W\n"), null);
  const scanned = scanFiles([
    { path: "skills/w/SKILL.md", content: "---\nname: w\ndescription: W.\n---\nx\n" },
    { path: "skills/w/agents/openai.yaml", content: "policy:\n  allow_implicit_invocation: flase\n" },
    { path: "skills/r/SKILL.md", content: "---\nname: r\ndescription: Use when: shipping\ndisable-model-invocation: true\nuser-invocable: false\n---\nx\n" },
    { path: "agents/reviewer/.agents/skills/release.md", content: "---\ndescription: R.\nmodel: opus\n---\nx\n" },
  ]);
  assert.ok(scanned.some((f) => f.rule === "skill/config" && f.file === "skills/w/agents/openai.yaml"));
  assert.ok(scanned.some((f) => f.rule === "skill/config" && f.file === "skills/r/SKILL.md" && /nobody/.test(f.message)));
  assert.deepEqual(scanned.filter((f) => f.file.startsWith("agents/reviewer/") && f.rule === "skill/portability"), []);
});

test("a sidecar that is a FIFO is refused, not waited on", { skip: process.platform === "win32" }, () => {
  const root = fixture({ a: { md: "---\nname: a\ndescription: A.\n---\n" } });
  try {
    execFileSync("mkfifo", [path.join(root, "skills", "a", "agents", "openai.yaml")]);
    assert.deepEqual(discoverSkills(root).map((s) => [s.name, s.invoke]), [["a", "both"]]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("check on a sidecar: never throws on an odd value, applies the size cap, honours its own ignore, only beside a real skill (Codex round 4)", () => {
  assert.match(String(codexSkillYamlProblem("policy:\n  allow_implicit_invocation:\n    toString: 1\n")), /is not true or false/);
  assert.match(String(codexSkillYamlProblem("policy:\n  - allow_implicit_invocation: false\n")), /`policy:` is not a map/);
  const big = "policy:\n  allow_implicit_invocation: false\n" + "# pad\n".repeat(20_000);
  assert.deepEqual(readCodexSkillYaml(big), {});
  assert.match(String(codexSkillYamlProblem(big)), /larger than/);
  const scanned = scanFiles([
    { path: "skills/w/SKILL.md", content: "---\nname: w\ndescription: W.\n---\nx\n" },
    { path: "skills/w/agents/openai.yaml", content: "# foldrun-ignore-file skill/config: we know\npolicy:\n  allow_implicit_invocation: flase\n" },
    { path: "knowledge/examples/SKILL.md", content: "---\ndescription: example\n---\n" },
    { path: "knowledge/examples/agents/openai.yaml", content: "policy:\n  allow_implicit_invocation: flase\n" },
  ]);
  assert.deepEqual(scanned.filter((f) => f.rule === "skill/config" && f.file.endsWith("openai.yaml")), []);
});

test("sidecar: the cap is in UTF-8 bytes; a value is never echoed; a flat skills/SKILL.md has no sidecar (Codex round 5)", () => {
  const head = "policy:\n  allow_implicit_invocation: false\n# ";
  const multibyte = head + "é".repeat(Math.ceil((64 * 1024 - head.length) / 2) + 10) + "\n";
  assert.ok(multibyte.length <= 64 * 1024 && Buffer.byteLength(multibyte) > 64 * 1024);
  assert.deepEqual(readCodexSkillYaml(multibyte), {});
  assert.match(String(codexSkillYamlProblem(multibyte)), /larger than/);
  const pasted = "PASTEDVALUE";
  assert.doesNotMatch(String(codexSkillYamlProblem(`policy:\n  allow_implicit_invocation: ${pasted}\n`)), new RegExp(pasted));
  assert.doesNotMatch(JSON.stringify(frontmatterProblems("skill", { description: "x", "user-invocable": pasted }, () => null)), new RegExp(pasted));
  const scanned = scanFiles([
    { path: "skills/SKILL.md", content: "---\ndescription: flat one named SKILL.\nuser-invocable: false\n---\nx\n" },
    { path: "skills/agents/openai.yaml", content: "policy:\n  allow_implicit_invocation: false\n" },
  ]);
  assert.deepEqual(scanned.filter((f) => f.rule === "skill/config"), []);
});

test("sidecar: only in roots the runtime reads; a UTF-16 one is reported (Codex round 6)", () => {
  const utf16 = Buffer.from("policy:\n  allow_implicit_invocation: false\n", "utf16le").toString("latin1");
  const scanned = scanFiles([
    { path: "knowledge/examples/skills/deploy/SKILL.md", content: "---\ndescription: example\n---\n" },
    { path: "knowledge/examples/skills/deploy/agents/openai.yaml", content: "policy:\n  allow_implicit_invocation: flase\n" },
    { path: "library/skills/w/SKILL.md", content: "---\nname: w\ndescription: W.\n---\nx\n" },
    { path: "library/skills/w/agents/openai.yaml", content: "\u0000" + utf16 },
  ]);
  assert.deepEqual(scanned.filter((f) => f.file.startsWith("knowledge/") && f.rule === "skill/config"), []);
  assert.ok(scanned.some((f) => f.rule === "skill/config" && f.file === "library/skills/w/agents/openai.yaml" && /NUL bytes/.test(f.message)));
});

test("sidecar: a skill named build is read, not called binary; an empty policy value is reported; doc examples are not skills (Codex round 7)", () => {
  assert.match(String(codexSkillYamlProblem("policy:\n  allow_implicit_invocation:\n")), /not true or false/);
  assert.equal(codexSkillYamlProblem("policy:\n  other: 1\n"), null);
  const scanned = scanFiles([
    { path: "skills/build/SKILL.md", content: "---\nname: build\ndescription: B.\nuser-invocable: false\n---\nx\n" },
    { path: "skills/build/agents/openai.yaml", content: "policy:\n  allow_implicit_invocation: false\n" },
    { path: "knowledge/examples/skills/x/SKILL.md", content: "---\ndescription: X.\ndisable-model-invocation: true\nuser-invocable: false\nmodel: opus\n---\n" },
  ]);
  assert.ok(!scanned.some((f) => f.file === "skills/build/agents/openai.yaml"), "a valid sidecar of a skill named build is not reported");
  assert.deepEqual(scanned.filter((f) => f.file.startsWith("knowledge/") && (f.rule === "skill/config" || f.rule === "skill/portability")), []);
});

test("sidecar: a replacement character in a comment is fine; a flat skills/SKILL.md is a loaded skill (Codex round 8)", () => {
  const scanned = scanFiles([
    { path: "skills/w/SKILL.md", content: "---\nname: w\ndescription: W.\n---\nx\n" },
    { path: "skills/w/agents/openai.yaml", content: "policy:\n  allow_implicit_invocation: false\n# \uFFFD\n" },
    { path: "skills/SKILL.md", content: "---\ndescription: S.\nmodel: opus\n---\n" },
  ]);
  assert.deepEqual(scanned.filter((f) => f.file === "skills/w/agents/openai.yaml"), []);
  assert.ok(scanned.some((f) => f.file === "skills/SKILL.md" && f.rule === "skill/portability"));
});

test("library/.agents/skills is not a root the runner reads (Codex round 9)", () => {
  const scanned = scanFiles([{ path: "library/.agents/skills/x/SKILL.md", content: "---\ndescription: X.\ndisable-model-invocation: true\nuser-invocable: false\n---\n" }]);
  assert.deepEqual(scanned.filter((f) => f.rule === "skill/config"), []);
});

test("readSkillFront: the runner's lenient read, and a header cut short (koder, Codex)", () => {
  const r = readSkillFront("---\nname: d\ndescription: Deploy: production\ndisable-model-invocation: true # manual only\n---\nx\n");
  assert.equal(r.cut, false);
  assert.equal(skillInvoke(r.data), "person");
  assert.equal(r.data.description, "Deploy: production");
  assert.deepEqual(readSkillFront("---   \nname: d\ndescription: never closed"), { data: {}, cut: true, failed: false });
  assert.deepEqual(readSkillFront("# no header\n"), { data: {}, cut: false, failed: false });
  assert.equal(readSkillFront("---\ndescription: \"unterminated\ndisable-model-invocation: true\n---\n").failed, true);
  assert.equal(readSkillFront("---\n---\nbody\n").cut, false);
  assert.deepEqual(readSkillFront("---\nname: d\n----\nbody\n"), { data: { name: "d" }, cut: false, failed: false });
  assert.deepEqual(readSkillFront("---\nfalse\n---\n"), { data: {}, cut: false, failed: false });
});

test("skill arguments split as a shell splits words", () => {
  assert.deepEqual(splitSkillArgs(`"hello world" second`), ["hello world", "second"]);
  assert.deepEqual(splitSkillArgs(`a 'b c' d\\ e ""`), ["a", "b c", "d e", ""]);
  assert.deepEqual(splitSkillArgs("  "), []);
  assert.deepEqual(splitSkillArgs("chapter\u00a0one.md two"), ["chapter\u00a0one.md", "two"]);
  assert.deepEqual(splitSkillArgs("a\\\nb \"c\\\nd\""), ["ab", "cd"]);
  assert.deepEqual(splitSkillArgs(`"C:\\work" "say \\"hi\\""`), ["C:\\work", `say "hi"`]);
});

test("list fields: a YAML list, or one string split on spaces and commas, a pattern kept whole", () => {
  assert.deepEqual(skillList("Bash(git add *) Bash(git commit *), Read"), ["Bash(git add *)", "Bash(git commit *)", "Read"]);
  assert.deepEqual(skillList(["Read", 3, " Grep "]), ["Read", "Grep"]);
  assert.deepEqual(skillArgNames({ arguments: "issue branch" }), ["issue", "branch"]);
  // An invalid name keeps its place, so the names after it keep theirs.
  assert.deepEqual(skillArgNames({ arguments: ["issue", "bad name", "branch"] }), ["issue", "", "branch"]);
});

test("expandSkillBody fills arguments as Claude Code does", () => {
  const e = (body: string, typed: string, ctx = {}) => expandSkillBody(body, typed, ctx);
  assert.equal(e("Fix $ARGUMENTS now", "issue 12"), "Fix issue 12 now");
  assert.equal(e("$0 then $1, $ARGUMENTS[1]", `"hello world" second`), "hello world then second, second");
  // One past the words given stays as written.
  assert.equal(e("a $2 b", "x y"), "a $2 b\n\nARGUMENTS: x y");
  assert.equal(e("Review $1", "only"), "Review $1\n\nARGUMENTS: only");
  // A named argument; missing is empty.
  assert.equal(e("issue $issue on $branch.", "42", { names: ["issue", "branch"] }), "issue 42 on .");
  // A named one with no argument at its place still counts as taking one (Claude Code).
  assert.equal(e("Review $branch", "42", { names: ["issue", "branch"] }), "Review ");
  assert.equal(e("one $next", "a", { names: ["first", "next"] }), "one ");
  // Not declared: left alone (a shell variable in the body).
  assert.equal(e("echo $HOME", "", {}), "echo $HOME");
  // Escaped: kept as written, without its backslash.
  assert.equal(e("costs \\$1.00 for $0", "a"), "costs $1.00 for a");
  // A doubled backslash stays, and the placeholder still expands.
  assert.equal(e("x \\\\$0", "a"), "x \\\\a");
  // Directories, known and unknown.
  assert.equal(e("run ${CLAUDE_SKILL_DIR}/x.sh in ${CLAUDE_PROJECT_DIR} ${CLAUDE_PLUGIN_ROOT}", "", { skillDir: "/s", projectDir: "/p" }), "run /s/x.sh in /p ${CLAUDE_PLUGIN_ROOT}");
  // Nothing took the arguments: added at the end.
  assert.equal(e("Do the thing.\n", "with care"), "Do the thing.\n\nARGUMENTS: with care");
  assert.equal(e("Do the thing.", ""), "Do the thing.");
  assert.equal(e("Do.", "\u00a0"), "Do.\n\nARGUMENTS: \u00a0");
  assert.equal(e("[$0]", "a\\ "), "[a ]");
  assert.equal(e("[$ARGUMENTS]", " a\\  "), "[a\\ ]");
  assert.equal(e("[$ARGUMENTS]", "a\\\\ "), "[a\\\\]");
  // One pass: a value is not read again.
  assert.equal(e("$0", "$ARGUMENTS"), "$ARGUMENTS");
  assert.equal(e("x ${CLAUDE_SKILL_DIR}", "", { skillDir: "$0" }), "x $0");
  // A backslash does not stop ${CLAUDE_*}; one not known stays as written.
  assert.equal(e("id \\${CLAUDE_SESSION_ID} ${CLAUDE_SESSION_ID}", ""), "id \\${CLAUDE_SESSION_ID} ${CLAUDE_SESSION_ID}");
  assert.equal(e("id \\${CLAUDE_SESSION_ID}", "", { sessionId: "s1" }), "id \\s1");
  // ${CLAUDE_*} is filled after the arguments are in, as Claude Code does.
  assert.equal(e("open $0", "${CLAUDE_SKILL_DIR}/a.md", { skillDir: "/s" }), "open /s/a.md");
});

test("disallowed-tools: whole tools under every name, and command patterns", () => {
  const limit = skillToolLimit({ "disallowed-tools": "AskUserQuestion Write Bash(git push *) Bash(rm:*)" });
  assert.ok(limit.tools.includes("ask_person") && limit.tools.includes("Write"));
  assert.deepEqual(limit.patterns, [{ tool: "Bash", pattern: "git push *" }, { tool: "Bash", pattern: "rm:*" }]);
  assert.match(String(skillToolRefusal(limit, "Write", {})), /turns Write off/);
  assert.equal(skillToolRefusal(limit, "Read", {}), null);
  assert.match(String(skillToolRefusal(limit, "Bash", { command: "git push origin main" })), /git push \*/);
  assert.match(String(skillToolRefusal(limit, "Bash", { command: "git push" })), /git push/);
  assert.match(String(skillToolRefusal(limit, "Bash", { command: "npm test && git push -f" })), /git push/);
  assert.match(String(skillToolRefusal(limit, "Bash", { command: "rm -rf build" })), /rm:\*/);
  assert.equal(skillToolRefusal(limit, "Bash", { command: "git status" }), null);
  assert.equal(skillToolRefusal(limit, "Bash", { command: "rmdir x" }), null);
  assert.deepEqual(skillToolLimit({ "disallowed-tools": ["Bash(*)"] }).tools, ["Bash"]);
  // Inside other shell forms, too; a pattern on a tool with no command line turns the tool off.
  assert.ok(skillToolRefusal(limit, "Bash", { command: "echo $(git   push origin)" }));
  assert.ok(skillToolRefusal(limit, "Bash", { command: `sh -c "git push"` }));
  assert.equal(skillToolRefusal(limit, "Bash", { command: "git pushd" }), null);
  assert.ok(skillToolRefusal(limit, "Bash", { command: `git "push" origin` }));
  assert.ok(skillToolRefusal(limit, "mcp__foldrun_ask__ask_person", {}));
  const ps = skillToolLimit({ "disallowed-tools": "PowerShell(Get-Content *) mcp__crm mcp__db__*" });
  assert.ok(skillToolRefusal(ps, "PowerShell", { command: "get-content x.txt" }));
  assert.ok(skillToolRefusal(skillToolLimit({ "disallowed-tools": ["PowerShell(Get-Content C:\\work\\notes.txt)"] }), "PowerShell", { command: "Get-Content C:\\work\\notes.txt" }));
  assert.deepEqual(skillList("Bash(echo '(') Write"), ["Bash(echo '(')", "Write"]);
  assert.deepEqual(skillList("PowerShell(Get-ChildItem 'C:\\work\\') Write"), ["PowerShell(Get-ChildItem 'C:\\work\\')", "Write"]);
  assert.deepEqual(skillList("Bash(cat 'a\\') Write"), ["Bash(cat 'a\\')", "Write"]);
  assert.deepEqual(skillList("PowerShell(Write-Host `() Write"), ["PowerShell(Write-Host `()", "Write"]);
  assert.deepEqual(skillList("PowerShell(Write-Host 'a`') Write"), ["PowerShell(Write-Host 'a`')", "Write"]);
  // An unclosed rule turns its tool off whole, and the tools after it still count.
  const unclosed = skillToolLimit({ "disallowed-tools": "Bash(git status, Write" }).tools;
  assert.ok(unclosed.includes("Bash") && unclosed.includes("Write"));
  const inner = skillToolLimit({ "disallowed-tools": "Bash(echo(foo) Write" });
  assert.ok(inner.tools.includes("Bash") && inner.tools.includes("Write"));
  assert.deepEqual(skillArgNames({ arguments: ["issue", null, "branch"] }), ["issue", "", "branch"]);
  const caught = skillToolLimit({ "disallowed-tools": "Bash(git status, Read(./private/**)" }).tools;
  assert.ok(caught.includes("Bash") && caught.includes("Read"));
  assert.ok(skillToolLimit({ "disallowed-tools": ["Bash(echo(foo)"] }).tools.includes("Bash"));
  assert.deepEqual(skillToolLimit({ "disallowed-tools": ["Bash(echo '(' x)"] }).patterns.length, 1);
  const many = skillToolLimit({ "disallowed-tools": Array.from({ length: 60 }, (_, i) => `Bash(cmd${i} *)`) });
  assert.ok(many.tools.includes("Bash") && many.patterns.length === 0);
  assert.ok(skillToolRefusal(skillToolLimit({ "disallowed-tools": ["PowerShell(Get-Content C:/work/notes.txt)"] }), "PowerShell", { command: "Get-Content C:\\work\\notes.txt" }));
  assert.ok(skillToolRefusal(limit, "Bash", { command: "git -C repo 2>/dev/null push" }));
  assert.ok(skillToolRefusal(skillToolLimit({ "disallowed-tools": "ask_person" }), "mcp__foldrun_ask__ask_person", {}));
  assert.ok(skillToolRefusal(ps, "PowerShell", { command: "Microsoft.PowerShell.Management\\Get-Content `\n x.txt" }));
  assert.ok(skillToolRefusal(limit, "Bash", { command: `echo ${"x".repeat(70_000)}` }));
  assert.deepEqual(skillToolLimit({ "disallowed-tools": [`Bash(${"git ".repeat(60)}*)`] }).tools, ["Bash"]);
  assert.ok(skillToolRefusal(ps, "mcp__crm__find", {}));
  assert.ok(skillToolRefusal(ps, "mcp__db__query", {}));
  assert.equal(skillToolRefusal(ps, "mcp__crmx__find", {}), null);
  const one = skillToolLimit({ "disallowed-tools": "mcp__crm__find Bash(npm run lint*)" });
  assert.ok(skillToolRefusal(one, "mcp__crm__find", {}));
  // `mcp__a__b` may be a server (`a__b`): its tools are refused too.
  assert.ok(skillToolRefusal(one, "mcp__crm__find__preview", {}));
  assert.ok(skillToolRefusal(skillToolLimit({ "disallowed-tools": "mcp__sales__eu" }), "mcp__sales__eu__list", {}));
  assert.ok(skillToolLimit({ "disallowed-tools": `Bash(x ${"a ".repeat(200_000)}` }).tools.includes("Bash"));
  assert.ok(skillToolRefusal(one, "Bash", { command: "npm run lintfix" }));
  assert.ok(skillToolRefusal(limit, "Bash", { command: "/usr/bin/git push" }));
  assert.ok(skillToolRefusal(limit, "Bash", { command: "git pu\\\nsh origin" }));
  assert.deepEqual(skillToolLimit({ "disallowed-tools": ["Bash(git\n  push *)"] }).patterns.length, 1);
  const t1 = Date.now();
  expandSkillBody("$0", `a${" ".repeat(50000)}b`);
  assert.ok(Date.now() - t1 < 500);
  const other = skillToolLimit({ "disallowed-tools": "Read(./private/**) MultiEdit constructor" });
  assert.deepEqual(other.tools.sort(), ["Edit", "MultiEdit", "Read", "constructor"]);
  // A long near-miss line is answered at once.
  const slow = skillToolLimit({ "disallowed-tools": "Bash(a*a*a*a*a*a*a*a*b)" });
  const t0 = Date.now();
  assert.equal(skillToolRefusal(slow, "Bash", { command: "a ".repeat(5000) }), null);
  assert.ok(Date.now() - t0 < 500);
});

test("check: arguments and disallowed-tools say the coding agent uses them; allowed-tools never pre-approves", () => {
  const notes = skillPortability({ arguments: "a", "disallowed-tools": "Write", "allowed-tools": "Read" });
  const by = Object.fromEntries(notes.map((n) => [n.key, n.message]));
  assert.match(by.arguments!, /only when a person starts the skill in the coding agent/);
  assert.match(by["disallowed-tools"]!, /only when a person starts the skill in the coding agent/);
  assert.match(by["allowed-tools"]!, /never pre-approves/);
});

test("check: an unquoted argument-hint ([issue-number]) is not a wrong type", () => {
  const findings = scanFiles([{ path: "skills/tidy/SKILL.md", content: "---\nname: tidy\ndescription: Tidies.\nargument-hint: [issue-number]\n---\nGo.\n" }]);
  assert.ok(!findings.some((f) => f.rule === "config/wrong-type"), JSON.stringify(findings));
});

test("expandSkillBody: a long run of backslashes is read once; ${CLAUDE_*} in the added ARGUMENTS: line is filled (Codex review)", () => {
  const run = (n: number) => { const t = Date.now(); expandSkillBody("\\".repeat(n) + "x", "a"); return Date.now() - t; };
  run(1000);
  assert.ok(run(200_000) < 500, "linear in the backslash run");
  assert.equal(expandSkillBody("Do it.", "${CLAUDE_SKILL_DIR}/a.md", { skillDir: "/s" }), "Do it.\n\nARGUMENTS: /s/a.md");
  assert.equal(expandSkillBody("a \\$0 b \\\\$0", "x"), "a $0 b \\\\x");
});
