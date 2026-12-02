// The detached registry's check-then-act windows (src/reviewdetach.ts): a
// target's claim is freed only while it is the freeing run's, a start replaces
// only the stale claim it judged, and a stop signals only the run's own live
// driver. Each test opens the window on purpose: a hook on node:fs runs the
// competing call at the exact moment the first one is about to act on what
// it read.
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { runDetachedChild, runDetachedVerb, type DetachDeps } from "../src/reviewdetach.js";

/** Runs once, the first time the code under test is about to remove
 * something under the registry's `locks/` (or write a run's `stopped.json`),
 * before it does. */
const faults = vi.hoisted(() => ({
  beforeLockRemoval: null as (() => void) | null,
  beforeStopMark: null as (() => void) | null,
}));
vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs")>();
  // a claim, not a start's private copy of one it is preparing
  const underLocks = (p: unknown): boolean =>
    typeof p === "string" && p.includes(`${sep}locks${sep}`) && !p.includes(`${sep}.claim-`);
  const once = (k: "beforeLockRemoval" | "beforeStopMark"): void => {
    const f = faults[k];
    faults[k] = null;
    f?.();
  };
  return {
    ...fs,
    rmSync(p: string, o?: Parameters<typeof fs.rmSync>[1]) {
      if (underLocks(p)) once("beforeLockRemoval");
      return fs.rmSync(p, o);
    },
    unlinkSync(p: string) {
      if (underLocks(p)) once("beforeLockRemoval");
      return fs.unlinkSync(p);
    },
    rmdirSync(p: string, o?: Parameters<typeof fs.rmdirSync>[1]) {
      if (underLocks(p)) once("beforeLockRemoval");
      return fs.rmdirSync(p, o);
    },
    writeFileSync(p: string, d: string, o?: Parameters<typeof fs.writeFileSync>[2]) {
      if (typeof p === "string" && p.endsWith(`${sep}stopped.json`)) once("beforeStopMark");
      return fs.writeFileSync(p, d, o);
    },
  };
});

const tmp = mkdtempSync(join(tmpdir(), "review-detached-races-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));
afterEach(() => {
  faults.beforeLockRemoval = null;
  faults.beforeStopMark = null;
});

let n = 0;
/** The registry with injected time, pids and launcher. `procs` is pid → when
 * that process started, as the system would say. */
function harness() {
  const home = join(tmp, `home${n++}`);
  const lines: string[] = [];
  const launched: string[] = [];
  const signalled: number[] = [];
  const procs = new Map<number, string>();
  const clock = { t: 1_000_000 };
  let pid = 4000;
  let ids = 0;
  const deps: DetachDeps = {
    home,
    out: (l) => lines.push(l),
    now: () => clock.t,
    sleep: async (ms) => {
      clock.t += ms;
    },
    newId: () => {
      clock.t += 1000;
      return `run${++ids}`;
    },
    alive: (p, start) => procs.has(p) && (start === undefined || procs.get(p) === start),
    kill: (p) => {
      signalled.push(p);
      procs.delete(p);
    },
    identify: () => ({ ok: true, key: "branch:o/r@feature", label: "feature" }),
    launch: (l) => {
      launched.push(l.runId);
      pid += 1;
      procs.set(pid, `started-${pid}`);
      return { ok: true, pid, start: `started-${pid}` };
    },
  };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const last = (): Record<string, any> => JSON.parse(lines[lines.length - 1]!);
  return { home, deps, lines, launched, signalled, procs, clock, last };
}

describe("freeing a target's claim", () => {
  // A run's end frees its claim. Once its exit is written the run reads as
  // over, so a new start may claim the target before the free has acted.
  // MUTATION: free the claim by reading its holder, then removing the path
  // (releaseLock as a read and an unconditional remove) — the newer run's
  // claim is removed and a third start launches a second review beside it.
  it("never frees a claim a newer run made after the run ended", async () => {
    const h = harness();
    expect(await runDetachedVerb("start", [], true, h.deps)).toBe(0);
    faults.beforeLockRemoval = () => {
      // run1 has written its exit: a start reads it as over and claims
      void runDetachedVerb("start", [], true, h.deps);
    };
    await runDetachedChild({
      dir: join(h.home, "runs", "run1"),
      key: "branch:o/r@feature",
      run: async () => 0,
      proc: { on: () => process, off: () => process, exit: () => undefined as never },
    });
    expect(h.launched).toEqual(["run1", "run2"]);
    // run2's claim stands: a third start is refused, naming it
    expect(await runDetachedVerb("start", [], true, h.deps)).toBe(1);
    expect(h.last().errors[0]).toMatch(/already running \(run run2\)/);
    expect(h.launched).toEqual(["run1", "run2"]);
  });
});

describe("replacing a stale claim", () => {
  // Two starts both find the claim of a run that is over. The first to act
  // replaces it with its own; the second, which judged the old claim stale,
  // must not remove the claim the first has made since.
  // MUTATION: remove the stale claim without a condition in `start`
  // (rmSync of the lock after the judgement) — both starts launch.
  it("replaces only the claim it judged stale: of two racing starts, one launches", async () => {
    const h = harness();
    expect(await runDetachedVerb("start", [], true, h.deps)).toBe(0);
    h.procs.clear(); // run1's driver died
    faults.beforeLockRemoval = () => {
      // the other start acts first, from end to end
      void runDetachedVerb("start", [], true, h.deps);
    };
    const second = await runDetachedVerb("start", [], true, h.deps);
    expect(h.launched).toHaveLength(2);
    expect(second).toBe(1);
    expect(h.last().errors[0]).toMatch(/already running \(run run3\)|in progress/);
  });
});

describe("stopping a run", () => {
  // `stop` reads the run as running, then marks it stopped and signals its
  // driver. A driver that ends in between, its pid then handed to another
  // process, is not the run's any more, and that process is never signalled.
  // MUTATION: signal the recorded pid without checking, right before the
  // signal, that it is still the run's live driver — this fails.
  it("never signals a process that took the pid of a driver that ended meanwhile", async () => {
    const h = harness();
    expect(await runDetachedVerb("start", [], true, h.deps)).toBe(0);
    faults.beforeStopMark = () => {
      // the driver ends, and the system hands its pid to a later process
      writeFileSync(join(h.home, "runs", "run1", "exit.json"), JSON.stringify({ code: 1 }));
      h.procs.set(4001, "started-later");
    };
    await runDetachedVerb("stop", [], true, h.deps);
    expect(h.signalled).toEqual([]);
  });

  // MUTATION: write stopped.json without the exclusive flag — the second
  // stop also signals the driver and reports a stop it did not make.
  it("is made once: a stop that finds the run already marked stopped signals nothing", async () => {
    const h = harness();
    expect(await runDetachedVerb("start", [], true, h.deps)).toBe(0);
    faults.beforeStopMark = () => {
      // another stop, between this one's check and its mark
      void runDetachedVerb("stop", [], true, h.deps);
    };
    expect(await runDetachedVerb("stop", [], true, h.deps)).toBe(1);
    expect(h.last().errors[0]).toMatch(/not running \(stopped\)/);
    expect(h.signalled).toEqual([4001]);
  });
});
