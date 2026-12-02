// The login handover, in Node: what docker/entrypoint.sh's login mode does
// around pi's /login (login_handover_begin / login_handover_end), for a login
// made outside the container, by the home's re-login (src/home/loginowner.ts).
//
// On a single box the daemon's refresher owns the host pi home's auth.json
// while auto-review runs (one login per box). A login that rewrites
// that file beside it would race its refresh: whichever wrote last wins, and a
// refresh landing after the login would put the old grant back. So a login
// first asks the refresher to pause: it writes a mark of its own,
// `auth.json.pause.<id>`, and the shared `auth.json.pause` (all a refresher of
// an earlier build reads), and waits for `"paused": true` in the refresher's
// status file. A paused refresher neither refreshes nor writes, and KEEPS its
// lock, so no second refresher can start during the login. Releasing removes
// the mark, and the shared file with the last fresh mark, so one login's
// release never lifts another's pause; once all are gone the refresher
// re-reads the new login at once and resumes. A mark left behind (the home
// killed mid-login) is lifted by the refresher after 15 minutes; while the
// hold lasts, its files' times are renewed so a slow device login is never
// cut off.
//
// After the release, what the refresher's status file says is the pause's
// until it has looked again: `resumed()` waits for its first look at the
// login since, so a caller that reads that file next (`qcr login`'s route
// line, src/npmverbs.ts) reads a refresher that runs, not one this login
// paused.
//
// Where no refresher holds the lock (auto-review off) nothing is paused: the
// home's own pi owns the login then, and its /login runs under pi's own lock.
// Nothing here reads or writes auth.json.
import { randomBytes } from "node:crypto";
import { readFileSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loginLockHeld } from "./lock.js";
import {
  LOCK_FILE,
  PAUSE_FILE,
  PAUSE_MARK_PREFIX,
  PAUSE_STALE_MS,
  STATUS_FILE,
  pauseFiles,
} from "./refresher.js";

/** How long a login waits for the refresher to pause (the entrypoint's 60 s). */
export const PAUSE_WAIT_MS = 60_000;
/** How often the status file is read while waiting (the refresher looks at the
 * pause file every 2 s). */
export const PAUSE_POLL_MS = 500;
/** How often a held pause file's time is renewed: well inside the
 * refresher's 15 minutes. */
export const PAUSE_RENEW_MS = 5 * 60_000;
/** How long a released hold waits for the refresher to look at the login
 * again: its next look at the pause files (every 2 s), then the look at the
 * login, which may refresh an entry (up to 15 s). */
export const RESUME_WAIT_MS = 30_000;

export type RefresherHold =
  | {
      ok: true;
      /** A refresher was running and is paused now; false: none runs. */
      held: boolean;
      release(): void;
      /** After `release`: the refresher has resumed and looked at the login
       * since, so its status file speaks for it again. True at once when none
       * was paused; false before the release, and when it has not within
       * RESUME_WAIT_MS (another login still holds it, or it is gone). */
      resumed(): Promise<boolean>;
    }
  | { ok: false; why: string };

