// Is the login refresher renewing the login right now. Its own module, importing
// only the status type and the lock's probe, so the daemon's worker assembly
// and the `qcr model` verb (a route that must not reach the state store) ask
// the same question.

import { existsSync } from "node:fs";
import { join } from "node:path";
import { loginLockHeld } from "./lock.js";
import type { LoginRefreshFileStatus } from "./types.js";

/** The file the login refresher publishes its state in, beside the login
 * (src/loginrefresh/refresher.ts `STATUS_FILE`). Named here because the
 * daemon does not import the refresher's own module. */
export const LOGIN_STATUS_FILE = "loginrefresh.status.json";

/** How old the refresher's last look at the login may be for its status to
 * count: twice its check interval (refresher.ts `CHECK_EVERY_MS`), so one late
 * check is not a dead refresher and a dead one is noticed within two. */
export const LOGIN_OWNER_FRESH_MS = 20 * 60_000;

/** The refresher's single-instance lock beside the login (refresher.ts
 * `LOCK_FILE`), named here for the same reason as the status file. */
export const LOGIN_LOCK_FILE = "loginrefresh.lock";

/** Is a process with this pid there. One this process may not signal is. */
function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * `loginOwnerOf`'s `alive` for a process that may not share the refresher's
 * PID namespace: a `qcr model` on the host, beside a daemon's container whose
 * refresher wrote its own pid, which names nothing (or another process) here.
 * The refresher is there while its lock beside the login is held: a flock is
 * on the file, which the container and the host share. Where the lock cannot
 * tell (no lock file beside the login, or no flock here), the pid is asked of
 * this system.
 */
export function refresherAliveIn(
  loginDir: string,
  o: { flockBin?: string } = {},
): (pid: number) => boolean {
  const lock = join(loginDir, LOGIN_LOCK_FILE);
  return (pid) => (existsSync(lock) ? loginLockHeld(lock, o) : null) ?? pidAlive(pid);
}

/**
 * Is the bot's refresher renewing the login right now: the `login_owner` a
 * worker's spec carries. True only when `[login_refresh]` is enabled and the
 * refresher's own status file (`statusText`, null when it cannot be read)
 * names a process that is there, says it looked at the login within
 * `LOGIN_OWNER_FRESH_MS`, is not paused for a login, and has no failure
 * standing. Anything else is false, and the worker then takes only a login
 * that lasts its whole command: a refresher that is off, gone, paused or
 * failing renews nothing, and a file that cannot be read says nothing about
 * one that works.
 */
export function loginOwnerOf(o: {
  enabled: boolean;
  statusText: string | null;
  now: number;
  /** Is the process the file names there. Omitted: asked of the system. */
  alive?: (pid: number) => boolean;
}): boolean {
  if (!o.enabled || o.statusText === null) return false;
  let status: Partial<LoginRefreshFileStatus> | null;
  try {
    status = JSON.parse(o.statusText) as Partial<LoginRefreshFileStatus> | null;
  } catch {
    return false;
  }
  if (typeof status !== "object" || status === null || Array.isArray(status)) return false;
  // Each fact has to be there and say so: a file without `paused` or
  // `last_error` is not one that reports neither.
  if (status.paused !== false || status.last_error !== null) return false;
  if (typeof status.checked_at !== "string") return false;
  const checked = Date.parse(status.checked_at);
  if (!Number.isFinite(checked) || Math.abs(o.now - checked) > LOGIN_OWNER_FRESH_MS) return false;
  // A file a refresher left behind (a daemon restart, a crash) is fresh for a
  // while after the process that wrote it is gone.
  const pid = status.pid;
  return typeof pid === "number" && Number.isSafeInteger(pid) && pid > 0
    ? (o.alive ?? pidAlive)(pid)
    : false;
}

/**
 * The providers the refresher's status file (`statusText`) says it leaves
 * alone: its `skipped`, the due OAuth logins pi has no flow to refresh. Its
 * `loginOwnerOf` word covers every other login, never these: a short login of
 * one has to last a whole command like any other. Empty when the file names
 * none, or says nothing readable.
 */
export function unrenewedOf(statusText: string | null): string[] {
  if (statusText === null) return [];
  let status: unknown;
  try {
    status = JSON.parse(statusText);
  } catch {
    return [];
  }
  if (typeof status !== "object" || status === null) return [];
  const skipped = (status as Partial<LoginRefreshFileStatus>).skipped;
  if (!Array.isArray(skipped)) return [];
  return skipped.flatMap((s: unknown) => {
    const provider = (s as { provider?: unknown } | null)?.provider;
    return typeof provider === "string" && provider !== "" ? [provider] : [];
  });
}
