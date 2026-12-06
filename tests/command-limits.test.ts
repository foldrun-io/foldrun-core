// Each command's limits on both loops (src/command-limits.ts): read from the sandbox's cgroup, decided once, given
// to the SDK as Claude Code's environment names and to foldrun's loop as an option, and kept by its Bash tool.

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { sandboxShape, sdkLimitEnv, stepCommandLimits, subagentsFor, COMMAND_CAP_MS } from "../src/command-limits.ts";
import { executeStep, type QueryFn } from "../src/step-exec.ts";
import { readOptions } from "../src/engine-common.ts";
import { ENGINE_TOOLS, BASH_DEFAULT_MS, type ToolContext } from "../src/engine-tools.ts";

const files = (m: Record<string, string>) => (f: string) => (f in m ? m[f] : null);

test("sandboxShape reads cgroup v2, v1, and no limit as null", () => {
  const v2 = { "/sys/fs/cgroup/cgroup.controllers": "cpu memory\n", "/proc/self/cgroup": "0::/\n" };
  assert.deepEqual(sandboxShape(files({ ...v2, "/sys/fs/cgroup/memory.max": "4294967296\n", "/sys/fs/cgroup/cpu.max": "200000 100000\n" })), { memoryBytes: 4 * 1024 ** 3, cpus: 2 });
  assert.deepEqual(sandboxShape(files({ ...v2, "/sys/fs/cgroup/memory.max": "max\n", "/sys/fs/cgroup/cpu.max": "max 100000\n" })), { memoryBytes: null, cpus: null });
  const v1 = { "/proc/self/cgroup": "5:memory:/\n4:cpu,cpuacct:/\n" };
  assert.deepEqual(
    sandboxShape(files({ ...v1, "/sys/fs/cgroup/memory/memory.limit_in_bytes": "1073741824", "/sys/fs/cgroup/cpu/cpu.cfs_quota_us": "50000", "/sys/fs/cgroup/cpu/cpu.cfs_period_us": "100000" })),
    { memoryBytes: 1024 ** 3, cpus: 0.5 },
  );
  // v1's "unlimited" is a page-rounded 2^63, and -1 is no CPU quota.
  assert.deepEqual(sandboxShape(files({ ...v1, "/sys/fs/cgroup/memory/memory.limit_in_bytes": "9223372036854771712", "/sys/fs/cgroup/cpu/cpu.cfs_quota_us": "-1", "/sys/fs/cgroup/cpu/cpu.cfs_period_us": "100000" })), { memoryBytes: null, cpus: null });
  assert.deepEqual(sandboxShape(files({})), { memoryBytes: null, cpus: null });
});

test("sandboxShape reads this process's own cgroup and the tightest limit above it, not the root alone (Codex)", () => {
  // A host runner in a systemd scope: the root is unlimited, the scope is not, and its slice is tighter on CPU.
  const read = files({
    "/sys/fs/cgroup/cgroup.controllers": "cpu memory",
    "/proc/self/cgroup": "0::/runner.slice/step.scope\n",
    "/sys/fs/cgroup/memory.max": "max",
    "/sys/fs/cgroup/runner.slice/memory.max": "max",
    "/sys/fs/cgroup/runner.slice/step.scope/memory.max": "2147483648",
    "/sys/fs/cgroup/runner.slice/cpu.max": "100000 100000",
    "/sys/fs/cgroup/runner.slice/step.scope/cpu.max": "400000 100000",
  });
  assert.deepEqual(sandboxShape(read), { memoryBytes: 2 * 1024 ** 3, cpus: 1 });
});

test("a step's timeout raises the 10-minute cap on one command, never lowers it", () => {
  assert.deepEqual(stepCommandLimits({}), {});
  assert.deepEqual(stepCommandLimits({ timeoutSec: 300 }), {});
  assert.deepEqual(stepCommandLimits({ timeoutSec: COMMAND_CAP_MS / 1000 }), {});
  assert.deepEqual(stepCommandLimits({ timeoutSec: 1800 }), { maxMs: 1_800_000 });
  // Never past a Node timer's longest wait, where setTimeout fires at once (Codex).
  assert.deepEqual(stepCommandLimits({ timeoutSec: 10 ** 9 }), { maxMs: 2_147_483_647 });
});

test("sub-agents at once follow the sandbox's CPUs: 2 to 8, 4 when unknown, never Claude Code's 20", () => {
  assert.equal(subagentsFor(null), 4);
  assert.equal(subagentsFor(0.5), 2);
  assert.equal(subagentsFor(2), 4);
  assert.equal(subagentsFor(16), 8);
});

test("sdkLimitEnv: depth 1, sub-agents, the raised cap and three quarters of the memory per command", () => {
  assert.deepEqual(sdkLimitEnv({ maxMs: 1_800_000 }, { memoryBytes: 4 * 1024 ** 3, cpus: 2 }), {
    CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH: "1",
    CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS: "4",
    BASH_MAX_TIMEOUT_MS: "1800000",
    CLAUDE_CODE_TOOL_MEMORY_LIMIT: "3072m",
  });
  // Too small to split, or no limit: no memory figure; background off is said when asked.
  const small = sdkLimitEnv({ background: false }, { memoryBytes: 512 * 1024 ** 2, cpus: null });
  assert.equal(small.CLAUDE_CODE_TOOL_MEMORY_LIMIT, undefined);
  assert.equal(small.BASH_MAX_TIMEOUT_MS, undefined);
  assert.equal(small.CLAUDE_CODE_DISABLE_BACKGROUND_TASKS, "1");
});

