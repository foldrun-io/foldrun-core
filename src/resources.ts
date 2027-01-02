/** The sizes offered first wherever a sandbox's size is chosen (owner, 2 Jan
 *  2027): each nearly fills one AWS server on foldrun's cloud (2 vCPU 8 GiB,
 *  4/8, 4/16, 8/16, 8/32), the rest being what the server's own system and the
 *  node agents take. Measured the same day: Karpenter counts about 13.5 GiB
 *  free on a 16 GiB server, so 13, not 14. Suggestions, never the only sizes:
 *  any `compute:` within the limits stands. */
export const READY_SIZES: readonly { vcpu: number; memGiB: number }[] = [
  { vcpu: 2, memGiB: 6 },
  { vcpu: 4, memGiB: 6 },
  { vcpu: 4, memGiB: 13 },
  { vcpu: 8, memGiB: 13 },
  { vcpu: 8, memGiB: 28 },
];

/** A ready size as an agent's file writes it. */
export const readySizeText = (s: { vcpu: number; memGiB: number }): string => `{vcpu: ${s.vcpu}, memory: ${s.memGiB}Gi}`;

/** Bounds used by the retired resources field during migration. */
export const RESOURCE_BOUNDS = {
  cpu: { min: 0.5, max: 8, step: 0.5 },
  memoryMi: { min: 256, max: 16 * 1024, step: 256 },
  diskGi: { min: 1, max: 40, step: 1 },
} as const;

/** The overrides an agent asked for, normalised: cores as a number, memory
 *  in Mi and disk in Gi as quantities both Kubernetes and Docker accept. */
export interface ResourceOverride {
  cpu?: number;
  memory?: string;
  disk?: string;
}

const KEYS = ["cpu", "memory", "disk"] as const;

/** A size in MiB: 512Mi, 4Gi, 1.5Gi (and Docker's 4g, 512m). NaN when it is
 *  not one. A bare number is refused, because 4 could mean four of anything;
 *  so are G and M, which are decimal to Kubernetes and binary to Docker —
 *  an agent's figure means one thing everywhere it is read. */
export function quantityMi(q: unknown): number {
  if (typeof q !== "string") return NaN;
  const m = /^(\d+(?:\.\d+)?)\s*(Mi|Gi|m|g)$/.exec(q.trim());
  if (!m) return NaN;
  const n = Number(m[1]);
  return m[2] === "Gi" || m[2] === "g" ? n * 1024 : n;
}

/** An install's memory figure in MiB. Accept Kubernetes quantities and
 *  keep the binary meanings of Docker's k/m/g/t preset suffixes. */
export function anyMemoryMi(q: unknown): number {
  return presetQuantityMi(q, true);
}

/** An install's Kubernetes disk quantity in MiB. */
export function diskQuantityMi(q: unknown): number {
  return presetQuantityMi(q, false);
}

function presetQuantityMi(q: unknown, docker: boolean): number {
  const m = /^(\+?(?:\d+(?:\.\d*)?|\.\d+))\s*([KMGTPE]i|[numkKMGTPEgtb]|[eE][+-]?\d+)?$/.exec(String(q ?? "").trim());
  if (!m) return NaN;
  const MiB = 2 ** 20;
  const bin: Record<string, number> = { Ki: 2 ** 10, Mi: MiB, Gi: 2 ** 30, Ti: 2 ** 40, Pi: 2 ** 50, Ei: 2 ** 60 };
  const dockerUnits: Record<string, number> = { k: 2 ** 10, m: MiB, g: 2 ** 30, t: 2 ** 40, b: 1 };
  const dec: Record<string, number> = { n: 1e-9, u: 1e-6, m: 1e-3, k: 1e3, K: 1e3, M: 1e6, G: 1e9, T: 1e12, P: 1e15, E: 1e18 };
  const unit = m[2] ?? "";
  const scale = unit === "" ? 1 : bin[unit] ?? (docker ? dockerUnits[unit] : undefined) ?? dec[unit];
  const bytes = /^[eE]./.test(unit) ? Number(m[1] + unit) : Number(m[1]) * scale;
  return bytes / MiB;
}

const shown = (v: unknown) => (typeof v === "string" || typeof v === "number" ? String(v) : Array.isArray(v) ? "a list" : "a map");

/** Read `resources:` — what applies, and why anything else does not. A key
 *  that fails is dropped (the class's figure holds), never guessed at. */
