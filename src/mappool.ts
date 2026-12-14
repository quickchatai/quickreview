// A bounded-concurrency map. A leaf: the backfill importer and the review
// history reader both fan GitHub reads out through it.

/** Run `workers` calls of `fn` at a time over `items`, preserving input order. */
export async function mapPool<T, R>(
  items: readonly T[],
  workers: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    for (;;) {
      const i = next++;
      if (i >= items.length) return;
      out[i] = await fn(items[i]!);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(workers, items.length)) }, worker));
  return out;
}
