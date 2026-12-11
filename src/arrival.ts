// When a door received an event, for ordering a debounced burst's events
// (In/Out S3): a sub-millisecond reading that never repeats in one process,
// so two events received in the same millisecond keep their order however
// long each one's checks take before it is held.
import { performance } from "node:perf_hooks";

let last = 0;

/** Milliseconds since the epoch, with a fraction; strictly increasing here. */
export function arrivalNow(): number {
  let t = performance.timeOrigin + performance.now();
  if (t <= last) t = last + 0.001;
  last = t;
  return t;
}
