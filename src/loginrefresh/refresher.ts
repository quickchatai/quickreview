// The bot login's single refresher (the VM-only exception to the login-refresh rule).
//
// After the cutover no pi session lives long enough to refresh the bot's login:
// workers borrow refresh-blanked copies (packages/pi-plugin/src/engine/auth.ts). So ONE process
// owns `pihome/agent/auth.json`: this one. It is a separate small Node process
// (main.ts) the daemon spawns and supervises by path, so the daemon imports
// neither pi nor src/engine/.
//
//   Lock      an exclusive flock on `loginrefresh.lock` for its whole life (lock.ts);
//             a second refresher is refused, before and after any refresh. Never
//             `auth.json.lock`: that is pi's own proper-lockfile path (a
//             directory), and a file there breaks every pi CLI. A plain file an
//             earlier build left there is removed at start.
//   pi lock   not taken: the refresher does not hold pi's proper-lockfile lock
//             around its read-refresh-write (proper-lockfile is pi's dependency,
//             not ours). It needs none while it is healthy: it refreshes far
//             ahead of pi's own window, so a pi on this file has nothing to
//             refresh, and a login goes through the entrypoint's pause below. A
//             raw `pi` + `/login` that bypasses the pause can lose its new
//             login to a refresh that lands in the same moment.
//   Refresh   every 10 minutes, any OAuth entry that is inside pi's refresh
//             window plus a margin longer than the longest worker cap is
//             refreshed through `deps.refresh` (pi's own flow for that
//             provider, pirefresh.ts) and written back atomically (atomic.ts):
//             borrowers take no lock and always read a whole file. EVERY entry
//             pi has a flow for, whichever provider the reviews run on: the
//             "pi lock" rule above holds only while no pi on this file ever
//             has to refresh one itself. An entry pi has no flow for is
//             skipped with a note in the status file (`skipped`), not failed
//             every ten minutes; one that never expires is never due.
//   Failure   one `onFailure` per failure episode (the daemon raises one
//             `login_refresh_failed` anomaly); a success ends the episode.
//   Login     the entrypoint's login mode writes `auth.json.pause` and waits for
//             `paused: true` in the status file. The refresher then neither
//             refreshes nor writes, but KEEPS the lock, so no second refresher
//             can start during the login. A login made through handover.ts
//             also writes a mark of its own, `auth.json.pause.<id>`, and the
//             refresher stays paused while the pause file or any mark is
//             there, so one login's release cannot lift another's pause. When
//             they are all gone it re-reads the (new) file and resumes. A
//             pause file or mark left behind is lifted after 15 minutes.
//   Change    a look that finds the stored logins different from the look
//             before it publishes when (`login_changed_at`): the evidence
//             that a login was written over them, which the home's label
//             needs before it ends a pause on a refused login
//             (src/home/autoreview.ts). Its own refreshes are `last_refresh`.
//   Stop      `stop()` (main.ts, on SIGTERM) begins no new refresh, waits
//             for the look in progress, so a refresh the provider answered
//             is written, and only then drops the lock. The wait fits inside
//             the supervisor's SIGKILL grace (STOP_GRACE_MS, 5 s; docker's
//             10 s stop grace bounds the whole daemon), not the 15 s a
//             refresh may take: a refresh still unanswered after STOP_WAIT_MS
//             is cut through its signal, writes nothing and counts as no
//             failure, and the next refresher refreshes the entry again.
//
// Nothing in here reads or prints a token outside the file it owns.
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, statSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { writeFileAtomic } from "./atomic.js";
import { acquireLoginLock, removeLegacyLockFile, type LoginLock } from "./lock.js";
import type { LoginRefreshFileStatus, LoginRefreshSkip } from "./types.js";

export const AUTH_FILE = "auth.json";

/** What a look that finds no auth.json saw. */
const ABSENT = "absent";

/** A one-way digest of the stored logins, whitespace aside: what tells one
 * look's file from the next. Never written anywhere. */
function loginsDigest(parsed: Record<string, unknown>): string {
  return createHash("sha256").update(JSON.stringify(parsed)).digest("hex");
}

