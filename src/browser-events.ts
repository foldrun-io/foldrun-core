import { randomUUID } from "node:crypto";
import { cgroupMemory } from "./step-watchdog.ts";

export function isGalleryWeb(spec: { name: string; galleryWeb?: boolean }): boolean {
  return spec.name === "web" && spec.galleryWeb === true;
}

const phases = ["setup", "service", "launch", "attach", "live", "navigate", "actions", "output", "cleanup"] as const;
export type BrowsePhase = typeof phases[number];
type Timed = { callId: string; phase: BrowsePhase; ms: number };
const engines = ["chrome", "chromium", "edge", "firefox", "webkit", "lightpanda", "obscura"] as const;
export const fallbackReasons = ["architecture", "missing", "incompatible", "extensions", "webmcp"] as const;
type Engine = typeof engines[number];
export type BrowserLaunch = {
  kind: "browser.launch"; requestedEngine: Engine; engine: Engine; version: string;
  fallbackReason?: typeof fallbackReasons[number];
};

export function browserLaunch(raw: unknown): BrowserLaunch | undefined {
  if (!raw || typeof raw !== "object") return;
  const r = raw as Record<string, unknown>;
  const engine = engines.find(e => e === r.engine);
  const requestedEngine = engines.find(e => e === r.requestedEngine);
  const version = r.version;
  if (r.kind !== "browser.launch" || !engine || !requestedEngine || typeof version !== "string" ||
      !/^(?:unknown|[0-9]{1,6}(?:\.[0-9]{1,6}){0,4})$/.test(version)) return;
  const event = { kind: r.kind, requestedEngine, engine, version } as const;
  if (engine === requestedEngine && r.fallbackReason === undefined) return event;
  const fallbackReason = fallbackReasons.find(reason => reason === r.fallbackReason);
  if (requestedEngine === "chrome" && engine === "chromium" && fallbackReason) return { ...event, fallbackReason };
}

export type BrowserEvent =
  | BrowserLaunch
  | (Timed & { kind: "browse.phase"; edge: "start" | "end" })
  | (Timed & { kind: "browser.crash" | "browse.timeout" })
  | { kind: "browser.memory"; percent: 80 | 90 | 95; usedBytes: number; limitBytes: number }
  | { kind: "browser.oom"; limitBytes?: number };

const integer = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
const phaseOf = (v: unknown) => phases.find(p => p === v);

// Reconstruct, never spread, records crossing the sandbox boundary. Only
// the worker can confirm an OOM, never a driver or the gallery program.
export function driverBrowserEvent(raw: unknown): BrowserEvent | undefined {
  if (!raw || typeof raw !== "object") return;
  const { kind, phase, callId, ms, edge, percent, usedBytes, limitBytes } = raw as Record<string, unknown>;
  if (kind === "browser.launch") return browserLaunch(raw);
  if (kind === "browser.memory" && (percent === 80 || percent === 90 || percent === 95) &&
      integer(usedBytes) && integer(limitBytes) && limitBytes > 0) return { kind, percent, usedBytes, limitBytes };
  const name = phaseOf(phase);
  if (!name || typeof callId !== "string" || !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(callId) || !integer(ms)) return;
  if (kind === "browse.phase" && (edge === "start" || edge === "end")) return { kind, phase: name, callId, ms, edge };
  if (kind === "browser.crash" || kind === "browse.timeout") return { kind, phase: name, callId, ms };
}

export type BrowserReporter = (event: BrowserEvent) => void;

// One sampler per driver, including the gaps between live calls.
export function browserPressure(report: BrowserReporter, read = () => cgroupMemory(undefined, "raw")) {
  let last = 0;
  return () => {
    const sample = read();
    if (!sample) return;
    const { used, limit } = sample;
    const now = 100 * used / limit;
    for (const percent of [80, 90, 95] as const) {
      if (last < percent && now >= percent) report({ kind: "browser.memory", percent, usedBytes: used, limitBytes: limit });
    }
    last = now;
  };
}

// fd 3 carries only transitions. The driver owns ids, timing and pairing.
export function browseTrail(report: BrowserReporter, fatal?: (kind: "browser.crash" | "browse.timeout", phase: BrowsePhase, acted: boolean) => void) {
  const callId = randomUUID();
  let phase: BrowsePhase = "setup";
  let started = performance.now();
  let done = false;
  const elapsed = () => Math.round(performance.now() - started);
  const edge = (edge: "start" | "end") => report({ kind: "browse.phase", callId, phase, edge, ms: edge === "start" ? 0 : elapsed() });
  edge("start");
  function finish(kind?: "browser.crash" | "browse.timeout") {
    if (done) return;
    done = true;
    edge("end");
    if (kind) report({ kind, phase, callId, ms: elapsed() });
  }
  let pending = "";
  let changes = 0;
  return {
    finish,
    get phase() { return phase; },
    read(chunk: Buffer) {
      if (done) return;
      pending += chunk.toString();
      const lines = pending.split("\n");
      pending = lines.pop()!;
      if (pending.length > 256) pending = "";
      for (const line of lines) {
        if (done) break;
        if (line.length > 256) continue;
        let msg;
        try { msg = JSON.parse(line); } catch { continue; }
        if (msg?.kind === "browser.launch") {
          const launch = browserLaunch(msg);
          if (launch && ++changes <= 48) report(launch);
          continue;
        }
        const next = phaseOf(msg?.phase);
        if (!next) continue;
        // Limit routine transitions, never the terminal record or its phase.
        const terminal = msg.kind === "browser.crash" || msg.kind === "browse.timeout";
        if (!terminal && ++changes > 48) continue;
        if (next !== phase) {
          edge("end");
          phase = next;
          started = performance.now();
          edge("start");
        }
        if (terminal) {
          finish(msg.kind);
          fatal?.(msg.kind, phase, msg.acted === true);
        }
      }
    },
  };
}
