// One pass at a time, for as long as the pass is alive.
//
// The reconcile poll runs ONE pass at a time: a tick that finds a pass running
// is skipped, an explicit call waits for it. A guard like that must never
// outlive the pass it guards by more than a bound. A pass that never settles —
// a git fetch on a dead connection, a call with no timeout — would otherwise
// hold it for the rest of the daemon's life, and with it the authoritative
// reconcile, the push backstop and the sweep that releases a lost nudge's
// claim, which must happen within a bounded time.
//
// So a pass that has run for `overdueMs` is ABANDONED: reported once, no longer
// waited for, and the next tick (or a waiting call) starts a new pass beside
// it. If the abandoned pass ever wakes it runs on — two passes then overlap,
// as unguarded passes always could — and when it settles it clears nothing: the guard belongs to the newer pass.
// It is told so (`FlightPass.current`): what it observed is older than what
// the newer pass may already have kept, so its caller keeps none of it.
//
// A bound that is not a positive, finite number of milliseconds (a poll
// interval of 0) is no bound: every pass would be overdue the moment it
// started, and each tick would start one more beside it. Such a pass is never
// abandoned; a tick that finds it running is skipped and a waiting call waits
// for it to settle, as before the bound existed.

export interface SingleFlightDeps {
  /** How long a pass may run before it is abandoned (read at every check).
   * Not a positive, finite number: no pass is ever abandoned. */
  overdueMs: () => number;
  /** Milliseconds on a monotonic clock; `performance.now` by default, so a
   * wall-clock step can neither fake an overdue pass nor hide one. */
  now?: () => number;
  /** Called once per abandoned pass, with how long it had run. */
  onOverdue: (ageMs: number) => void;
}

/** What a pass is handed: whether it is still THE pass. */
export interface FlightPass {
  /** False once this pass was abandoned (a newer pass may run beside it):
   * what it observed must then not overwrite what the newer one keeps. */
  current(): boolean;
}

interface Flight {
  /** Settles (never rejects) when the pass does. */
  done: Promise<void>;
  startedMs: number;
}

export class SingleFlight {
  private current: Flight | null = null;
  private readonly now: () => number;

  constructor(private readonly deps: SingleFlightDeps) {
    this.now = deps.now ?? (() => performance.now());
  }

  /** Is a pass running that is still waited for? A pass found overdue here is
   * abandoned (and reported) and does not count. */
  running(): boolean {
    return this.live() !== null;
  }

  /** Run `fn` as THE pass. A running pass is waited for first — but never past
   * the moment it becomes overdue. With none running, `fn` starts before this
   * returns, so a `running()` check followed by `run()` cannot race. */
  async run<T>(fn: (pass: FlightPass) => Promise<T>): Promise<T> {
    for (let cur = this.live(); cur; cur = this.live()) {
      const bound = this.bound();
      await settledOrAfter(cur.done, bound === null ? null : cur.startedMs + bound - this.now());
    }
    let settle!: () => void;
    const flight: Flight = {
      done: new Promise<void>((resolve) => (settle = resolve)),
      startedMs: this.now(),
    };
    this.current = flight;
    try {
      return await fn({ current: () => this.current === flight });
    } finally {
      settle();
      if (this.current === flight) this.current = null;
    }
  }

  /** The bound, or null when it is none (not a positive, finite number). */
  private bound(): number | null {
    const ms = this.deps.overdueMs();
    return Number.isFinite(ms) && ms > 0 ? ms : null;
  }

  private live(): Flight | null {
    const cur = this.current;
    if (!cur) return null;
    const age = this.now() - cur.startedMs;
    const bound = this.bound();
    if (bound === null || age < bound) return cur;
    this.current = null;
    this.deps.onOverdue(age);
    return null;
  }
}

/** The longest delay one timer holds; node fires a longer one after 1 ms. */
const MAX_TIMER_MS = 2 ** 31 - 1;

/** `p` settled, or `ms` passed — whichever comes first; the timer is cleared
 * either way. `ms` null: `p` settled, with no timer. A wait past one timer's
 * reach ends at that reach, and the caller, which checks again, waits on. */
function settledOrAfter(p: Promise<void>, ms: number | null): Promise<void> {
  if (ms === null) return p;
  if (!(ms > 0)) return Promise.resolve();
  let timer: NodeJS.Timeout | undefined;
  const elapsed = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, Math.min(ms, MAX_TIMER_MS));
  });
  return Promise.race([p, elapsed]).finally(() => clearTimeout(timer));
}
