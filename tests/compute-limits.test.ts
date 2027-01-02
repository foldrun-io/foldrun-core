// What a step's sandbox may use: its size class's figures, an agent's
// `resources:` over them, and the docker executor's CPU cap. The k8s half
// is foldrun-platform/tests/run-k8s.test.ts.
//
//   node --test tests/compute-limits.test.ts

import { test } from "node:test";
import assert from "node:assert/strict";
import { dockerCpus, dockerMemory, sizeLimits, resolveResources, memoryGiB, heldCores } from "../src/run-container.ts";
import { readResources, resourcesProblem, quantityMi, anyMemoryMi, hasOverride, readCompute, computeProblem } from "../src/resources.ts";
import { parseFlow } from "../src/store.ts";
import { frontmatterProblems } from "../src/frontmatter-schema.ts";
import { migrateAgentCompute } from "../src/agent-compute-migration.ts";
import { deployIssues } from "../src/deploy.ts";
import { configMatter } from "../src/matter.ts";
import { computeFields, computeOfClass, removedAgentCompute, resolveAgentCompute } from "../src/step-limits.ts";

test("the docker CPU cap is the class's billed cores, no more than the engine has", () => {
  assert.equal(dockerCpus("2", 8), "2");
  assert.equal(dockerCpus("4", 2), "2", "a heavy step on a two-core server still starts");
  assert.equal(dockerCpus("0.5", 8), "0.5");
  assert.equal(dockerCpus("lots", 8), null, "a typo leaves the flag off instead of failing the step");
  assert.equal(dockerCpus("0", 8), null);
});

test("each class carries a cores figure the cap reads", () => {
  for (const size of ["small", "large", "heavy"] as const) {
    assert.ok(Number(sizeLimits(size).cpus) > 0, size);
  }
});