/** The single-instance lock. Not `${AUTH_FILE}.lock`: that is pi's (lock.ts). */
export const LOCK_FILE = "loginrefresh.lock";
/** Where earlier builds kept the lock: pi's proper-lockfile path, cleared at start. */
export const LEGACY_LOCK_FILE = "auth.json.lock";
export const PAUSE_FILE = "auth.json.pause";
/** One login's own mark of its pause: `auth.json.pause.<id>` (handover.ts). */
export const PAUSE_MARK_PREFIX = `${PAUSE_FILE}.`;
export const STATUS_FILE = "loginrefresh.status.json";

/** How often the expiry is checked. */
export const CHECK_EVERY_MS = 10 * 60_000;
/** How often the pause file is looked at, so a login is not kept waiting. */
export const PAUSE_POLL_MS = 2_000;
/** A pause file older than this was left behind and is lifted. */
export const PAUSE_STALE_MS = 15 * 60_000;
/** pi refreshes an OAuth token with less than this left (pi-ai auth/resolve.js
 * DEFAULT_OAUTH_MINIMUM_VALIDITY_MS). VERIFY-ON-PIN. This process may not
 * import src/engine/, so the borrower admission's `PI_REFRESH_MARGIN_MS` is the
 * same number declared there; tests/loginrefresh-single-source.test.ts pins
 * the two equal. */
export const PI_REFRESH_WINDOW_MS = 5 * 60_000;
/** A refresh request is abandoned after this (pi's own bound). */
export const REFRESH_TIMEOUT_MS = 15_000;
/** How long `stop()` waits for a refresh in flight to be answered before it
 * cuts it: inside the supervisor's SIGKILL grace (5 s), with room left to
 * write the answer and drop the lock. */
export const STOP_WAIT_MS = 3_000;

/** One OAuth entry of auth.json, as pi stores it. */
export interface OAuthEntry {
  type: "oauth";
  access: string;
  refresh: string;
  expires: number;
  [key: string]: unknown;
}

/** Refresh one provider's OAuth entry. Throws `NoOAuthFlow` for a provider
 * that has no flow to refresh with; any other throw is a failed refresh. */
export type RefreshFn = (
  provider: string,
  credential: OAuthEntry,
  signal: AbortSignal,
) => Promise<RefreshedCredential>;

/** What a refresh returns: the credential's required fields, whole, so an
 * adapter that drops one fails to compile. (`Omit` on `OAuthEntry` would not:
 * its index signature collapses the named fields.) */
export interface RefreshedCredential {
  type?: "oauth";
  access: string;
  refresh: string;
  expires: number;
  [key: string]: unknown;
}

/** Why an entry with no flow is left alone, as the status file says it. */
export const NO_OAUTH_FLOW = "pi has no OAuth flow for it";

/** A `RefreshFn`'s word that the provider has no OAuth flow: the entry is
 * skipped with a note, never counted as a failed refresh. */
export class NoOAuthFlow extends Error {
  readonly provider: string;
  constructor(provider: string) {
    super(`${provider}: ${NO_OAUTH_FLOW}`);
    this.name = "NoOAuthFlow";
    this.provider = provider;
  }
}

/** The pause file and every login's mark in `dir`, with their times. */
export function pauseFiles(dir: string): Array<{ path: string; mark: boolean; mtimeMs: number }> {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  const found: Array<{ path: string; mark: boolean; mtimeMs: number }> = [];
  for (const name of names) {
    if (name !== PAUSE_FILE && !name.startsWith(PAUSE_MARK_PREFIX)) continue;
    const path = join(dir, name);
    try {
      found.push({ path, mark: name !== PAUSE_FILE, mtimeMs: statSync(path).mtimeMs });
    } catch {
      /* lifted meanwhile */
    }
  }
  return found;
}

/** An expiry as the status file says it: the ISO time, or `never` for one that
 * is no date. pi writes the largest safe integer for a login that does not
 * expire, and a Date made from it is invalid (`toISOString` throws). */
export function expiryText(expiresAt: number): string {
  const date = new Date(expiresAt);
  return Number.isNaN(date.getTime()) ? "never" : date.toISOString();
}