test("a step gives both loops its limits, and the step's own env cannot steer them", async () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-cmdlim-")));
  const agentDir = path.join(root, "agents", "a");
  fs.mkdirSync(agentDir, { recursive: true });
  let seen: Record<string, unknown> | null = null;
  const query: QueryFn = ({ options }) => {
    seen = options as Record<string, unknown>;
    return Object.assign((async function* () {
      yield { type: "result", subtype: "success", result: "done", total_cost_usd: 0 };
    })(), { async interrupt() {} });
  };
  try {
    await executeStep({
      agentDir, workspaceRoot: root, libraryRoot: "/nonexistent",
      prompt: "p", model: "haiku", systemPrompt: "s", allowed: ["Read"], mcpNames: [], mcpServers: {},
      env: { CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH: "9", DISABLE_UPDATES: "0" },
      timeoutSec: 1800, emit: () => {},
    }, query);
    const o = seen as unknown as { env: Record<string, string>; commandLimits: unknown };
    assert.deepEqual(o.commandLimits, { maxMs: 1_800_000 });
    assert.equal(o.env.BASH_MAX_TIMEOUT_MS, "1800000");
    assert.equal(o.env.CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH, "1");
    assert.equal(o.env.DISABLE_UPDATES, "1");
    assert.match(o.env.CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS, /^[2-8]$/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("foldrun's loop takes commandLimits as an option, and refuses one written wrong", () => {
  const base = { model: "m", tools: ["Read"], engineHostShell: true };
  assert.deepEqual(readOptions({ ...base, commandLimits: { maxMs: 1_800_000, background: false } }).commandLimits, { maxMs: 1_800_000, background: false });
  assert.equal(readOptions({ ...base, commandLimits: { background: true } }).commandLimits, undefined);
  assert.throws(() => readOptions({ ...base, commandLimits: { maxMs: "30m" } }), /whole milliseconds/);
  assert.throws(() => readOptions({ ...base, commandLimits: { memory: "1g" } }), /no field memory/);
  assert.throws(() => readOptions({ ...base, commandLimits: { maxMs: 2_147_483_648 } }), /2147483647/);
  // The model is told the limits it runs under (Codex): Bash's description says them.
  const told = readOptions({ ...base, tools: ["Bash"], commandLimits: { maxMs: 1500, background: false } }).tools.find((t) => t.name === "Bash")!;
  assert.match(told.description, /default 1500, at most 1500/);
  assert.match(told.description, /Background commands are switched off/);
  assert.doesNotMatch(told.description, /set run_in_background/);
  const plain = readOptions({ ...base, tools: ["Bash"] }).tools.find((t) => t.name === "Bash")!;
  assert.match(plain.description, /default 120000, at most 600000\)/);
  assert.match(plain.description, /set run_in_background/);
  // Never from env: the tenant's secrets live there.
  assert.equal(readOptions({ ...base, env: { BASH_MAX_TIMEOUT_MS: "9999999" } }).commandLimits, undefined);
});

function ctxIn(dir: string, limits?: ToolContext["commandLimits"]): ToolContext {
  return { cwd: dir, env: { PATH: process.env.PATH }, signal: new AbortController().signal, reads: new Map(), groups: new Set(), ...(limits ? { commandLimits: limits } : {}) };
}

test("Bash keeps the context's limits: background refused when off, a shorter cap cuts a command", async () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "foldrun-cmdlim-bash-")));
  try {
    const off = await ENGINE_TOOLS.Bash.run({ command: "sleep 5", run_in_background: true }, ctxIn(dir, { background: false }));
    assert.equal(off.isError, true);
    assert.match(off.text, /background commands are switched off/);
    // A cap below the 2-minute default is the cap for an unsaid timeout too.
    const t0 = Date.now();
    const cut = await ENGINE_TOOLS.Bash.run({ command: "sleep 30" }, ctxIn(dir, { maxMs: 1500 }));
    assert.match(cut.text, /stopped after 1500 ms/);
    assert.ok(Date.now() - t0 < 10_000);
    assert.ok(BASH_DEFAULT_MS > 1500);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("the engine's model words: a pin is its full id, a set remap wins (even one naming the family), a retired word still stored runs on its family (FOL-753 M1c)", () => {
  const base = { tools: ["Read"], engineHostShell: true, env: {} };
  assert.equal(readOptions({ ...base, model: "opus-5.5" }).model, "claude-opus-5-5");
  assert.equal(readOptions({ ...base, model: "fable" }).model, "claude-fable-5-2");
  assert.equal(readOptions({ ...base, model: "fable", env: { ANTHROPIC_DEFAULT_FABLE_MODEL: "fable" } }).model, "fable");
  assert.equal(readOptions({ ...base, model: "haiku", env: { ANTHROPIC_DEFAULT_HAIKU_MODEL: "gw/small" } }).model, "gw/small");
  assert.equal(readOptions({ ...base, model: "claude-opus-5-5", env: { "ANTHROPIC_DEFAULT_CLAUDE-OPUS-5-5_MODEL": "other" } }).model, "claude-opus-5-5");
  assert.equal(readOptions({ ...base, model: "max" }).model, "claude-opus-5-5");
});