test("sizes read as MiB with a unit, never a bare number", () => {
  assert.equal(quantityMi("512Mi"), 512);
  assert.equal(quantityMi("4Gi"), 4096);
  assert.equal(quantityMi("1.5Gi"), 1536);
  assert.equal(quantityMi("2g"), 2048, "docker's spelling");
  assert.ok(Number.isNaN(quantityMi("4")), "4 of what?");
  assert.ok(Number.isNaN(quantityMi(4)));
  assert.ok(Number.isNaN(quantityMi("lots")));
  assert.ok(Number.isNaN(quantityMi("4G")), "decimal to k8s, binary to docker: refused");
  assert.match(resourcesProblem({ memory: "4G" }) ?? "", /write 4Gi or 512Mi \(Gi and Mi/);
});

test("resources: in bounds and in steps is applied, normalised", () => {
  const { value, problems } = readResources({ cpu: 2.5, memory: "1.5Gi", disk: "10Gi" });
  assert.deepEqual(problems, []);
  assert.deepEqual(value, { cpu: 2.5, memory: "1536Mi", disk: "10Gi" });
  assert.deepEqual(readResources(undefined), { value: {}, problems: [] });
  assert.equal(hasOverride({}), false);
  assert.equal(hasOverride({ cpu: 1 }), true);
});

test("resources: out of bounds, off the step or misspelt is dropped and said, key by key", () => {
  const { value, problems } = readResources({ cpu: 12, memory: "300Mi", disk: "2.5Gi", gpu: 1 });
  assert.deepEqual(value, {}, "nothing guessed at");
  assert.equal(problems.length, 4);
  assert.match(problems.join(" | "), /gpu.*not one of cpu, memory, disk/);
  assert.match(problems.join(" | "), /cpu: 12 is not 0.5 to 8 cores in halves/);
  assert.match(problems.join(" | "), /memory: 300Mi is not 256Mi to 16Gi in multiples of 256Mi/);
  assert.match(problems.join(" | "), /disk: 2.5Gi is not a whole 1Gi to 40Gi/);
  // One bad key never takes the good ones with it.
  assert.deepEqual(readResources({ cpu: 0.25, memory: "2Gi" }).value, { memory: "2048Mi" });
  assert.match(resourcesProblem({ cpu: true }) ?? "", /not a number of cores/);
  assert.match(resourcesProblem([1]) ?? "", /not a map/);
  assert.equal(resourcesProblem({ cpu: 8, memory: "16Gi", disk: "40Gi" }), null, "the bounds themselves are allowed");
});

test("an override replaces the class's figure key by key; the rest stay the class's", () => {
  const prev = { c: process.env.FOLDRUN_RUNNER_CPUS, m: process.env.FOLDRUN_RUNNER_MEMORY };
  process.env.FOLDRUN_RUNNER_CPUS = "3";
  process.env.FOLDRUN_RUNNER_MEMORY = "6Gi";
  try {
    assert.deepEqual(resolveResources("large"), { cpus: "3", memory: "6Gi", disk: null });
    assert.deepEqual(resolveResources("large", { memory: "1024Mi" }), { cpus: "3", memory: "1024Mi", disk: null });
    assert.deepEqual(resolveResources("large", { cpu: 1, disk: "30Gi" }), { cpus: "1", memory: "6Gi", disk: "30Gi" });
    // After an OOM moved the step to heavy, a smaller override never holds it below heavy.
    assert.deepEqual(resolveResources("heavy", { cpu: 1, memory: "3072Mi" }, { atLeastClass: true }), { cpus: "4", memory: "8Gi", disk: null });
    // Disk too: an agent's 2Gi evicted for disk retries at heavy's 20Gi,
    // while a disk bigger than heavy's is kept.
    assert.equal(resolveResources("heavy", { disk: "2Gi" }, { atLeastClass: true }).disk, null, "null is the class's");
    assert.equal(resolveResources("heavy", { disk: "30Gi" }, { atLeastClass: true }).disk, "30Gi");
    assert.equal(resolveResources("large", { disk: "2Gi" }).disk, "2Gi", "first attempt: the agent's own");
    // A bigger override still wins after the move.
    assert.deepEqual(resolveResources("heavy", { cpu: 6, memory: "12288Mi" }, { atLeastClass: true }), { cpus: "6", memory: "12288Mi", disk: null });
  } finally {
    for (const [k, v] of [["FOLDRUN_RUNNER_CPUS", prev.c], ["FOLDRUN_RUNNER_MEMORY", prev.m]] as const) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});

test("the reservation record reads every memory spelling the same", () => {
  assert.equal(memoryGiB("6Gi"), 6);
  assert.equal(memoryGiB("2g"), 2);
  assert.equal(memoryGiB("1536Mi"), 1.5);
});

test("memory reaches docker in a spelling docker accepts (it refuses Mi and Gi)", () => {
  assert.equal(dockerMemory("1Gi"), "1073741824", "small's default");
  assert.equal(dockerMemory("8Gi"), "8589934592", "heavy's default");
  assert.equal(dockerMemory("1536Mi"), "1610612736", "a resources: figure");
  assert.equal(dockerMemory("2g"), "2g", "docker's own passes through");
  assert.equal(dockerMemory("512m"), "512m");
  assert.equal(dockerMemory("1G"), "1000000000", "decimal is decimal");
  assert.equal(dockerMemory("lots"), "lots", "docker's own error names it");
});

test("a value shaped to break the parser is a finding, never a crash or a coercion", () => {
  const evil = { toString() { throw new Error("nope"); } };
  assert.doesNotThrow(() => readResources({ cpu: evil, memory: evil, disk: evil }));
  assert.deepEqual(readResources({ cpu: evil }).value, {});
  assert.deepEqual(readResources({ cpu: [2] }).value, {}, "a list is not 2 cores");
  assert.deepEqual(readResources({ cpu: "1.5" }).value, { cpu: 1.5 }, "a string of a number is one");
});

test("a class's memory in any spelling an install uses still floors a retry", () => {
  assert.equal(anyMemoryMi("8589934592"), 8192, "bytes");
  assert.equal(anyMemoryMi("2g"), 2048);
  assert.equal(anyMemoryMi("6Gi"), 6144);
  assert.equal(anyMemoryMi("1G"), 1e9 / 2 ** 20);
  const prev = process.env.FOLDRUN_RUNNER_MEMORY_HEAVY;
  process.env.FOLDRUN_RUNNER_MEMORY_HEAVY = "8589934592";
  try {
    assert.equal(resolveResources("heavy", { memory: "3072Mi" }, { atLeastClass: true }).memory, "8589934592");
    assert.equal(memoryGiB("8589934592"), 8);
  } finally {
    if (prev === undefined) delete process.env.FOLDRUN_RUNNER_MEMORY_HEAVY;
    else process.env.FOLDRUN_RUNNER_MEMORY_HEAVY = prev;
  }
});

test("an account's compute: is read as cores and GiB; anything else is said", () => {
  assert.deepEqual(readCompute({ vcpu: 4, memory: "8Gi" }), { value: { vcpu: 4, memGiB: 8 }, problems: [] });
  assert.deepEqual(readCompute({ memory: "1536Mi" }).value, { memGiB: 1.5 });
  assert.equal(computeProblem(undefined), null);
  assert.match(computeProblem({ vcpu: 0.2 }) ?? "", /0.5 or more in halves/);
  assert.match(computeProblem({ memory: 8 }) ?? "", /write 8Gi/);
  assert.match(computeProblem({ gpus: 1 }) ?? "", /not vcpu, memory or disk/);
  assert.match(computeProblem("lots") ?? "", /not a map/);
});

// 27 Oct 2026: disk in every pool, and compute: in a flow (each run's pool).
test("compute: reads disk too, and a flow may write it — checked the same way", () => {
  assert.deepEqual(readCompute({ vcpu: 2, memory: "4Gi", disk: "40Gi" }).value, { vcpu: 2, memGiB: 4, diskGiB: 40 });
  assert.match(computeProblem({ disk: "512Mi" }) ?? "", /disk: 512Mi is not a size of 1Gi or more/);
  assert.match(computeProblem({ disk: 40 }) ?? "", /write 40Gi/);
  const flow = parseFlow("f.md", "---\ncompute: { vcpu: 2, memory: 4Gi, disk: 20Gi }\n---\n\n1. [[a]] — do it\n");
  assert.deepEqual(flow.compute, { vcpu: 2, memGiB: 4, diskGiB: 20 });
  assert.equal(parseFlow("g.md", "---\nname: g\n---\n\n1. [[a]] — do it\n").compute, null);
  const problems = frontmatterProblems("flow", { compute: { vcpu: 2, gpus: 1 } }, () => null);
  assert.ok(problems.some((p) => p.rule === "config/invalid-value" && /gpus/.test(p.message)), JSON.stringify(problems));
  assert.ok(!frontmatterProblems("flow", { compute: { vcpu: 2 } }, () => null).some((p) => p.key === "compute"), "a flow's compute: is a known field");
});

test("the record holds the cores the sandbox got: docker lowers them to the machine's, k8s does not", () => {
  assert.equal(heldCores("4", "container", 2), 2, "heavy on a two-core self-hosted box");
  assert.equal(heldCores("2", "container", 8), 2);
  assert.equal(heldCores("0.5", "container", 8), 0.5);
  assert.equal(heldCores("4", "k8s", 2), 4, "the cluster's limit is the asked-for figure");
  assert.equal(heldCores("4", undefined, 2), 4, "in-process: no sandbox to lower it");
  assert.equal(heldCores("lots", "container", 2), 2, "an unreadable figure keeps the old fallback");
});


test("migration shares the check's replacement, preserves the prompt, and is idempotent", async () => {
  const { scanFiles } = await import("../src/scan.ts");
  const prompt = "\r\n\r\nExamples can still say size: small.\r\n\r\n";
  const before = '---\r\nsize: heavy\r\nguardrail: {resources: {cpu: 1, disk: 12Gi}, network: none}\r\n---' + prompt;
  const findings = scanFiles([{ path: "agents/a/agent.md", content: before }], { only: ["config/removed-field"] });
  assert.equal(findings.length, 2);
  for (const finding of findings) {
    assert.equal(finding.level, "error");
    assert.match(finding.message, /compute: \{vcpu: 1, memory: 8Gi, disk: 12Gi\}/);
  }
  const after = migrateAgentCompute(before)!;
  assert.ok(after.endsWith(prompt));
  assert.deepEqual(configMatter(after).data, { network: "none", compute: { vcpu: 1, memory: "8Gi", disk: "12Gi" } });
  assert.equal(migrateAgentCompute(after), null);
});

test("migration preserves the prompt after spaced delimiters", () => {
  const prompt = "\r\n\r\nPrompt\r\n---\r\n";
  for (const [open, close] of [["---  ", "---"], ["---", "---  "], ["---  ", "---  "]]) {
    const before = `\uFEFF${open}\r\nsize: small\r\n${close}${prompt}`;
    const after = migrateAgentCompute(before)!;
    assert.equal(configMatter(after).content, configMatter(before).content);
    assert.ok(after.startsWith("\uFEFF"));
    assert.ok(after.endsWith(prompt));
    assert.equal(migrateAgentCompute(after), null);
  }
});

test("migration preserves a fractional preset and can inherit the default", (t) => {
  const keys = ["FOLDRUN_RUNNER_CPUS_SMALL", "FOLDRUN_RUNNER_CPUS", "FOLDRUN_RUNNER_DISK_SMALL"];
  const previous = keys.map(key => process.env[key]);
  t.after(() => keys.forEach((key, i) => {
    if (previous[i] === undefined) delete process.env[key];
    else process.env[key] = previous[i];
  }));
  process.env.FOLDRUN_RUNNER_CPUS_SMALL = "0.25";
  process.env.FOLDRUN_RUNNER_CPUS = "0.75";
  process.env.FOLDRUN_RUNNER_DISK_SMALL = "512Mi";
  for (const [size, expected] of [["small", 0.25], ["large", undefined]] as const) {
    const before = `---\nsize: ${size}\n---\n\nPrompt\n`;
    const fields = configMatter(migrateAgentCompute(before)!).data.compute;
    assert.equal(fields.vcpu, expected);
    const { value, problems } = readCompute(fields, "agent");
    assert.deepEqual(problems, []);
    assert.equal(resolveAgentCompute("large", value, []).cpus, size === "small" ? "0.25" : "0.75");
    assert.equal(value.diskGiB, size === "small" ? 0.5 : undefined);
    assert.deepEqual(computeFields(removedAgentCompute({ size })!.replacement), fields);
  }
});

test("migration removes folded compute from a legacy inline header", () => {
  const before = "---\n{size: small, governance: {owner: me, compute: {vcpu: 0.5}}}\n---\n\nPrompt\n";
  const after = migrateAgentCompute(before)!;
  assert.ok(after.endsWith("\n\nPrompt\n"));
  assert.deepEqual(configMatter(after).data, { owner: "me", compute: { vcpu: 0.5, memory: "1Gi", disk: "2Gi" } });
  assert.ok(!frontmatterProblems("agent", configMatter(after).data, () => null).some(p => p.rule === "config/conflict"));
});

test("the disk preset uses decimal Kubernetes k while memory retains Docker's binary k", (t) => {
  const key = "FOLDRUN_RUNNER_DISK";
  const previous = process.env[key];
  t.after(() => {
    if (previous === undefined) delete process.env[key];
    else process.env[key] = previous;
  });
  process.env[key] = "2000000k";
  assert.equal(computeOfClass().diskGiB * 2 ** 30, 2_000_000_000);
  assert.equal(anyMemoryMi("2000000k") * 2 ** 20, 2_048_000_000);
});

test("invalid agent compute blocks check and deploy", () => {
  for (const raw of ["{cpu: 2}", "large", "{vcpu: 0.125}", "2026-12-18"]) {
    const files = [{ path: "agents/a/agent.md", content: `---\nname: a\ncompute: ${raw}\n---\n\nWork.\n` }];
    const problems = frontmatterProblems("agent", configMatter(files[0].content).data, () => null);
    assert.ok(problems.some(p => p.key === "compute" && p.level === "error"), raw);
    assert.ok(deployIssues(files).some(p => /compute:.*config\/(invalid-value|wrong-type)/.test(p.message)), raw);
  }
});

test("agent caps compare Kubernetes preset quantities in cores and GiB", (t) => {
  const presets = { FOLDRUN_RUNNER_CPUS: "750m", FOLDRUN_RUNNER_MEMORY: "2e9", FOLDRUN_RUNNER_DISK: "1E+10" };
  for (const [key, quantity] of Object.entries(presets)) {
    const previous = process.env[key];
    process.env[key] = quantity;
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
  }
  const uncapped = resolveAgentCompute("large", {}, []);
  assert.equal(uncapped.cpus, "0.75");
  assert.equal(anyMemoryMi(uncapped.memory) * 2 ** 20, 2e9);
  assert.equal(anyMemoryMi(uncapped.disk) * 2 ** 20, 1e10);
  const capped = resolveAgentCompute("large", {}, [{ source: "flow", values: { memGiB: 1, diskGiB: 4 } }]);
  assert.deepEqual(capped, { cpus: "0.75", memory: "1Gi", disk: "4Gi" });
  process.env.FOLDRUN_RUNNER_MEMORY = "1e999";
  assert.throws(() => resolveAgentCompute("large", {}, []), /invalid large sandbox preset for memGiB/);
});

test("migration leaves unconfigured dimensions of the default preset free to grow", () => {
  const after = migrateAgentCompute("---\nresources: {cpu: 1}\n---\n\nPrompt\n")!;
  const compute = configMatter(after).data.compute;
  assert.deepEqual(compute, { vcpu: 1 });
  const { value } = readCompute(compute, "agent");
  const beforeRetry = resolveAgentCompute("large", value, []);
  const afterRetry = resolveAgentCompute("heavy", value, []);
  assert.equal(afterRetry.cpus, beforeRetry.cpus);
  assert.ok(anyMemoryMi(afterRetry.memory) > anyMemoryMi(beforeRetry.memory));
  assert.ok(anyMemoryMi(afterRetry.disk) > anyMemoryMi(beforeRetry.disk));
});

test("a lot of memory comes with cores where the install says so (owner, 2 Jan 2027)", (t) => {
  const key = "FOLDRUN_RUNNER_BIG_MEMORY";
  const previous = process.env[key];
  t.after(() => {
    if (previous === undefined) delete process.env[key];
    else process.env[key] = previous;
  });
  const at = (vcpu: number, memGiB: number, cap: Record<string, number> = {}) => {
    const r = resolveAgentCompute("large", { vcpu, memGiB }, [{ source: "plan", values: cap }]);
    return [r.cpus, r.memory];
  };
  delete process.env[key];
  assert.deepEqual(at(1, 32), ["1", "32Gi"], "no rule unless it is set");
  process.env[key] = "13Gi:4";
  assert.deepEqual(at(1, 32), ["4", "32Gi"]);
  assert.deepEqual(at(1, 13), ["1", "13Gi"], "13 itself is not over");
  assert.deepEqual(at(8, 28), ["8", "28Gi"]);
  assert.deepEqual(at(1, 32, { vcpu: 4, memGiB: 14 }), ["4", "14Gi"], "after the plan's own ceiling");
  assert.deepEqual(at(1, 32, { vcpu: 2, memGiB: 6 }), ["1", "6Gi"]);
  assert.deepEqual(at(2, 20, { vcpu: 2 }), ["2", "13Gi"], "a ceiling without the cores: less memory instead");
  for (const bad of ["13Gi", "13Gi:4:8", "lots:4"]) {
    process.env[key] = bad;
    assert.throws(() => at(1, 1), /FOLDRUN_RUNNER_BIG_MEMORY/, bad);
  }
});