export interface RefresherDeps {
  /** pi's agent dir: where auth.json, its lock, pause file and status live. */
  agentDir: string;
  refresh: RefreshFn;
  /** Refresh when the token has less than pi's window plus this left: longer
   * than the longest worker cap, so a worker that borrowed the file can finish. */
  marginMs: number;
  log: (msg: string, extra?: unknown) => void;
  /** Called once per failure episode, with a redacted message. */
  onFailure?: (message: string) => void;
  /** The login group a new file is given (default: auth.json's own). */
  gid?: number | undefined;
  now?: () => number;
  checkEveryMs?: number;
  /** How often the pause file is looked at (default PAUSE_POLL_MS). */
  pollMs?: number;
  pauseStaleMs?: number;
  /** How long `stop()` waits for a refresh in flight (default STOP_WAIT_MS). */
  stopWaitMs?: number;
  flockBin?: string;
}

/** An error text safe to log and publish: token-looking runs removed, bounded. */
export function redactError(err: unknown): string {
  const text = err instanceof Error ? err.message : String(err);
  return text.replace(/[A-Za-z0-9._~+/=-]{32,}/g, "[redacted]").slice(0, 300);
}

function isOAuthEntry(v: unknown): v is OAuthEntry {
  if (typeof v !== "object" || v === null) return false;
  const c = v as Record<string, unknown>;
  return c["type"] === "oauth" && typeof c["expires"] === "number";
}

export class LoginRefresher {
  private readonly auth: string;
  private readonly statusPath: string;
  private readonly now: () => number;
  private readonly checkEveryMs: number;
  private readonly pauseStaleMs: number;
  private readonly startedAt: string;
  private nextCheckAt = 0;
  /** The look in progress, which `stop` waits for. */
  private inflight: Promise<void> | null = null;
  private stopping = false;
  /** Aborted by `stop` once its wait is up: cuts the refresh in flight. */
  private readonly cut = new AbortController();
  private paused = false;
  private expiresAt: number | null = null;
  private provider: string | null = null;
  /** The due entries the last look left alone, and why. */
  private skipped: LoginRefreshSkip[] = [];
  private lastRefresh: string | null = null;
  private lastError: string | null = null;
  private errorSince: string | null = null;
  private checkedAt: string | null = null;
  /** A digest of the stored logins as the last look left them (ABSENT: no
   * file); null before the first look. */
  private seen: string | null = null;
  private loginChangedAt: string | null = null;
  /** A refreshed file that could not be written yet: the rotated refresh token
   * lives only here, so the next check writes it before anything else. */
  private unsaved: string | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;

  private constructor(
    private readonly deps: RefresherDeps,
    private readonly lock: LoginLock,
  ) {
    this.auth = join(deps.agentDir, AUTH_FILE);
    this.statusPath = join(deps.agentDir, STATUS_FILE);
    this.now = deps.now ?? Date.now;
    this.checkEveryMs = deps.checkEveryMs ?? CHECK_EVERY_MS;
    this.pauseStaleMs = deps.pauseStaleMs ?? PAUSE_STALE_MS;
    this.startedAt = new Date(this.now()).toISOString();
  }

  /**
   * Take the lock (throws `LoginLockHeld` when another refresher has it), look
   * at the login once, and, unless `autoRun` is false (tests drive `tick`),
   * keep looking.
   */
  static async start(deps: RefresherDeps, o: { autoRun?: boolean } = {}): Promise<LoginRefresher> {
    const flock = deps.flockBin ? { flockBin: deps.flockBin } : {};
    const lock = await acquireLoginLock(join(deps.agentDir, LOCK_FILE), {
      ...flock,
      gid: deps.gid,
    });
    const legacy = join(deps.agentDir, LEGACY_LOCK_FILE);
    let outcome: ReturnType<typeof removeLegacyLockFile>;
    try {
      outcome = removeLegacyLockFile(legacy, flock);
    } catch (err) {
      // a refresher of an earlier build still runs on the old lock
      await lock.release();
      throw err;
    }
    if (outcome === "removed")
      deps.log(`login refresh: removed the old lock file ${legacy} (it is pi's lock path)`);
    if (outcome === "unremovable")
      deps.log(
        `login refresh: could not remove the old lock file ${legacy}; pi fails until it goes`,
      );
    if (outcome === "undetermined")
      deps.log(
        `login refresh: left the old lock file ${legacy}: flock cannot tell whether an earlier refresher holds it; pi fails until it goes`,
      );
    const r = new LoginRefresher(deps, lock);
    r.publish();
    await r.tick();
    if (o.autoRun !== false) {
      r.timer = setInterval(() => {
        void r.tick().catch((err) => deps.log("login refresh: tick failed", err));
      }, deps.pollMs ?? PAUSE_POLL_MS);
    }
    return r;
  }

