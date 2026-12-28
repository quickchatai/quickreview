// A run's dollar limit on an engine that tells a session's cost only when the
// session's turn ends. Such a limit cannot be watched, so it is handed out: each
// start gets its part before it starts, what it did not use comes back, and what
// is not told counts as used. The parts never add up to more than the limit. A
// running session can still pass its own part, by its last reply.

export interface Purse {
  /** What a start is handed: its part (at most `atMost`), or what is free when
   * that is less. null: too little is left to start on. */
  take(who: "lead" | "lens", atMost?: number): number | null;
  /** That process ended. `spentUsd` null: not told, so all it was handed counts as spent. */
  settle(who: "lead" | "lens", handedUsd: number, spentUsd: number | null): void;
  /** A lens's part, waited for while other lenses hold what is missing. Each part that
   * comes back goes to one who waits, the longest first. null: no lens holds any, so
   * nothing comes back before the lead's turn ends; or `until` was aborted. */
  takeWhenFree(until?: AbortSignal, atMost?: number): Promise<number | null>;
}

/** Money is counted in hundredths of a cent: whole numbers, so that parts add up
 * exactly, and a figure a command line can take as it is. */
const UNITS = 10_000;
const units = (usd: number): number => Math.floor(usd * UNITS + 1e-6);

/** Nothing starts on less than a cent. */
const LEAST = units(0.01);

/**
 * The limit in `lensSlots` + 2 equal parts: one for each lens that may run beside
 * the lead session, and the rest, two of them, for the lead. With no lens the lead
 * gets it all. When less than a tenth of a part is left, nothing starts any more.
 */
export function openPurse(o: { capUsd: number; lensSlots: number }): Purse {
  const cap = units(o.capUsd);
  const part = Math.floor(cap / (o.lensSlots + 2));
  const least = Math.max(LEAST, Math.ceil(part / 10));
  let handed = 0;
  let spent = 0;
  /** Lenses that hold a part, and who waits for one of them. */
  let lenses = 0;
  const waiting = new Set<() => void>();
  const givenBack = (until: AbortSignal | undefined): Promise<void> =>
    new Promise((resolve) => {
      const wake = (): void => {
        waiting.delete(wake);
        until?.removeEventListener("abort", wake);
        resolve();
      };
      waiting.add(wake);
      until?.addEventListener("abort", wake);
    });
  const purse: Purse = {
    take(who, atMost = Number.POSITIVE_INFINITY) {
      const free = cap - spent - handed;
      const want = Math.max(LEAST, who === "lens" ? part : cap - o.lensSlots * part);
      const given = Math.min(want, free, atMost === Infinity ? Infinity : units(atMost));
      if (free < least || given < LEAST) return null;
      handed += given;
      if (who === "lens") lenses++;
      return given / UNITS;
    },
    settle(who, handedUsd, spentUsd) {
      const was = Math.round(handedUsd * UNITS);
      handed -= was;
      // Rounded up: a fraction left out here would be handed out a second time.
      spent += spentUsd === null ? was : Math.ceil(spentUsd * UNITS - 1e-6);
      if (who !== "lens") return;
      lenses--;
      for (const wake of [...waiting]) wake();
    },
    async takeWhenFree(until, atMost) {
      for (;;) {
        if (until?.aborted) return null;
        const given = purse.take("lens", atMost);
        if (given !== null || lenses === 0) return given;
        await givenBack(until);
      }
    },
  };
  return purse;
}
