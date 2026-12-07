// The effort's filing lock (src/tui/autofile.ts takeFilingLock) when two
// filers break ONE dead filer's lock. Both read its age, both judge it stale;
// the first breaks it and takes its own. The second must then stand down: a
// break that removed whatever lies at the lock path would remove the first
// filer's fresh lock, and both would file at once — the duplicate filing the
// lock exists to stop.
//
// The interleaving is forced, not raced: `statSync` is wrapped so that the
// moment the second filer has read the dead lock's age, the first filer runs
// its whole acquisition. Only the order of real filesystem calls is changed.
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  FILING_LOCK_STALE_MS,
  takeFilingLock,
  withFilingLock,
  type TrackerPaths,
} from "../src/tui/autofile.js";

/** Run once, right after the next `statSync` of a path under `.locks/`. */
const afterLockStat = vi.hoisted(() => ({ run: undefined as undefined | (() => void) }));

vi.mock("node:fs", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs")>();
  const wrapped = ((...args: Parameters<typeof real.statSync>) => {
    const out = real.statSync(...args);
    const run = afterLockStat.run;
    if (run !== undefined && String(args[0]).includes(`${sep}.locks${sep}`)) {
      afterLockStat.run = undefined;
      run();
    }
    return out;
  }) as typeof real.statSync;
  return { ...real, statSync: wrapped, default: { ...real, statSync: wrapped } };
});

let root: string;
let paths: TrackerPaths;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "filing-lock-"));
  paths = { root, effort: "review-sandbox", parent: "FT-0026" };
  afterLockStat.run = undefined;
});

afterEach(() => {
  afterLockStat.run = undefined;
  rmSync(root, { recursive: true, force: true });
});

const locks = (): string => join(root, ".locks");

/** Everything under `.locks/` as old as a dead filer's lock. */
function ageLocks(): void {
  const old = (Date.now() - FILING_LOCK_STALE_MS - 60_000) / 1000;
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir)) {
      const p = join(dir, name);
      if (statSync(p).isDirectory()) walk(p);
      utimesSync(p, old, old);
    }
  };
  walk(locks());
}

describe("two filers breaking one dead filer's lock", () => {
  // MUTATION: break a stale lock with `rmSync(lock, { force: true })` and take
  // it again with an exclusive create (the earlier takeFilingLock) — the
  // second filer removes the first one's fresh lock and both sections run.
  for (const [what, plant] of [
    [
      "a filer of this build that died holding it",
      (): void => {
        // taken and never released
        expect(takeFilingLock(paths)).toBeDefined();
      },
    ],
    [
      "an older build's lock file",
      (): void => {
        mkdirSync(locks(), { recursive: true });
        // the shape an earlier build created: one file, exclusive-create
        writeFileSync(join(locks(), "review-sandbox.filing"), "qcr-tui crashed\n");
      },
    ],
  ] as const) {
    it(`${what}: the second breaker stands down, and the first one's lock stands`, () => {
      plant();
      ageLocks();
      let first: (() => void) | undefined;
      afterLockStat.run = () => {
        first = takeFilingLock(paths);
      };
      const second = withFilingLock(paths, () => "second filed");
      expect(first, "the first breaker took the lock").toBeDefined();
      expect(second, "the second breaker ran its section beside the first").toBeUndefined();
      // the first filer's lock is still there: a third filer stands down too
      expect(withFilingLock(paths, () => "third filed")).toBeUndefined();
      first!();
      // released by its owner, and nothing of either attempt is left behind
      expect(readdirSync(locks())).toEqual([]);
      expect(withFilingLock(paths, () => "after")).toBe("after");
      expect(readdirSync(locks())).toEqual([]);
    });
  }

  // A filer whose own section outlived the stale age had its lock broken and
  // taken by another; its late release must not drop the newer holder's.
  // MUTATION: release with `rmSync(lock, { force: true })` — this fails.
  it("a release frees only the releaser's own lock, never a newer holder's", () => {
    const slow = takeFilingLock(paths);
    expect(slow).toBeDefined();
    ageLocks();
    const newer = takeFilingLock(paths);
    expect(newer, "a lock past the stale age is broken and taken").toBeDefined();
    slow!();
    expect(withFilingLock(paths, () => "beside the newer holder")).toBeUndefined();
    newer!();
    expect(readdirSync(locks())).toEqual([]);
  });
});