  /** Resolves with a reason when the lock is lost under us (the process must end). */
  get lost(): Promise<string | undefined> {
    return this.lock.lost;
  }

  status(): LoginRefreshFileStatus {
    return {
      pid: process.pid,
      started_at: this.startedAt,
      expires_at: this.expiresAt === null ? null : expiryText(this.expiresAt),
      provider: this.provider,
      last_refresh: this.lastRefresh,
      last_error: this.lastError,
      error_since: this.errorSince,
      paused: this.paused,
      checked_at: this.checkedAt,
      login_changed_at: this.loginChangedAt,
      skipped: this.skipped,
    };
  }

  /** Stop looking and drop the lock, once a look in progress has ended: a
   * refresh the provider has answered is written before the lock goes, since
   * the rotated refresh token lives nowhere else. */
  async stop(): Promise<void> {
    this.stopping = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    if (this.inflight !== null) {
      const cut = setTimeout(
        () => this.cut.abort(new Error("the login refresher is stopping")),
        this.deps.stopWaitMs ?? STOP_WAIT_MS,
      );
      try {
        // How that look ended is the ticker's to report.
        await this.inflight.catch(() => undefined);
      } finally {
        clearTimeout(cut);
      }
    }
    await this.lock.release();
  }

  /** One look: the pause file first, then the expiry when it is due. */
  async tick(): Promise<void> {
    if (this.inflight !== null || this.stopping) return;
    this.inflight = this.look();
    try {
      await this.inflight;
    } finally {
      this.inflight = null;
    }
  }

  private async look(): Promise<void> {
    if (this.pauseActive()) {
      if (!this.paused) {
        this.paused = true;
        this.deps.log("login refresh: paused for a login (lock kept)");
        this.publish();
      }
      return;
    }
    if (this.paused) {
      // The login ended: whatever it wrote is the file now. Look at once.
      this.paused = false;
      this.nextCheckAt = 0;
      // A refreshed file held back from before the login is older than it.
      this.unsaved = null;
      this.deps.log("login refresh: resumed");
      this.publish();
    }
    if (this.now() < this.nextCheckAt) return;
    await this.check();
  }

  /** True while a login holds the pause: the pause file or any login's mark
   * is there. A stale one is removed (and does not count). */
  private pauseActive(): boolean {
    let active = false;
    for (const f of pauseFiles(this.deps.agentDir)) {
      if (this.now() - f.mtimeMs < this.pauseStaleMs) {
        active = true;
        continue;
      }
      try {
        unlinkSync(f.path);
      } catch {
        /* lifted by someone else meanwhile */
      }
      this.deps.log(
        `login refresh: lifted a pause file left behind for over ${Math.round(this.pauseStaleMs / 60_000)} minutes`,
      );
    }
    return active;
  }

