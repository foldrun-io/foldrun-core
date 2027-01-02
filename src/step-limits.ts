// Sandbox presets and per-dimension compute limits. Keep these independent
// of the executor so the checker, migration and local sessions can use them.

import { resolveCaps, type CapLayer } from "./caps.ts";
import { platform } from "./platform.ts";
import { anyMemoryMi, diskQuantityMi, quantityMi, readCompute, readResources, type ComputeAsk, type ResourceOverride } from "./resources.ts";

export function sizeLimits(size?: "small" | "large" | "heavy"): { cpus: string; memory: string } {
  if (size === "small") {
    return {
      cpus: platform.setting("FOLDRUN_RUNNER_CPUS_SMALL") ?? "1",
      memory: platform.setting("FOLDRUN_RUNNER_MEMORY_SMALL") ?? "1Gi",
    };
  }
  if (size === "heavy") {
    // For steps that render a browser or hold real data. The memory figure is
    // a hard ceiling (memory is not compressible — over it, the kernel OOM-kills
    // the pod, which on a single-box install can take neighbours with it). The
    // cpus figure is both the rate its seconds are priced at and, since
    // 26 Oct 2026, the cores the sandbox is capped at.
    return {
      cpus: platform.setting("FOLDRUN_RUNNER_CPUS_HEAVY") ?? "4",
      memory: platform.setting("FOLDRUN_RUNNER_MEMORY_HEAVY") ?? "8Gi",
    };
  }
  return {
    cpus: platform.setting("FOLDRUN_RUNNER_CPUS") ?? "2",
    memory: platform.setting("FOLDRUN_RUNNER_MEMORY") ?? "2g",
  };
}

/** What one step's sandbox holds: cores and memory (each a hard limit and a
 *  billing figure) and, where the agent set it, disk. */
export interface StepLimits {
  cpus: string;
  memory: string;
  /** Ephemeral storage limit. Null uses the executor’s preset. */
  disk: string | null;
}

/**
 * The class's figures with an agent's `resources:` over them, key by key.
 *
 * `atLeastClass` is for a retry that moved the step up a class after the
 * cluster ended it for want of memory or disk: each override is raised to
 * the bigger class's figure, so `memory: 3Gi` OOM-killed at large retries at
 * heavy's 8Gi rather than the same 3Gi that already failed.
 */
export function resolveResources(
  size?: "small" | "large" | "heavy",
  override?: ResourceOverride | null,
  opts: { atLeastClass?: boolean; ceiling?: "small" | "large" | "heavy"; onRaise?: (figure: string, requested: number, ceiling: number) => void } = {},
): StepLimits {
  const base = sizeLimits(size);
  const bigger = (mine: number, theirs: number) => (opts.atLeastClass ? Math.max(mine, theirs) : mine);
  const baseMi = anyMemoryMi(base.memory);
  let cpus = base.cpus;
  if (override?.cpu !== undefined) {
    const b = Number(base.cpus);
    cpus = String(Number.isFinite(b) ? bigger(override.cpu, b) : override.cpu);
  }
  let memory = base.memory;
  if (override?.memory !== undefined) {
    const mi = quantityMi(override.memory);
    memory = Number.isFinite(baseMi) && opts.atLeastClass && baseMi > mi ? base.memory : override.memory;
  }
  // Disk the same way: a step evicted for disk at its own `disk: 2Gi` would
  // fail again at 2Gi, whatever class the retry moved it to.
  let disk = override?.disk ?? null;
  if (disk && opts.atLeastClass) {
    const classMi = diskQuantityMi(classDisk(size));
    if (Number.isFinite(classMi) && classMi > quantityMi(disk)) disk = null;
  }
  if (opts.ceiling) {
    const ceiling = sizeLimits(opts.ceiling);
    const diskCeiling = classDisk(opts.ceiling);
    const figures = (cpu: string, mem: string, storage: string | null) => ({
      cpu: Number.isFinite(Number(cpu)) ? Number(cpu) : undefined,
      memory: anyMemoryMi(mem),
      disk: storage === null ? undefined : diskQuantityMi(storage),
    });
    const { raised } = resolveCaps([
      { source: "size", values: figures(ceiling.cpus, ceiling.memory, diskCeiling) },
      { source: "resources", values: figures(cpus, memory, disk ?? classDisk(size)) },
    ]);
    for (const cap of raised) {
      if (cap.requested !== null) opts.onRaise?.(cap.key, cap.requested, cap.ceiling);
      if (cap.key === "cpu") cpus = ceiling.cpus;
      else if (cap.key === "memory") memory = ceiling.memory;
      else disk = diskCeiling;
    }
  }
  return { cpus, memory, disk };
}

/** The node disk a class may write (the k8s `ephemeral-storage` limit;
 *  Docker has no per-container cap). Env-tunable like the cores and memory. */
export function classDisk(size?: "small" | "large" | "heavy"): string {
  if (size === "small") return process.env.FOLDRUN_RUNNER_DISK_SMALL ?? "2Gi";
  if (size === "heavy") return process.env.FOLDRUN_RUNNER_DISK_HEAVY ?? "20Gi";
  return process.env.FOLDRUN_RUNNER_DISK ?? "8Gi";
}


type Size = Parameters<typeof sizeLimits>[0];

function presetCores(cpus: string): number {
  return cpus.trim().endsWith("m") ? Number(cpus.trim().slice(0, -1)) / 1000 : Number(cpus);
}

function presetGiB(quantity: string): number {
  return anyMemoryMi(quantity) / 1024;
}

