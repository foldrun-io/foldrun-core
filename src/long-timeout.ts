// A timer for a deadline that may be further off than setTimeout can wait.
// Node clamps any delay above 2^31-1 ms (about 24.8 days) to 1 ms, so a
// backstop of `timeout: 23d` plus room for a day-long ask (FOL-654) fired at
// once and killed the step. This waits in chunks against an absolute due time.

export const MAX_TIMER_MS = 2 ** 31 - 1;

export interface LongTimeout {
  clear(): void;
}

export function setLongTimeout(fn: () => void, ms: number): LongTimeout {
  const due = Date.now() + ms;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const arm = () => {
    const left = due - Date.now();
    timer = setTimeout(() => {
      timer = null;
      if (Date.now() >= due) fn();
      else arm();
    }, Math.min(Math.max(0, left), MAX_TIMER_MS));
  };
  arm();
  return {
    clear() {
      if (timer) clearTimeout(timer);
      timer = null;
    },
  };
}