  private async check(): Promise<void> {
    this.nextCheckAt = this.now() + this.checkEveryMs;
    this.checkedAt = new Date(this.now()).toISOString();
    const failures: string[] = [];

    if (this.unsaved !== null) {
      try {
        writeFileAtomic(this.auth, this.unsaved, { gid: this.deps.gid });
        this.unsaved = null;
      } catch (err) {
        failures.push(`could not write the refreshed login: ${redactError(err)}`);
      }
    }

    let parsed: Record<string, unknown> | null = null;
    if (this.unsaved === null && !existsSync(this.auth)) {
      this.expiresAt = null;
      this.provider = null;
      this.skipped = [];
      this.saw(ABSENT);
    }
    if (this.unsaved === null && existsSync(this.auth)) {
      try {
        const v: unknown = JSON.parse(readFileSync(this.auth, "utf8"));
        if (typeof v !== "object" || v === null || Array.isArray(v))
          throw new Error("not an object");
        parsed = v as Record<string, unknown>;
        this.saw(loginsDigest(parsed));
      } catch (err) {
        failures.push(`auth.json is unreadable: ${redactError(err)}`);
      }
    }

    if (parsed) {
      const threshold = this.now() + PI_REFRESH_WINDOW_MS + this.deps.marginMs;
      const skipped: LoginRefreshSkip[] = [];
      // Every OAuth entry that is due, whichever provider the reviews run on.
      // One that never expires is never due.
      for (const [name, entry] of Object.entries(parsed)) {
        if (!isOAuthEntry(entry) || entry.expires > threshold) continue;
        // Stopping: what was refreshed is written, nothing more is begun.
        if (this.stopping) break;
        try {
          const fresh = await this.deps.refresh(
            name,
            entry,
            AbortSignal.any([AbortSignal.timeout(REFRESH_TIMEOUT_MS), this.cut.signal]),
          );
          parsed[name] = { ...entry, ...fresh, type: "oauth" };
          this.lastRefresh = new Date(this.now()).toISOString();
          // its own write is last_refresh: the next look must not take it
          // for a login written over the file
          this.seen = loginsDigest(parsed);
          // Persist now: the provider may have rotated the refresh token.
          const text = JSON.stringify(parsed, null, 2) + "\n";
          try {
            writeFileAtomic(this.auth, text, { gid: this.deps.gid });
          } catch (err) {
            this.unsaved = text;
            failures.push(`could not write the refreshed ${name} login: ${redactError(err)}`);
            break;
          }
          this.deps.log(`login refresh: refreshed ${name}`);
        } catch (err) {
          if (this.cut.signal.aborted) {
            // Cut by stop(): the login did not fail. The entry is still due,
            // and the next refresher refreshes it.
            this.deps.log(`login refresh: stopped before the ${name} refresh was answered`);
            break;
          }
          if (err instanceof NoOAuthFlow) {
            // Nothing to refresh it with: a note, not a failure every check.
            skipped.push({ provider: name, reason: NO_OAUTH_FLOW });
            if (!this.skipped.some((s) => s.provider === name))
              this.deps.log(`login refresh: skipped ${name}: ${NO_OAUTH_FLOW}`);
            continue;
          }
          failures.push(`${name}: ${redactError(err)}`);
        }
      }
      // Cut short by stop(): what was refreshed is written; the status the
      // process ends with stays what it last said.
      if (this.cut.signal.aborted) return;
      this.skipped = skipped;
      this.expiresAt = null;
      this.provider = null;
      // The earliest expiry among the logins this refresher keeps alive: one
      // it skips is named by its note, and its expiry is nobody's to act on.
      for (const [name, entry] of Object.entries(parsed)) {
        if (!isOAuthEntry(entry) || skipped.some((s) => s.provider === name)) continue;
        if (this.expiresAt === null || entry.expires < this.expiresAt) {
          this.expiresAt = entry.expires;
          this.provider = name;
        }
      }
    }

    if (failures.length > 0) this.fail(failures.join("; "));
    else this.recover();
    this.publish();
  }

  /** Note what this look found: a change from the look before it is a
   * login written over the file. The first look has nothing to compare. */
  private saw(digest: string): void {
    if (this.seen !== null && this.seen !== digest)
      this.loginChangedAt = new Date(this.now()).toISOString();
    this.seen = digest;
  }

  private fail(message: string): void {
    this.lastError = message;
    this.deps.log(`login refresh: failed — ${message}`);
    if (this.errorSince !== null) return;
    this.errorSince = new Date(this.now()).toISOString();
    try {
      this.deps.onFailure?.(message);
    } catch (err) {
      this.deps.log("login refresh: failure hook threw", err);
    }
  }

  private recover(): void {
    if (this.errorSince !== null) this.deps.log("login refresh: recovered");
    this.lastError = null;
    this.errorSince = null;
  }

  private publish(): void {
    try {
      writeFileAtomic(this.statusPath, JSON.stringify(this.status(), null, 2) + "\n", {
        gid: this.deps.gid,
      });
    } catch (err) {
      this.deps.log("login refresh: status file not written", err);
    }
  }
}
