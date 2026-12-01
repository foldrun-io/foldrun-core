// The limits one shell command runs under, on both loops a step can run on: the SDK (Claude Code's own switches, set
// in its environment) and foldrun's (engine-tools.ts, given as an option — never read from env, which holds the
// tenant's secrets by name). One function decides them, so a step behaves the same on either engine.
//
// - How long a command may run: the SDK's own cap is 10 minutes whatever the step allows, so a 20-minute build in
//   a step with `timeout: 1800` was cut off at 10. The step's `timeout:` raises it; it never lowers the 10 minutes
//   (the step's own timer ends the step anyway).
// - How much memory one command may hold: inside a sandbox with a memory limit, a runaway command used to fill the
//   whole sandbox, and the kernel could kill the model process instead of the command, losing the step. Claude Code
//   holds its commands under a cgroup of their own at this figure, where the sandbox lets it make one.
// - How many sub-agents at once: Claude Code allows 20 in one sandbox. They share its CPU and memory and all spend
//   the same plan credit, so the number follows the sandbox's CPUs.
// - Sub-agents may not start sub-agents (depth 1); subagents.ts already denies them the delegate tools.

import { readFileSync } from "node:fs";

export interface CommandLimits {
  /** The longest one command may run, in ms. Absent: the loop's own cap (10 minutes). */
  maxMs?: number;
  /** false: Bash's run_in_background is refused. Absent: allowed. */
  background?: boolean;
}

/** What the sandbox this process runs in was given: from its own cgroup (v2, else v1). Null where there is no
 *  limit or it cannot be read — a person's machine, an in-process runner. */
export interface SandboxShape {
  memoryBytes: number | null;
  cpus: number | null;
}

/** The SDK's own cap on one command, and foldrun's loop's (engine-tools.ts BASH_MAX_MS). */
export const COMMAND_CAP_MS = 600_000;
/** The longest a Node timer can wait: above it setTimeout fires after 1 ms, so no cap may be longer (Codex). */
export const TIMER_MAX_MS = 2_147_483_647;
/** Claude Code's own default for sub-agents at once; ours is never above it. */
const SDK_SUBAGENTS = 20;
/** One command may hold this share of the sandbox's memory: the rest is the model process's and the shell's. */
const COMMAND_MEMORY_SHARE = 0.75;
/** Below this a sandbox is too small to split: Claude Code's own floor for its cgroup is 1 GiB as well. */
const MIN_SPLIT_BYTES = 1024 ** 3;

export type Read = (file: string) => string | null;
const readOr: Read = (file) => {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return null;
  }
};

/** This process's own cgroup and every one above it, nearest first: in a container (its own cgroup namespace) only
 *  "", the root; on a host, a systemd scope may be limited where the root is not (Codex). v2 is one line `0::<path>`;
 *  v1 names each controller's path, `<n>:memory:<path>`. */
export function cgroupDirs(read: Read, controller: string | null): string[] {
  const own = read("/proc/self/cgroup") ?? "";
  const line = own.split("\n").find((l) => (controller === null ? l.startsWith("0::") : l.split(":")[1]?.split(",").includes(controller)));
  const rel = line ? line.slice(line.indexOf(":", line.indexOf(":") + 1) + 1).trim() : "/";
  const parts = rel.split("/").filter((x) => x && x !== "..");
  const dirs: string[] = [];
  for (let n = parts.length; n >= 0; n--) dirs.push(parts.slice(0, n).map((x) => `/${x}`).join(""));
  return dirs;
}

/** The tightest of a figure up the tree: the nearest limit may be loose where one above is not. */
function tightest(values: (number | null)[]): number | null {
  const set = values.filter((v): v is number => v !== null);
  return set.length ? Math.min(...set) : null;
}

export function sandboxShape(read: Read = readOr): SandboxShape {
  // v2: memory.max is bytes or "max"; cpu.max is "<quota> <period>" or "max <period>".
  // v1: memory.limit_in_bytes is a huge number when unlimited; cfs_quota_us is -1 when unlimited.
  const v2 = read("/sys/fs/cgroup/cgroup.controllers") !== null;
  const memOf = (raw: string | null | undefined): number | null => {
    const n = Number(raw?.trim());
    // A v1 "unlimited" is page-rounded 2^63; anything over 1 PiB is no limit.
    return raw !== null && raw !== undefined && Number.isFinite(n) && n > 0 && n < 2 ** 50 ? n : null;
  };
  const cpuOf = (q: number, p: number): number | null => (q > 0 && p > 0 ? q / p : null);
  if (v2) {
    const dirs = cgroupDirs(read, null);
    const memoryBytes = tightest(dirs.map((d) => memOf(read(`/sys/fs/cgroup${d}/memory.max`))));
    const cpus = tightest(
      dirs.map((d) => {
        const [q, p] = (read(`/sys/fs/cgroup${d}/cpu.max`)?.trim() ?? "max").split(/\s+/);
        return q === "max" ? null : cpuOf(Number(q), Number(p));
      }),
    );
    return { memoryBytes, cpus };
  }
  const memoryBytes = tightest(cgroupDirs(read, "memory").map((d) => memOf(read(`/sys/fs/cgroup/memory${d}/memory.limit_in_bytes`))));
  const cpuDirs = cgroupDirs(read, "cpu");
  const cpus = tightest(cpuDirs.map((d) => cpuOf(Number(read(`/sys/fs/cgroup/cpu${d}/cpu.cfs_quota_us`)?.trim()), Number(read(`/sys/fs/cgroup/cpu${d}/cpu.cfs_period_us`)?.trim()))));
  return { memoryBytes, cpus };
}

/** Sub-agents at once for a sandbox of this many CPUs: two per CPU, 2 to 8; 4 when the CPUs are not known. */
export function subagentsFor(cpus: number | null): number {
  if (cpus === null || !(cpus > 0)) return 4;
  return Math.min(8, SDK_SUBAGENTS, Math.max(2, Math.round(cpus * 2)));
}

/** A step's command limits: from its `timeout:` (seconds) and, for the SDK's environment, the sandbox's shape. */
export function stepCommandLimits(o: { timeoutSec?: number }): CommandLimits {
  const ms = o.timeoutSec && o.timeoutSec > 0 ? Math.min(TIMER_MAX_MS, Math.round(o.timeoutSec * 1000)) : 0;
  return ms > COMMAND_CAP_MS ? { maxMs: ms } : {};
}

/** The same limits as Claude Code's environment names, for the SDK's model process. Set after the step's own env,
 *  so a secret with one of these names cannot steer them. */
export function sdkLimitEnv(limits: CommandLimits, shape: SandboxShape): Record<string, string> {
  const env: Record<string, string> = {
    CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH: "1",
    CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS: String(subagentsFor(shape.cpus)),
  };
  if (limits.maxMs) env.BASH_MAX_TIMEOUT_MS = String(limits.maxMs);
  if (limits.background === false) env.CLAUDE_CODE_DISABLE_BACKGROUND_TASKS = "1";
  if (shape.memoryBytes !== null && shape.memoryBytes >= MIN_SPLIT_BYTES) {
    env.CLAUDE_CODE_TOOL_MEMORY_LIMIT = `${Math.floor((shape.memoryBytes * COMMAND_MEMORY_SHARE) / 1024 ** 2)}m`;
  }
  return env;
}