export function computeOfClass(size?: Size): Required<ComputeAsk> {
  const base = sizeLimits(size);
  const compute = { vcpu: presetCores(base.cpus), memGiB: presetGiB(base.memory), diskGiB: diskQuantityMi(classDisk(size)) / 1024 };
  for (const [key, value] of Object.entries(compute)) {
    if (!Number.isFinite(value)) throw new Error(`invalid ${size ?? "large"} sandbox preset for ${key}`);
  }
  return compute;
}

const inGiB = (value: number) => `${value.toLocaleString("en-US", { useGrouping: false, maximumSignificantDigits: 17 })}Gi`;

export function computeFields({ vcpu, memGiB, diskGiB }: ComputeAsk) {
  return {
    ...(vcpu === undefined ? {} : { vcpu }),
    ...(memGiB === undefined ? {} : { memory: inGiB(memGiB) }),
    ...(diskGiB === undefined ? {} : { disk: inGiB(diskGiB) }),
  };
}

export function computeLine(compute: ComputeAsk): string {
  return `compute: {${Object.entries(computeFields(compute)).map(([key, value]) => `${key}: ${value}`).join(", ")}}`;
}

/** The old fields are read only to explain or migrate them. */
export function removedAgentCompute(authored: Record<string, unknown>) {
  const guardrail = authored.guardrail;
  const inner = guardrail && typeof guardrail === "object" ? guardrail : {};
  const keys = (["size", "resources"] as const).filter(key => Object.hasOwn(authored, key) || (key === "resources" && Object.hasOwn(inner, key)));
  if (!keys.length) return null;
  const size = authored.size === "small" || authored.size === "heavy" ? authored.size : "large";
  const raw = Object.hasOwn(authored, "resources") ? authored.resources : (inner as Record<string, unknown>).resources;
  const { value } = readResources(raw);
  const old = resolveResources(size, value);
  // Leave default dimensions inherited, including on a retry at a larger preset.
  const compute: ComputeAsk = {
    vcpu: size !== "large" || value.cpu !== undefined ? presetCores(old.cpus) : undefined,
    memGiB: size !== "large" || value.memory !== undefined ? presetGiB(old.memory) : undefined,
    diskGiB: size !== "large" || value.disk !== undefined ? diskQuantityMi(old.disk ?? classDisk(size)) / 1024 : undefined,
  };
  for (const [key, amount] of Object.entries(compute)) {
    if (amount !== undefined && !Number.isFinite(amount)) throw new Error(`invalid ${size} sandbox preset for ${key}`);
  }
  const alreadySet = readCompute(authored.compute, "agent").value;
  const replacement = resolveCaps([{ source: "old fields", values: { ...compute } }, { source: "compute", values: { ...alreadySet } }]).values;
  return { keys, replacement, message: `${keys.map(key => `${key}:`).join(" and ")} removed from agents — replace with \`${computeLine(replacement)}\`` };
}

export function webActionAllowed(scripts: { name: string }[], env: Record<string, string>, ...actions: string[]): boolean {
  if (!scripts.some((s) => s.name === "web")) return false;
  const allowed = env.FOLDRUN_WEB_ACTIONS?.split(",").map((a) => a.trim());
  return actions.some((a) => !allowed || allowed.includes(a));
}

/** Does this step grant a browser? `web` with its browse action allowed. */
export function grantsBrowsing(scripts: { name: string }[], env: Record<string, string>): boolean {
  return webActionAllowed(scripts, env, "browse");
}

/** Fill omitted dimensions from the baseline, then apply all sandbox ceilings. */
/** FOLDRUN_RUNNER_BIG_MEMORY, `13Gi:4`: a sandbox with more memory than the
 *  first figure holds at least the second in vCPU (owner, 2 Jan 2027: 1 vCPU
 *  with 32 GiB takes a whole big server and pays for a small part of it).
 *  Unset, as on a laptop or a self-hosted install: no such rule. */
function bigMemoryRule(): { memGiB: number; vcpu: number } | null {
  const raw = platform.setting("FOLDRUN_RUNNER_BIG_MEMORY")?.trim();
  if (!raw) return null;
  const [memory, cores, ...more] = raw.split(":");
  const rule = { memGiB: presetGiB(memory), vcpu: Number(cores) };
  if (more.length || !(rule.memGiB > 0 && Number.isFinite(rule.memGiB) && rule.vcpu > 0 && Number.isFinite(rule.vcpu))) throw new Error("invalid FOLDRUN_RUNNER_BIG_MEMORY: write 13Gi:4");
  return rule;
}

export function resolveAgentCompute(size: Size, agent: ComputeAsk, ceilings: readonly CapLayer[], browsing = false): StepLimits {
  const base = computeOfClass(size);
  if (browsing && agent.memGiB === undefined) {
    const browse = presetGiB(platform.setting("FOLDRUN_RUNNER_MEMORY_BROWSE") ?? "2Gi");
    if (!Number.isFinite(browse) || browse <= 0) throw new Error("invalid browse memory preset");
    base.memGiB = Math.max(base.memGiB, browse);
  }
  const { values } = resolveCaps([
    { source: "sandbox", values: { ...base, ...agent } },
    ...ceilings,
  ]);
  const rule = bigMemoryRule();
  if (rule && values.memGiB > rule.memGiB && values.vcpu < rule.vcpu) {
    // Under a ceiling that has no such cores, the memory comes down instead.
    const most = resolveCaps(ceilings).values.vcpu;
    if (most === undefined || most >= rule.vcpu) values.vcpu = rule.vcpu;
    else values.memGiB = rule.memGiB;
  }
  return { cpus: String(values.vcpu), memory: inGiB(values.memGiB), disk: inGiB(values.diskGiB) };
}