export interface HoldOptions {
  flockBin?: string;
  /** When the lock cannot be probed (no flock here): does a refresher run?
   * null: unknown. */
  refresherRuns?: () => Promise<boolean | null>;
  waitMs?: number;
  pollMs?: number;
  renewMs?: number;
  resumeWaitMs?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

const realSleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** Does a refresher hold the login in `agentDir` now? null: unknown. */
export async function refresherRuns(
  agentDir: string,
  o: Pick<HoldOptions, "flockBin" | "refresherRuns"> = {},
): Promise<boolean | null> {
  const held = loginLockHeld(join(agentDir, LOCK_FILE), o.flockBin ? { flockBin: o.flockBin } : {});
  if (held !== null) return held;
  return o.refresherRuns ? o.refresherRuns() : null;
}

/** The refresher's status file, or null when there is none to read. */
function statusOf(statusPath: string): { paused?: unknown; checked_at?: unknown } | null {
  try {
    const v = JSON.parse(readFileSync(statusPath, "utf8")) as unknown;
    return typeof v === "object" && v !== null
      ? (v as { paused?: unknown; checked_at?: unknown })
      : null;
  } catch {
    return null;
  }
}

/** The refresher's status file says it is paused. */
function pausedNow(statusPath: string): boolean {
  return statusOf(statusPath)?.paused === true;
}

/** The refresher's status file says it runs, and has looked at the login at
 * or after `since` (ms): its look stamps `checked_at` when it begins and is
 * published when it ends. */
function lookedSince(statusPath: string, since: number): boolean {
  const v = statusOf(statusPath);
  if (v?.paused !== false || typeof v.checked_at !== "string") return false;
  const at = Date.parse(v.checked_at);
  return Number.isFinite(at) && at >= since;
}

function removeQuietly(path: string): void {
  try {
    unlinkSync(path);
  } catch {
    /* lifted already */
  }
}

/**
 * Pause the refresher of the login in `agentDir` for a login, when one runs.
 * Answers once it is paused (or none runs), with the release; refuses when it
 * does not pause in time (the pause file is then removed again) or when
 * whether one runs cannot be told. The pause file is renewed by a timer in
 * this process, so the caller keeps its event loop turning while it holds:
 * a login run under spawnSync is cut off when the file goes stale.
 */
export async function holdRefresher(agentDir: string, o: HoldOptions = {}): Promise<RefresherHold> {
  const runs = await refresherRuns(agentDir, o);
  if (runs === null)
    return {
      ok: false,
      why: "whether auto-review's login refresher runs can't be told on this machine",
    };
  if (!runs)
    return { ok: true, held: false, release: () => {}, resumed: () => Promise.resolve(true) };
  const pause = join(agentDir, PAUSE_FILE);
  const mark = join(
    agentDir,
    `${PAUSE_MARK_PREFIX}${process.pid}-${randomBytes(4).toString("hex")}`,
  );
  const status = join(agentDir, STATUS_FILE);
  /** Remove this hold's mark, and the shared pause file when no other
   * login's fresh mark is left. */
  const lift = (): void => {
    removeQuietly(mark);
    const others = pauseFiles(agentDir).some(
      (f) => f.mark && Date.now() - f.mtimeMs < PAUSE_STALE_MS,
    );
    if (!others) removeQuietly(pause);
  };
  const cantWrite = (path: string, err: unknown): RefresherHold => ({
    ok: false,
    why: `can't write ${path}: ${err instanceof Error ? err.message : String(err)}`,
  });
  try {
    writeFileSync(mark, "", { mode: 0o660, flag: "wx" });
  } catch (err) {
    return cantWrite(mark, err);
  }
  try {
    writeFileSync(pause, "", { mode: 0o660 });
  } catch (err) {
    // Only this hold's own mark goes: the other logins' files stay as they were.
    removeQuietly(mark);
    return cantWrite(pause, err);
  }
  const sleep = o.sleep ?? realSleep;
  const now = o.now ?? Date.now;
  const waitMs = o.waitMs ?? PAUSE_WAIT_MS;
  const until = now() + waitMs;
  while (!pausedNow(status)) {
    if (now() >= until) {
      lift();
      return {
        ok: false,
        why: `auto-review's login refresher did not pause within ${Math.round(waitMs / 1000)} s (${status})`,
      };
    }
    await sleep(o.pollMs ?? PAUSE_POLL_MS);
  }
  const renew = setInterval(() => {
    const t = new Date();
    for (const p of [mark, pause])
      try {
        utimesSync(p, t, t);
      } catch {
        /* lifted meanwhile */
      }
  }, o.renewMs ?? PAUSE_RENEW_MS);
  renew.unref?.();
  /** When this hold was released, on the clock the refresher stamps its
   * looks with; null while it holds. */
  let releasedAt: number | null = null;
  return {
    ok: true,
    held: true,
    release: () => {
      if (releasedAt !== null) return;
      releasedAt = Date.now();
      clearInterval(renew);
      lift();
    },
    resumed: async () => {
      if (releasedAt === null) return false;
      const since = releasedAt;
      const by = now() + (o.resumeWaitMs ?? RESUME_WAIT_MS);
      while (!lookedSince(status, since)) {
        if (now() >= by) return false;
        await sleep(o.pollMs ?? PAUSE_POLL_MS);
      }
      return true;
    },
  };
}
