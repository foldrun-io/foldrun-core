function editDistance(a: string, b: string): number {
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array<number>(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) d[0]![j] = j;
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      d[i]![j] = Math.min(d[i - 1]![j]! + 1, d[i]![j - 1]! + 1, d[i - 1]![j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
  }
  return d[a.length]![b.length]!;
}

/** The known field a key was probably meant to be, or null. */
export function nearestField(key: string, known: readonly string[], spend?: (work: number) => boolean): string | null {
  if (!spend && known.includes(key)) return null;
  const lower = key.toLowerCase().replace(/[-_]/g, "");
  const allowed = key.length <= 4 ? 1 : 2;
  let best: string | null = null;
  let bestD = Infinity;
  for (const k of known) {
    if (spend && !spend(1 + k.length)) return null;
    if (k === key) return null;
    const kl = k.toLowerCase().replace(/[-_]/g, "");
    if (kl === lower) return k; // disallowed_tools for disallowedTools
    if (Math.abs(lower.length - kl.length) > allowed) continue;
    if (spend && !spend((lower.length + 1) * (kl.length + 1))) return null;
    const d = editDistance(lower, kl);
    if (d < bestD) [best, bestD] = [k, d];
  }
  return bestD <= allowed ? best : null;
}
