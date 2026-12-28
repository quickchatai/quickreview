// The SDK sessions this process has running, so a signal handler elsewhere
// (src/reviewdetach.ts runDetachedChild) can stop them. An SDK session lives in
// this very process, so the stop is `abort()`, then `dispose()`, then the
// process exit.
//
// Kept apart from sdkruntime.ts so that the detached driver can import it
// without loading the pi SDK (tests/fences-engine.test.ts S2).

/** What a stop needs of a session: a RuntimeSession fits. */
export interface StoppableSession {
  abort(): Promise<void>;
  dispose(): Promise<void>;
}

const live = new Set<StoppableSession>();
/** Each registration is its own entry, so one release never drops another's. */
const lastSteps = new Set<{ readonly run: () => Promise<void> }>();
let sdkRoute = false;

/** A session is running; the returned release forgets it (call it on dispose). */
export function trackSession(session: StoppableSession): () => void {
  live.add(session);
  return () => {
    live.delete(session);
  };
}

/** A last step of a stop, after every session is disposed: a host whose sessions
 * leave something behind clears it there, before the process exits. Returns its
 * release, which the owner calls once that work is done and not when it begins:
 * a stop that finds the work half done waits for it through this step. */
export function onLastStep(step: () => Promise<void>): () => void {
  const entry = { run: step };
  lastSteps.add(entry);
  return () => {
    lastSteps.delete(entry);
  };
}

/** How many sessions are running now. */
export function liveSessionCount(): number {
  return live.size;
}

/** This process hosts its pi sessions on the SDK: a stop signal ends it through
 * `stopLiveSessions` and an exit, not through the pi children's groups. Set by
 * the route as it picks the runtime, before any session exists, so a signal
 * that arrives while the host is still being built is already an SDK stop. */
export function markSdkRoute(): void {
  sdkRoute = true;
}

export function onSdkRoute(): boolean {
  return sdkRoute;
}

/** Test seam: forget the route mark, any session left and any last step. */
export function resetLiveSessions(): void {
  live.clear();
  lastSteps.clear();
  sdkRoute = false;
}

/** Resolve when `step` has, or after `ms`, whichever comes first: a stop that
 * waited on a wedged session would never reach the exit behind it. */
async function within(step: Promise<unknown>, ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, ms);
  });
  try {
    await Promise.race([step.catch(() => undefined), limit]);
  } finally {
    clearTimeout(timer);
  }
}

/** The most the last steps get, all together. With a default grace for the abort
 * and one for the dispose, a stop is over in 14 s: the watchdog kills a driver
 * that is still there 15 s after it was asked to stop (src/reviewdetach.ts
 * `WATCHDOG_STOP_GRACE_MS`). */
export const LAST_STEPS_MS = 4_000;

/** Stop every running session: all aborted, then all disposed, each step given
 * `graceMs` at most; then what `onLastStep` registered, `LAST_STEPS_MS` at most.
 * Never rejects. */
export async function stopLiveSessions(graceMs = 5_000): Promise<void> {
  const sessions = [...live];
  await within(Promise.allSettled(sessions.map((s) => s.abort())), graceMs);
  await within(Promise.allSettled(sessions.map((s) => s.dispose())), graceMs);
  // Read now: a host that finished in the meantime has released its own.
  const steps = [...lastSteps];
  if (steps.length === 0) return;
  await within(Promise.allSettled(steps.map(async (s) => s.run())), LAST_STEPS_MS);
}
