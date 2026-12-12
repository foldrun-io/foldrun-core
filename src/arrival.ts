// When a door received an event, for ordering a debounced burst's events
// (In/Out S3): a sub-millisecond reading that never repeats in one process,
// so two events received in the same millisecond keep their order however
// long each one's checks take before it is held.
// One reading for the whole process, however many copies of this module
// its bundles load (Codex).
import { performance } from "node:perf_hooks";
import { processState } from "./process-state.ts";

const clock = processState("arrival", () => ({ last: 0 }));

/** Milliseconds since the epoch, with a fraction; strictly increasing in this process. */
export function arrivalNow(): number {
  let t = performance.timeOrigin + performance.now();
  if (t <= clock.last) t = clock.last + 0.001;
  clock.last = t;
  return t;
}
