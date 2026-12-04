// disallowedTools: takes away what it names, read the way tools: grants
// (owner, 5 Dec 2026: "fix it"). Before, only exact SDK names, install, text
// and symbols were removed: a group name (code, write, search, history,
// desks, ask, peers) or an own tool by name matched nothing and stayed.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { toolDenials } from "../src/tool-names.ts";
import { agentReach, reachWidening } from "../src/a2a-reach.ts";

const data = fs.mkdtempSync(path.join(os.tmpdir(), "denials-"));
process.env.FOLDRUN_DATA = data;
const ws = path.join(data, "acme", "workspaces", "desk");
fs.mkdirSync(path.join(ws, "tools"), { recursive: true });
fs.writeFileSync(path.join(ws, "AGENTS.md"), "---\nname: desk\n---\n");
// An own script tool that needs a secret, and one named like a platform group.
fs.writeFileSync(path.join(ws, "tools", "send.md"), "---\ntransport: script\nname: send\ndescription: Sends one email.\nrun: send.mjs\ninterpreter: node\nsecrets: [SEND_KEY]\n---\n");
fs.writeFileSync(path.join(ws, "tools", "send.mjs"), "console.log('sent')\n");
fs.writeFileSync(path.join(ws, "tools", "search.md"), "---\ntransport: script\nname: search\ndescription: Our own search.\nrun: search.mjs\ninterpreter: node\n---\n");
fs.writeFileSync(path.join(ws, "tools", "search.mjs"), "console.log('x')\n");
const mk = (name: string, front: string) => {
  const d = path.join(ws, "agents", name);
  fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(d, "agent.md"), `---\nname: ${name}\n${front}---\n\nWork.\n`);
  return d;
};
type Ctx = { allowed: string[]; missingSecrets: string[]; peers: boolean };
const ctx = async (d: string) => {
  const { agentContext } = await import("../src/runner.ts");
  return agentContext(d, "acme", [], {}, null, true) as unknown as Ctx;
};
const GRANT = "tools: [write, code, search, history, desks, ask, peers, text, symbols]\n";

test("toolDenials: a group by its bare name, what it adds; an own tool by link or name", () => {
  const d = toolDenials(["code", "write", "read", "files", "search", "[[crm]]", "slugify", "Bash"]);
  assert.deepEqual([...d.sdk].sort(), ["Bash", "Edit", "Glob", "Grep", "Read", "Write", "slugify"].sort());
  assert.deepEqual([...d.platform].sort(), ["search"]);
  assert.deepEqual([...d.own].sort(), ["crm", "slugify"]);
  assert.deepEqual([...toolDenials(["write"]).sdk].sort(), ["Edit", "Write"], "write takes writing away, reading stays");
});

test("each group named in disallowedTools: is taken away, and only it", async () => {
  const all = (await ctx(mk("all", GRANT))).allowed;
  const expect: Record<string, RegExp> = {
    code: /^Bash$/, write: /^(Write|Edit)$/, search: /foldrun_search__/, history: /foldrun_history__/,
    desks: /foldrun_desks__/, ask: /foldrun_ask__/, peers: /foldrun_peers__/, text: /foldrun_text__/, symbols: /foldrun_symbols__/,
  };
  for (const [group, re] of Object.entries(expect)) {
    const left = (await ctx(mk(`no-${group}`, `${GRANT}disallowedTools: [${group}]\n`))).allowed;
    const gone = all.filter((t) => !left.includes(t));
    assert.ok(gone.length > 0, `${group} took nothing away`);
    assert.ok(gone.every((t) => re.test(t)), `${group} took ${gone.join(", ")}`);
  }
});

test("an own tool denied by name or link is never set up: not allowed, its secret not wanted", async () => {
  const granted = await ctx(mk("send-on", "tools: [send]\n"));
  assert.ok(granted.allowed.some((t) => /send/.test(t)));
  assert.ok(granted.missingSecrets.includes("SEND_KEY"), "granted, it wants its secret");
  for (const deny of ["send", "\"[[send]]\""]) {
    const off = await ctx(mk(`send-off-${deny.length}`, `tools: [send]\ndisallowedTools: [${deny}]\n`));
    assert.ok(!off.allowed.some((t) => /send/.test(t)), `${deny}: ${off.allowed.join(" ")}`);
    assert.ok(!off.missingSecrets.includes("SEND_KEY"), `${deny}: its secret is not asked for`);
  }
});

test("bare search denies the platform's search; [[search]] denies the project's own", async () => {
  const both = "tools: [search, \"[[search]]\"]\n";
  const on = (await ctx(mk("both", both))).allowed;
  const ownName = on.find((t) => /search/.test(t) && !/foldrun_search__/.test(t));
  assert.ok(ownName && on.some((t) => /foldrun_search__/.test(t)), on.join(" "));
  const noPlatform = (await ctx(mk("no-platform", `${both}disallowedTools: [search]\n`))).allowed;
  assert.ok(!noPlatform.some((t) => /foldrun_search__/.test(t)) && noPlatform.includes(ownName!));
  const noOwn = (await ctx(mk("no-own", `${both}disallowedTools: ["[[search]]"]\n`))).allowed;
  assert.ok(noOwn.some((t) => /foldrun_search__/.test(t)) && !noOwn.includes(ownName!));
});

test("A2A reach reads denials as the runner does: loosening one is a widening", () => {
  const before = agentReach({ tools: ["search", "code"], disallowedTools: ["search", "code"] });
  assert.ok(!before.tools.includes("search") && !before.runsCode);
  const after = agentReach({ tools: ["search", "code"], disallowedTools: ["[[search]]", "Bash"] });
  assert.ok(after.tools.includes("search"), "bare search is granted again");
  assert.ok(reachWidening(before, after).length > 0, "and that is reported");
  assert.equal(agentReach({ tools: ["code"], disallowedTools: ["code"] }).runsCode, false);
  assert.ok(!agentReach({ tools: ["read"], disallowedTools: ["install"] }).tools.includes("install"));
});
