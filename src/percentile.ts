// The one nearest-rank percentile the daemon uses (metrics, event-loop lag).
// scripts/cpu-gate.mjs is a standalone .mjs that cannot import TypeScript, so it
// mirrors this rule; tests/cpu-gate.test.ts pins the two against each other.

/** Nearest-rank percentile (p in 0..1) over an unsorted numeric sample. */
export function percentile(values: number[], p: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.max(1, Math.ceil(p * sorted.length));
  return sorted[Math.min(rank, sorted.length) - 1] ?? null;
}
