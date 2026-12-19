import assert from "node:assert/strict";
import test from "node:test";
import { resolveCaps } from "../src/caps.ts";
import { cascadeLimits, DEFAULT_STEP_LIMITS } from "../src/limits.ts";
import { scanFiles } from "../src/scan.ts";
import { resolveResources } from "../src/step-limits.ts";

test("caps keep tighter values, their origins, and overridable defaults", () => {
  const { values, raised } = resolveCaps([
    { source: "team", values: { timeout: 90, max_turns: 20, size: 2, budget: 8, "compute.vcpu": 4 } },
    { source: "flow", values: { timeout: 30, max_turns: 12, size: 1, budget: 4, "compute.vcpu": 2 } },
    { source: "agent", values: { timeout: 31, max_turns: null, size: 3, budget: 5, "compute.vcpu": 3 } },
  ]);
  assert.deepEqual(values, { timeout: 30, max_turns: 12, size: 1, budget: 4, "compute.vcpu": 2 });
  assert.deepEqual(raised.map(cap => cap.ceilingSource), Array(5).fill("flow"));
  assert.deepEqual(cascadeLimits([{ Bash: 3, bash: 2, calls: 5000 }, { code: 1, calls: 6000 }], DEFAULT_STEP_LIMITS),
    { calls: 5000, repeat: 25, Bash: 3, code: 1 });
  assert.equal(Number(resolveResources("large", { cpu: 6 }, { ceiling: "small" }).cpus), 1);
});

test("check names the closer file, ceiling file and both values", () => {
  const findings = scanFiles([
    { path: "AGENTS.md", content: "---\nname: desk\nsize: small\ncompute: {vcpu: 6}\nnetwork: open\n---\n" },
    { path: "flows/f.md", content: "---\nname: f\nbudget: 4\nlimits: {calls: 5}\nmax_turns: 9\ntimeout: 20s\ncompute: {vcpu: 5}\nnetwork: {level: none, allow: [api.example.test]}\n---\n1. [[a]] Write.\n   limits: {calls: 7}\n" },
    { path: "agents/a/agent.md", content: "---\nname: a\nbudget: 6\ncompute: {vcpu: 8}\nmax_turns: 12\ntimeout: 30s\nnetwork: open\n---\nWrite.\n" },
  ], { only: ["config/cap-raised"], accountCaps: { compute: { vcpu: 4 } }, accountCapsFile: "team/AGENTS.md" });
  const messages = findings.map(f => f.message).join("\n");
  for (const expected of [
    /AGENTS.md sets compute.vcpu to 6; team\/AGENTS.md sets the ceiling to 4/,
    /agents\/a\/agent.md sets budget \(run\) to 6; flows\/f.md sets the ceiling to 4/,
    /agents\/a\/agent.md sets compute.vcpu to 8; team\/AGENTS.md sets the ceiling to 4/,
    /agents\/a\/agent.md sets max_turns to 12; flows\/f.md sets the ceiling to 9/,
    /agents\/a\/agent.md sets timeout to 30; flows\/f.md sets the ceiling to 20/,
    /agents\/a\/agent.md sets network to open; flows\/f.md sets the ceiling to none, api.example.test/,
    /flows\/f.md sets limits.calls to 7; flows\/f.md sets the ceiling to 5/,
  ]) assert.match(messages, expected);
  assert.ok(findings.every(f => f.level === "warn"));
});

test("the scanner follows a calling flow's caps into nested flows", () => {
  const findings = scanFiles([
    { path: "flows/root.md", content: "---\ntimeout: 20s\n---\n1. [[flow:child]]\n" },
    { path: "flows/child.md", content: "---\ntimeout: 30s\n---\n1. [[flow:leaf]]\n" },
    { path: "flows/leaf.md", content: "---\ntimeout: 15s\n---\n1. [[a]] work\n" },
    { path: "agents/a/agent.md", content: "---\ntimeout: 17s\n---\nWork.\n" },
  ], { only: ["config/cap-raised"] });
  assert.ok(findings.some(f => /child\.md sets timeout to 30; flows\/root\.md sets the ceiling to 20/.test(f.message)));
  assert.ok(findings.some(f => /agent\.md sets timeout to 17; flows\/leaf\.md sets the ceiling to 15/.test(f.message)));
});
test("check warns when a fractional agent CPU request exceeds the project ceiling", () => {
  const findings = scanFiles([
    { path: "AGENTS.md", content: "---\ncompute: {vcpu: 0.5}\n---\n" },
    { path: "agents/a/agent.md", content: "---\nguardrail: {compute: {vcpu: 0.75}}\n---\nWork.\n" },
  ], { only: ["config/cap-raised"] });
  assert.ok(findings.some(f => /agents\/a\/agent.md sets compute.vcpu to 0.75; AGENTS.md sets the ceiling to 0.5/.test(f.message)));
});

test("a value that is not a finite number from 0 never becomes a ceiling nor hides one", () => {
  for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, -1, "3" as unknown as number]) {
    const { values, raised } = resolveCaps([
      { source: "team", values: { budget: bad } },
      { source: "flow", values: { budget: 5 } },
      { source: "run", values: { budget: bad } },
    ]);
    assert.deepEqual(values, { budget: 5 }, String(bad));
    assert.deepEqual(raised.map(cap => cap.source), ["run"], String(bad));
  }
  assert.deepEqual(resolveCaps([{ source: "flow", values: { retries: 0 } }, { source: "run", values: { retries: 2 } }]).values, { retries: 0 });
});