export function readResources(raw: unknown): { value: ResourceOverride; problems: string[] } {
  const value: ResourceOverride = {};
  const problems: string[] = [];
  if (raw === undefined || raw === null) return { value, problems };
  if (typeof raw !== "object" || Array.isArray(raw)) {
    return { value, problems: [`is ${shown(raw)}, not a map — write {cpu: 2, memory: 4Gi, disk: 10Gi}`] };
  }
  const r = raw as Record<string, unknown>;
  for (const k of Object.keys(r)) {
    if (!(KEYS as readonly string[]).includes(k)) problems.push(`\`${k}\` is not one of cpu, memory, disk — it is ignored`);
  }
  const { cpu: C, memoryMi: M, diskGi: D } = RESOURCE_BOUNDS;
  if (r.cpu !== undefined && r.cpu !== null) {
    // A number, or a string of one — never a list or a map coerced (`[2]`
    // is 2 to Number(), and a map's own toString may throw).
    const numeric = typeof r.cpu === "number" || (typeof r.cpu === "string" && /^\s*\d+(\.\d+)?\s*$/.test(r.cpu));
    const n = numeric ? Number(r.cpu) : NaN;
    if (!Number.isFinite(n)) problems.push(`cpu: ${shown(r.cpu)} is not a number of cores — write 2 or 0.5`);
    else if (n < C.min || n > C.max || Math.round(n / C.step) * C.step !== n) problems.push(`cpu: ${n} is not ${C.min} to ${C.max} cores in halves — the class's cores are used`);
    else value.cpu = n;
  }
  if (r.memory !== undefined && r.memory !== null) {
    const mi = quantityMi(r.memory);
    if (!Number.isFinite(mi)) problems.push(`memory: ${shown(r.memory)} is not a size — write 4Gi or 512Mi${/\d\s*[GM]$/.test(String(shown(r.memory))) ? " (Gi and Mi: G and M are read two ways)" : ""}`);
    else if (mi < M.min || mi > M.max || mi % M.step !== 0) problems.push(`memory: ${shown(r.memory)} is not 256Mi to 16Gi in multiples of 256Mi — the class's memory is used`);
    else value.memory = `${mi}Mi`;
  }
  if (r.disk !== undefined && r.disk !== null) {
    const mi = quantityMi(r.disk);
    const gi = mi / 1024;
    if (!Number.isFinite(mi)) problems.push(`disk: ${shown(r.disk)} is not a size — write 10Gi`);
    else if (!Number.isInteger(gi) || gi < D.min || gi > D.max) problems.push(`disk: ${shown(r.disk)} is not a whole 1Gi to 40Gi — the class's disk is used`);
    else value.disk = `${gi}Gi`;
  }
  return { value, problems };
}

/** For `foldrun check`: every reason, in one message, or null. */
export function resourcesProblem(v: unknown): string | null {
  const { problems } = readResources(v);
  return problems.length ? problems.join("; ") : null;
}

/** Whether an override changes anything. */
export function hasOverride(o: ResourceOverride | null | undefined): o is ResourceOverride {
  return !!o && (o.cpu !== undefined || o.memory !== undefined || o.disk !== undefined);
}

/** `compute:` — the most the steps running inside one scope may hold
 *  together, in cores, memory and disk (27 Oct 2026: disk, and the scopes
 *  past the account). Written in the account's AGENTS.md (its pool), a
 *  workspace's AGENTS.md (that workspace's pool) and a flow (each run's
 *  pool). Each level only narrows the one above it — the plan or install
 *  caps the account (platform limits.ts). Here it is only read:
 *
 *    compute: { vcpu: 4, memory: 8Gi, disk: 40Gi }
 */
export interface ComputeAsk {
  vcpu?: number;
  memGiB?: number;
  diskGiB?: number;
}

export function readCompute(raw: unknown, scope: "pool" | "agent" = "pool"): { value: ComputeAsk; problems: string[] } {
  const value: ComputeAsk = {};
  const problems: string[] = [];
  if (raw === undefined || raw === null) return { value, problems };
  if (typeof raw !== "object" || (Object.getPrototypeOf(raw) !== Object.prototype && Object.getPrototypeOf(raw) !== null)) {
    return { value, problems: [`is ${raw instanceof Date ? "a YAML date" : shown(raw)}, not a map — write {vcpu: 4, memory: 8Gi, disk: 40Gi}`] };
  }
  const r = raw as Record<string, unknown>;
  for (const k of Object.keys(r)) {
    if (k !== "vcpu" && k !== "memory" && k !== "disk") problems.push(`\`${k}\` is not vcpu, memory or disk${scope === "pool" ? " — it is ignored" : ""}`);
  }
  if (r.vcpu !== undefined && r.vcpu !== null) {
    const numeric = typeof r.vcpu === "number" || (typeof r.vcpu === "string" && /^\s*\d+(\.\d+)?\s*$/.test(r.vcpu));
    const n = numeric ? Number(r.vcpu) : NaN;
    // Agents can carry fractional values inherited from an install preset.
    const valid = scope === "agent" ? n >= 0.25 : n >= 0.5 && Number.isInteger(n * 2);
    if (!Number.isFinite(n) || !valid) problems.push(`vcpu: ${shown(r.vcpu)} is not a number of cores, ${scope === "agent" ? "0.25 or more" : "0.5 or more in halves"}`);
    else value.vcpu = n;
  }
  if (r.memory !== undefined && r.memory !== null) {
    const mi = quantityMi(r.memory);
    if (!Number.isFinite(mi) || (scope === "agent" ? mi <= 0 : mi < 256)) problems.push(`memory: ${shown(r.memory)} is not ${scope === "agent" ? "a positive size in Mi or Gi" : "a size of 256Mi or more"} — write 8Gi`);
    else value.memGiB = mi / 1024;
  }
  if (r.disk !== undefined && r.disk !== null) {
    const mi = quantityMi(r.disk);
    if (!Number.isFinite(mi) || (scope === "agent" ? mi <= 0 : mi < 1024)) problems.push(`disk: ${shown(r.disk)} is not ${scope === "agent" ? "a positive size in Mi or Gi" : "a size of 1Gi or more"} — write 40Gi`);
    else value.diskGiB = mi / 1024;
  }
  return { value, problems };
}

export function computeProblem(v: unknown, scope?: "pool" | "agent"): string | null {
  const { problems } = readCompute(v, scope);
  return problems.length ? problems.join("; ") : null;
}
