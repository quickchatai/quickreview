// The process-wide lens cap: a FIFO counting semaphore with per-call weights.
// Pure. Lifted from the retired extensions/subagents.ts.

/** The weight rule for a lens permit: a whole number from 1 to the ceiling. The
 * daemon's PermitBroker (src/ipc/permits.ts) applies the same rule. */
function normalizePermitWeight(weight: number, ceiling: number): number {
  return Math.max(1, Math.min(Math.trunc(weight) || 1, ceiling));
}

/** A weighted counting semaphore (FIFO). */
export class WeightedSemaphore {
  private available: number;
  private readonly waiters: Array<{ weight: number; resolve: () => void }> = [];

  constructor(readonly permits: number) {
    this.available = permits;
  }

  /** Number of permits currently held (for tests/diagnostics). */
  get held(): number {
    return this.permits - this.available;
  }

  private normalizeWeight(weight: number): number {
    return normalizePermitWeight(weight, this.permits);
  }

  async acquire(weight: number): Promise<void> {
    const w = this.normalizeWeight(weight);
    if (this.available >= w && this.waiters.length === 0) {
      this.available -= w;
      return;
    }
    await new Promise<void>((resolve) => {
      this.waiters.push({ weight: w, resolve });
    });
  }

  release(weight: number): void {
    this.available += this.normalizeWeight(weight);
    if (this.available > this.permits) this.available = this.permits;
    while (
      this.waiters.length > 0 &&
      this.waiters[0] !== undefined &&
      this.available >= this.waiters[0].weight
    ) {
      const next = this.waiters.shift();
      if (!next) break;
      this.available -= next.weight;
      next.resolve();
    }
  }
}
