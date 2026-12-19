// Declared ceilings tighten from the outside in. Defaults only fill unset
// keys, so a file can still choose a different default call or repeat count.
export interface CapLayer {
  source: string;
  values: Readonly<Record<string, number | undefined | null>>;
}

export interface CapRaise {
  key: string;
  requested: number | null;
  source: string;
  ceiling: number;
  ceilingSource: string;
}

export function resolveCaps(layers: readonly CapLayer[], defaults: CapLayer["values"] = {}) {
  const ceilings = new Map<string, { value: number; source: string }>();
  const raised: CapRaise[] = [];
  for (const { source, values } of layers) {
    for (const [key, requested] of Object.entries(values)) {
      if (requested === undefined) continue;
      const previous = ceilings.get(key);
      // NaN, Infinity, a negative or a string compares false both ways: as a
      // ceiling it would hide every tighter one after it, so it is never one,
      // and after a ceiling it is a refused raise like null.
      const usable = requested === null || (typeof requested === "number" && Number.isFinite(requested) && requested >= 0);
      if (!usable) {
        if (previous) raised.push({ key, requested: null, source, ceiling: previous.value, ceilingSource: previous.source });
        continue;
      }
      if (previous && (requested === null || requested > previous.value)) {
        raised.push({ key, requested, source, ceiling: previous.value, ceilingSource: previous.source });
      } else if (requested !== null && (!previous || requested < previous.value)) {
        ceilings.set(key, { value: requested, source });
      }
    }
  }
  const values = Object.fromEntries([
    ...Object.entries(defaults).filter((entry): entry is [string, number] => typeof entry[1] === "number"),
    ...Array.from(ceilings, ([key, cap]): [string, number] => [key, cap.value]),
  ]);
  return { values, raised, ceilings };
}

export function capRefusal(key: string, ceiling: string | number | undefined): Error {
  return Object.assign(new Error(`${key} may only tighten its ceiling (${ceiling ?? "no configured ceiling"}); omit it to inherit the configured cap`), {
    status: 400,
    code: "cap_override",
    cap: key,
    ...(ceiling === undefined ? {} : { ceiling }),
  });
}
