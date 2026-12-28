// The live-session registry (packages/pi-plugin/src/engine/livesessions.ts): what a stop signal
// aborts and disposes on the SDK runtime, in that order, what it does last, and never past its grace.
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  LAST_STEPS_MS,
  liveSessionCount,
  markSdkRoute,
  onLastStep,
  onSdkRoute,
  resetLiveSessions,
  stopLiveSessions,
  trackSession,
} from "@quickchatai/pi-quickreview/src/engine/livesessions.js";
import { WATCHDOG_STOP_GRACE_MS } from "../src/reviewdetach.js";

afterEach(() => resetLiveSessions());

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

function session(log: string[], name: string, abort: () => Promise<void> = async () => {}) {
  return {
    abort: async () => {
      log.push(`abort ${name}`);
      await abort();
    },
    dispose: async () => {
      log.push(`dispose ${name}`);
    },
  };
}

describe("livesessions", () => {
  it("tracks a session until its release", () => {
    const release = trackSession(session([], "a"));
    expect(liveSessionCount()).toBe(1);
    release();
    expect(liveSessionCount()).toBe(0);
  });

  it("aborts every session, then disposes every one", async () => {
    const log: string[] = [];
    trackSession(session(log, "a", () => sleep(10)));
    trackSession(session(log, "b"));
    await stopLiveSessions();
    expect(log).toEqual(["abort a", "abort b", "dispose a", "dispose b"]);
  });

  it("does not wait on a wedged abort past its grace, and still disposes", async () => {
    const log: string[] = [];
    trackSession(session(log, "a", () => new Promise<void>(() => {})));
    const t0 = Date.now();
    await stopLiveSessions(50);
    expect(Date.now() - t0).toBeLessThan(2_000);
    expect(log).toEqual(["abort a", "dispose a"]);
  });

  it("never rejects, whatever a session throws", async () => {
    trackSession({
      abort: () => Promise.reject(new Error("a")),
      dispose: () => Promise.reject(new Error("d")),
    });
    await expect(stopLiveSessions()).resolves.toBeUndefined();
  });

  it("is a no-op with nothing running", async () => {
    await expect(stopLiveSessions()).resolves.toBeUndefined();
  });

  it("remembers that the route is on the SDK", () => {
    expect(onSdkRoute()).toBe(false);
    markSdkRoute();
    expect(onSdkRoute()).toBe(true);
  });
});

// A host whose sessions leave something behind clears it as the last thing a stop
// does: only then is it known that nothing writes there any more.
describe("the last step of a stop", () => {
  afterEach(() => vi.useRealTimers());

  // MUTATION: run the steps before the disposals in stopLiveSessions.
  it("runs once every session is disposed, one that took its time included", async () => {
    const log: string[] = [];
    trackSession({
      abort: async () => void log.push("abort a"),
      dispose: async () => {
        await sleep(20);
        log.push("dispose a");
      },
    });
    onLastStep(async () => void log.push("clear"));
    await stopLiveSessions();
    expect(log).toEqual(["abort a", "dispose a", "clear"]);
  });

  it("runs with no session left, all steps together, and a stop waits for them", async () => {
    const log: string[] = [];
    const step = (name: string) => async (): Promise<void> => {
      log.push(`start ${name}`);
      await sleep(10);
      log.push(`end ${name}`);
    };
    onLastStep(step("a"));
    onLastStep(step("b"));
    await stopLiveSessions();
    expect(log).toEqual(["start a", "start b", "end a", "end b"]);
  });

  it("does not run once released, and a release drops its own registration alone", async () => {
    let ran = 0;
    const step = async (): Promise<void> => void ran++;
    const release = onLastStep(step);
    onLastStep(step);
    release();
    release();
    await stopLiveSessions();
    expect(ran).toBe(1);
  });

  it("does not run when its owner released it while the sessions were disposed", async () => {
    let ran = 0;
    const release = onLastStep(async () => void ran++);
    trackSession({ abort: async () => {}, dispose: async () => release() });
    await stopLiveSessions();
    expect(ran).toBe(0);
  });

  it("costs the stop nothing when it fails, however it does", async () => {
    let ran = 0;
    onLastStep(() => Promise.reject(new Error("later")));
    onLastStep(() => {
      throw new Error("at once");
    });
    onLastStep(async () => void ran++);
    await expect(stopLiveSessions()).resolves.toBeUndefined();
    expect(ran).toBe(1);
  });

  // MUTATION: await the steps without `within` — the stop never ends.
  it("is given 4 seconds at most, so a whole stop ends before the watchdog's 15", async () => {
    vi.useFakeTimers();
    const never = (): Promise<void> => new Promise<void>(() => {});
    trackSession({ abort: never, dispose: never });
    onLastStep(never);
    let over = false;
    const stop = stopLiveSessions().then(() => void (over = true));
    await vi.advanceTimersByTimeAsync(10_000 + LAST_STEPS_MS - 1);
    expect(over).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(over).toBe(true);
    await stop;
    expect(10_000 + LAST_STEPS_MS).toBeLessThan(WATCHDOG_STOP_GRACE_MS);
  });
});
