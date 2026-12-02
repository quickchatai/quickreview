// Alert pipeline — the companion's only push channel.
//
// The companion writes `<alerts_dir>/<iso-ts>-<slug>.json` to the schema fixed
// in prompts/companion.md § Alerts; this module is the consumer. Verdict-file
// discipline applies (src/verdicts.ts): strict shape check, digit-string
// coercion for `pr`, and a malformed file is SURFACED (a status-line notice
// naming the file) — never silently dropped.
//
// Policy:
//   tier `notice` → TUI status line only;
//   tier `alert`  → status line + KDE notify-send (no overseer inject: the
//                   overseer is retired, rule 8);
//   one notification per distinct cause per `cooldown_min`, repeats inside the
//   window fold into a counter on the status line, and a genuine escalation
//   (notice → alert) of a folded cause may break the cooldown exactly once a
//   day. Spend is never an alert — that exclusion lives in the prompt.
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import {
  AUTH_FLAG_FRESH_MS,
  credentialRefusedText,
} from "@quickchatai/pi-quickreview/src/authwatch.js";
import { zoneDateString } from "../eod.js";
import { writePrivateAtomic } from "./ghread.js";
import {
  parseRouteRecord,
  routeChangeText,
  routeReportChanged,
  type RouteRecord,
} from "../ipc/routereport.js";
import { curationNeedsAttention } from "../learner/status.js";
import type { InboxItem } from "../companioninbox.js";
import {
  MEMORY_WAKE,
  memoryStatusLine,
  refusedCredentialEffects,
  refusedCredentials,
  type MemoryStatus,
} from "../memory/health.js";
import type { StatusSnapshot } from "../state.js";
import { DEFAULT_BREAKER_LIMITS } from "../workerbreaker.js";

export type AlertTier = "notice" | "alert";

export interface AlertRecord {
  tier: AlertTier;
  cause: string;
  pr: number | null;
  title: string;
  body: string;
  ts: string;
  /** Source file name — what a malformed-file notice names, and what the
   * status line can be traced back to. */
  file: string;
}

export type AlertParse = { ok: true; alert: AlertRecord } | { ok: false; error: string };

export const MAX_TITLE = 60;

/** Strict schema parse of one alert file body. */
export function parseAlert(
  text: string,
  file: string,
  now: () => Date = () => new Date(),
): AlertParse {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (err) {
    return { ok: false, error: `not JSON (${String(err instanceof Error ? err.message : err)})` };
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw))
    return { ok: false, error: "not an object" };
  const v = raw as Record<string, unknown>;
  // LLM-written files: unambiguous digit-strings coerce, exactly as verdicts do.
  if (typeof v.pr === "string" && /^\d+$/.test(v.pr)) v.pr = Number(v.pr);
  if (v.tier !== "notice" && v.tier !== "alert")
    return { ok: false, error: `bad tier: ${JSON.stringify(v.tier)}` };
  if (typeof v.cause !== "string" || v.cause.trim() === "")
    return { ok: false, error: "cause must be a non-empty string" };
  if (typeof v.title !== "string" || v.title.trim() === "")
    return { ok: false, error: "title must be a non-empty string" };
  if (v.pr !== null && v.pr !== undefined && (typeof v.pr !== "number" || !Number.isInteger(v.pr)))
    return { ok: false, error: "pr must be an integer or null" };
  if (v.body !== undefined && typeof v.body !== "string")
    return { ok: false, error: "body must be a string" };
  if (v.ts !== undefined && typeof v.ts !== "string")
    return { ok: false, error: "ts must be a string" };
  return {
    ok: true,
    alert: {
      tier: v.tier,
      cause: v.cause.trim(),
      pr: typeof v.pr === "number" ? v.pr : null,
      // Over-long titles are trimmed for the status line rather than rejected:
      // the content is right, only the budget is off.
      title: v.title.trim().slice(0, MAX_TITLE),
      body: typeof v.body === "string" ? v.body : "",
      ts: typeof v.ts === "string" && v.ts.trim() !== "" ? v.ts : now().toISOString(),
      file,
    },
  };
}

export type AlertDecision =
  | { action: "route"; bypass: boolean }
  /** Inside the cooldown: no notification, just a bigger counter. */
  | { action: "fold"; count: number };

export interface CauseMemory {
  day: string;
  lastAt: number;
  lastTier: AlertTier;
  /** Repeats folded in the current cooldown window — the status line's
   * counter; it restarts when the cause routes again. */
  folds: number;
  /** The one escalation bypass this cause gets today. */
  bypassed: boolean;
  /** Times this cause was ROUTED (not folded) today — the badge's count.
   * Optional: a state file written before it existed still loads. */
  routed?: number;
  /** Times this cause was FOLDED today, across every window — the badge's
   * fold count. Optional: a state file written before it existed counts its
   * window's `folds`. */
  folded?: number;
}

/** Decisions a cause has taken today: each one routes or folds it once, so
 * of two copies of the same cause's day, the larger count is the later one. */
function decisionsToday(m: CauseMemory): number {
  return (m.routed ?? 1) + (m.folded ?? m.folds);
}

/** The whole "already told you" memory, as it survives a TUI restart. */
export interface PolicyState {
  /** Ops day the state belongs to; a different day loads as empty. */
  day: string;
  causes: Record<string, CauseMemory>;
}

/** Where the memory lives between TUI runs. Injectable — tests use a temp
 * file or none at all. */
export interface PolicyStore {
  load(): PolicyState | undefined;
  save(state: PolicyState): void;
}

export function readPolicyState(path: string): PolicyState | undefined {
  try {
    const raw = JSON.parse(readFileSync(path, "utf8")) as Partial<PolicyState>;
    if (typeof raw.day !== "string" || typeof raw.causes !== "object" || raw.causes === null)
      return undefined;
    return { day: raw.day, causes: raw.causes };
  } catch {
    return undefined;
  }
}

/** Atomic (tmp+rename) file store — the same discipline as every other state
 * file the TUI writes. A failed write is never fatal: the worst case is that
 * one restart re-notifies a cause it had already folded. */
export function filePolicyStore(path: string): PolicyStore {
  return {
    load: () => readPolicyState(path),
    save: (state) => {
      try {
        mkdirSync(dirname(path), { recursive: true });
        writePrivateAtomic(path, `${JSON.stringify(state, null, 2)}\n`);
      } catch {
        /* the cooldown is a courtesy, not a correctness property */
      }
    },
  };
}

/**
 * Per-cause cooldown + daily fold memory, persisted across TUI restarts.
 *
 * The day boundary is the **operations timezone** (`cfg.ops.timezone`):
 * "already told you today" has to flip when the
 * operator's day flips, and the daily escalation bypass has to reset with it
 * — an hour or two of drift either side of midnight is exactly when a
 * night's worth of folded causes should start speaking again. The TUI passes
 * the zone from config; the bare-UTC default exists only for callers with no
 * config in hand.
 */
export class AlertPolicy {
  private memory = new Map<string, CauseMemory>();

  constructor(
    private readonly cooldownMin: number,
    private readonly now: () => Date = () => new Date(),
    private readonly store?: PolicyStore,
    private readonly timeZone: string = "UTC",
  ) {
    const loaded = store?.load();
    // A state file from an earlier day is discarded wholesale, which IS the
    // day reset: nothing from yesterday can suppress a notification today.
    if (loaded && loaded.day === this.dayKey(this.now())) {
      this.memory = new Map(Object.entries(loaded.causes));
    }
  }

  private dayKey(d: Date): string {
    return zoneDateString(d, this.timeZone);
  }

  /** Drop every cause not belonging to `today` — called on each decision, so a
   * TUI left running across midnight resets without a restart. */
  private reapStaleDays(today: string): void {
    for (const [cause, mem] of this.memory) if (mem.day !== today) this.memory.delete(cause);
  }

  private persist(today: string): void {
    this.store?.save({ day: today, causes: Object.fromEntries(this.memory) });
  }

  /** Take in what the store holds for `today` before a decision: a second TUI
   * on the same state file routes and folds too, and deciding from this one's
   * memory alone would route a cause the other just routed, then save over
   * the other's causes. Per cause, the copy with more of the day's decisions
   * wins. */
  private takeInStore(today: string): void {
    const loaded = this.store?.load();
    if (!loaded || loaded.day !== today) return;
    for (const [cause, theirs] of Object.entries(loaded.causes)) {
      if (theirs?.day !== today) continue;
      const mine = this.memory.get(cause);
      if (!mine || mine.day !== today || decisionsToday(theirs) > decisionsToday(mine))
        this.memory.set(cause, theirs);
    }
  }

  /** The operations day it is now — the day every count here belongs to. */
  today(): string {
    return this.dayKey(this.now());
  }

  /** Folded repeats for a cause in its current cooldown window today (0 when
   * it is fresh, or last folded on an earlier day). */
  folds(cause: string): number {
    const m = this.memory.get(cause);
    return m && m.day === this.today() ? m.folds : 0;
  }

  /** Total folded repeats across all causes today, every cooldown window
   * included — the badge's fold counter. */
  totalFolds(): number {
    const today = this.dayKey(this.now());
    let total = 0;
    for (const m of this.memory.values()) if (m.day === today) total += m.folded ?? m.folds;
    return total;
  }

  /** Alerts routed (not folded) across all causes today — the badge count. A
   * cause loaded from a state file that predates `routed` routed once. */
  totalRouted(): number {
    const today = this.dayKey(this.now());
    let total = 0;
    for (const m of this.memory.values()) if (m.day === today) total += m.routed ?? 1;
    return total;
  }

  decide(alert: AlertRecord): AlertDecision {
    const now = this.now();
    const today = this.dayKey(now);
    this.takeInStore(today);
    const prev = this.memory.get(alert.cause);
    this.reapStaleDays(today);
    if (!prev || prev.day !== today) {
      // "Already told you" memory is per day: a new day starts clean.
      this.memory.set(alert.cause, {
        day: today,
        lastAt: now.getTime(),
        lastTier: alert.tier,
        folds: 0,
        bypassed: false,
        routed: 1,
        folded: 0,
      });
      this.persist(today);
      return { action: "route", bypass: false };
    }
    // A cause routed again: its window's folds restart, its routed count
    // grows, and the day's folds stay counted.
    const routeAgain = (bypass: boolean): AlertDecision => {
      this.memory.set(alert.cause, {
        ...prev,
        lastAt: now.getTime(),
        lastTier: alert.tier,
        folds: 0,
        bypassed: prev.bypassed || bypass,
        routed: (prev.routed ?? 1) + 1,
        folded: prev.folded ?? prev.folds,
      });
      this.persist(today);
      return { action: "route", bypass };
    };
    const elapsedMin = (now.getTime() - prev.lastAt) / 60_000;
    if (elapsedMin >= this.cooldownMin) return routeAgain(false);
    // Genuine escalation of a live cause — breaks the cooldown once a day.
    if (prev.lastTier === "notice" && alert.tier === "alert" && !prev.bypassed)
      return routeAgain(true);
    const folds = prev.folds + 1;
    this.memory.set(alert.cause, {
      ...prev,
      folds,
      folded: (prev.folded ?? prev.folds) + 1,
      lastTier: alert.tier,
    });
    this.persist(today);
    return { action: "fold", count: folds };
  }
}

/** What the top bar shows: how many alerts landed today, the latest one, and
 * how many repeats folded into counters. */
export interface AlertBadge {
  count: number;
  folds: number;
  latest?: { tier: AlertTier; title: string; cause: string; pr: number | null; ts: string };
}

/** Desktop notification. Injectable — tests never spawn, and a box without
 * notify-send degrades silently (the status line already carried it). */
export type NotifyRunner = (title: string, body: string) => void;

export const notifySendRunner: NotifyRunner = (title, body) => {
  try {
    const child = spawn("notify-send", ["--app-name=qcr", "--urgency=critical", title, body], {
      detached: true,
      stdio: "ignore",
    });
    child.on("error", () => {
      /* no notify-send on this box — the status line is the fallback */
    });
    child.unref();
  } catch {
    /* likewise */
  }
};

export interface AlertSinks {
  /** Status line (App.notice). Every tier lands here — this is the floor. */
  notice(text: string): void;
  /** Top-bar badge state after each change. */
  badge(badge: AlertBadge): void;
  /** KDE notification; alert tier only. */
  notify: NotifyRunner;
}

export function statusLine(alert: AlertRecord, folds: number): string {
  const glyph = alert.tier === "alert" ? "▲" : "•";
  const where = alert.pr !== null ? ` #${alert.pr}` : "";
  const foldTag = folds > 0 ? ` (×${folds + 1})` : "";
  return `${glyph}${where} ${alert.title}${foldTag}`;
}

const ALERT_FILE_RE = /\.json$/;

/**
 * Scans the alerts dir and routes what it finds. Every processed file — good
 * or malformed — moves into `.done/` BEFORE it is routed, and only the
 * consumer whose move succeeded routes it: a scan is idempotent, a bad file
 * is reported exactly once, and two TUIs on one alerts dir never both route
 * one alert. A file that cannot be moved for any other reason (an unwritable
 * `.done/`) is routed once per TUI process, with the failure on the notice
 * line, rather than on every scan.
 */
export class AlertConsumer {
  private timer: NodeJS.Timeout | undefined;
  private readonly badgeState: AlertBadge = { count: 0, folds: 0 };
  /** The ops day `badgeState.latest` was routed on. */
  private latestDay: string | undefined;
  /** Files routed although their move into `.done/` failed. */
  private readonly unarchivable = new Set<string>();

  constructor(
    readonly dir: string,
    private readonly policy: AlertPolicy,
    private readonly sinks: AlertSinks,
    private readonly now: () => Date = () => new Date(),
  ) {}

  get badge(): AlertBadge {
    return this.badgeState;
  }

  /** Alert files, oldest name first (names start with an ISO timestamp). */
  pending(): string[] {
    if (!existsSync(this.dir)) return [];
    return readdirSync(this.dir)
      .filter((f) => ALERT_FILE_RE.test(f) && !f.startsWith("."))
      .filter((f) => {
        try {
          return statSync(join(this.dir, f)).isFile();
        } catch {
          return false;
        }
      })
      .sort();
  }

  scanOnce(): void {
    for (const file of this.pending()) this.consume(file);
    this.refreshBadge();
  }

  /** Publish the badge when the day's counts moved without an alert routing
   * here — today's persisted count at startup, the reset at the ops-day
   * boundary (which also drops an earlier day's latest alert). */
  private refreshBadge(): void {
    const count = this.policy.totalRouted();
    const folds = this.policy.totalFolds();
    const stale = this.badgeState.latest !== undefined && this.latestDay !== this.policy.today();
    if (count === this.badgeState.count && folds === this.badgeState.folds && !stale) return;
    this.badgeState.count = count;
    this.badgeState.folds = folds;
    if (stale) {
      delete this.badgeState.latest;
      this.latestDay = undefined;
    }
    this.sinks.badge(this.badgeState);
  }

  private consume(file: string): void {
    const full = join(this.dir, file);
    let text: string;
    try {
      text = readFileSync(full, "utf8");
    } catch {
      return; // vanished between listing and read — nothing to report
    }
    const claim = this.archive(file);
    if (claim === "taken" || (claim === "failed" && this.unarchivable.has(file))) return;
    if (claim === "claimed" && this.unarchivable.delete(file)) return; // already routed by the fallback
    if (claim === "failed") this.unarchivable.add(file);
    const parsed = parseAlert(text, file, this.now);
    if (!parsed.ok) {
      // Surfaced, never swallowed: the operator learns the companion wrote
      // something the TUI could not read, and which file it was.
      this.sinks.notice(`✖ malformed alert ${file}: ${parsed.error}`);
      return;
    }
    this.route(parsed.alert);
  }

  /** Public so a test (or a future retry path) can route a fabricated alert. */
  route(alert: AlertRecord): void {
    const decision = this.policy.decide(alert);
    // Derived from the policy's per-day memory, so the counts reset at the
    // ops-day boundary and survive a TUI restart.
    this.badgeState.count = this.policy.totalRouted();
    this.badgeState.folds = this.policy.totalFolds();
    if (decision.action === "fold") {
      this.sinks.notice(statusLine(alert, decision.count));
      this.sinks.badge(this.badgeState);
      return;
    }
    this.latestDay = this.policy.today();
    this.badgeState.latest = {
      tier: alert.tier,
      title: alert.title,
      cause: alert.cause,
      pr: alert.pr,
      ts: alert.ts,
    };
    this.sinks.notice(statusLine(alert, 0) + (decision.bypass ? " (escalated)" : ""));
    this.sinks.badge(this.badgeState);
    if (alert.tier === "alert") {
      this.sinks.notify(alert.title, alert.body || alert.cause);
    }
  }

  /** Move `file` into `.done/` — the claim on it. `taken`: it was gone, so
   * another consumer moved it first; `failed`: it could not be moved. */
  protected archive(file: string): "claimed" | "taken" | "failed" {
    const doneDir = join(this.dir, ".done");
    try {
      mkdirSync(doneDir, { recursive: true });
      renameSync(join(this.dir, file), join(doneDir, file));
      return "claimed";
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return "taken";
      if (!this.unarchivable.has(file))
        this.sinks.notice(`✖ alert ${file} could not be archived (${String(err)})`);
      return "failed";
    }
  }

  start(intervalMs: number): void {
    mkdirSync(this.dir, { recursive: true });
    this.scanOnce();
    this.timer = setInterval(() => this.scanOnce(), intervalMs);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }
}

/** Publish `record` as `<alertsDir>/<name>` so a consumer never sees a partial
 * file: written under a dot-name (`pending()` skips those), then renamed. The
 * staging name is private to this call, so two TUIs publishing one name never
 * share a staging file. */
function publishAlert(alertsDir: string, name: string, record: unknown): void {
  mkdirSync(alertsDir, { recursive: true });
  const tmp = join(alertsDir, `.${name}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`);
  writeFileSync(tmp, JSON.stringify(record));
  renameSync(tmp, join(alertsDir, name));
}

/** `publishAlert` unless `name` is already there — pending in the alerts dir,
 * or archived by the consumer into `.done/`. For a name derived from the
 * incident, that is "already said", across TUI restarts and across TUIs on
 * one alerts dir. False when it was already there. */
function publishAlertOnce(alertsDir: string, name: string, record: unknown): boolean {
  if (existsSync(join(alertsDir, name)) || existsSync(join(alertsDir, ".done", name))) return false;
  publishAlert(alertsDir, name, record);
  return true;
}

/** An instant from a snapshot as a file-name stamp: ISO punctuation, and
 * anything else that is not a letter or digit, becomes `-`. */
function nameStamp(iso: string): string {
  return iso.replace(/[^0-9A-Za-z-]/g, "-");
}

/** The one alert file name every bridge uses: `<stamp>-<cause>[-<pr>].json`,
 * the stamp being the moment (an ISO instant) the file speaks for. */
function alertFileName(iso: string, cause: string, pr: number | null = null): string {
  return `${nameStamp(iso)}-${cause}${pr === null ? "" : `-${pr}`}.json`;
}

// ---- a model credential the daemon saw refused → the same alert pipeline ----

/** The cause a refused model credential is filed under — by the bridge below,
 * and by the inbox's copy of the same incident (`bridgedAnomalyCause`). */
const PI_AUTH_CAUSE = "pi-auth-expired";

export interface PiAuthAlertMemory {
  /** `last_at` of the snapshot flag the last written file covered. */
  lastWritten: string;
}

/**
 * Bridge from the polled status.json flag (`pi_auth_expired`, written by the
 * daemon's passive packages/pi-plugin/src/authwatch.ts) into the alert pipeline: write one
 * alert-tier file per fresh detection into the alerts dir the AlertConsumer
 * already watches — badge, notify-send and per-cause
 * cooldown all come from the existing machinery. Writes at most one file per
 * distinct `last_at`, and nothing when the flag is absent or stale.
 */
export function maybeWritePiAuthAlert(
  alertsDir: string,
  flag: { last_at: string; hits: number; provider?: string } | undefined,
  mem: PiAuthAlertMemory,
  now: () => Date = () => new Date(),
): string | undefined {
  if (!flag || !flag.last_at) return undefined;
  if (mem.lastWritten === flag.last_at) return undefined;
  // Stale flags (e.g. a TUI opening hours later) are history, not an alert.
  if (now().getTime() - new Date(flag.last_at).getTime() > AUTH_FLAG_FRESH_MS) return undefined;
  const name = alertFileName(now().toISOString(), PI_AUTH_CAUSE);
  publishAlert(alertsDir, name, {
    tier: "alert",
    cause: PI_AUTH_CAUSE,
    pr: null,
    title: "model credential refused",
    // The anomaly's own sentence; a flag that names no provider guesses none.
    body: `${credentialRefusedText(flag.provider ? [flag.provider] : [])} (${flag.hits} hit(s) in pi session logs, latest ${flag.last_at})`,
    ts: now().toISOString(),
  });
  mem.lastWritten = flag.last_at;
  return name;
}

// ---- reviewer memory unusable → the same alert pipeline ---------------------

/** The causes a memory outage is filed under, likewise. */
const MEMORY_AUTH_CAUSE = "memory-auth-failed";
const MEMORY_DOWN_CAUSE = "memory-down";

export interface MemoryAlertMemory {
  /** `<state>@<since>` of the transition the last written file covered. */
  lastWritten: string;
}

/**
 * Bridge from status.json `memory` into the alert pipeline: ONE alert-tier
 * file per TRANSITION into `auth_failed` or `down` — badge, notify-send
 * and the per-cause cooldown all come from the existing consumer, exactly
 * like `maybeWritePiAuthAlert`. This is the desktop notification half of
 * reaching a person.
 *
 * Sourced from the daemon's snapshot, NEVER from OpenViking (the thing that is
 * down), and only from FRESH data: `fresh` is the poller's verdict — a stale
 * snapshot's memory state may long have changed, and an alert built from it
 * would be news about the past. Leaving the bad states re-arms it, so the next
 * outage notifies again.
 */
export function maybeWriteMemoryAlert(
  alertsDir: string,
  memory: MemoryStatus | undefined,
  fresh: boolean,
  mem: MemoryAlertMemory,
  now: () => Date = () => new Date(),
): string | undefined {
  if (!fresh || !memory || !memory.enabled) return undefined;
  if (memory.state !== "auth_failed" && memory.state !== "down") {
    mem.lastWritten = "";
    return undefined;
  }
  const key = `${memory.state}@${memory.since}`;
  if (mem.lastWritten === key) return undefined;
  const auth = memory.state === "auth_failed";
  const cause = auth ? MEMORY_AUTH_CAUSE : MEMORY_DOWN_CAUSE;
  const name = alertFileName(now().toISOString(), cause);
  // A refused credential costs what that credential is used for (the wake's
  // own words); a block that names none cannot say what is lost.
  const effects = auth ? refusedCredentialEffects(refusedCredentials(memory.credentials)) : [];
  const cost = !auth
    ? "rounds run memory-less and nothing is learned until it is fixed"
    : effects.length > 0
      ? `${effects.join("; and ")}, until it is fixed`
      : "the block names no refused credential, so what is lost is unknown";
  publishAlert(alertsDir, name, {
    tier: "alert",
    cause,
    pr: null,
    title: auth ? "reviewer memory: a key is refused" : "reviewer memory: down",
    body: `${memoryStatusLine(memory, now())} — ${cost} (the TUI board shows it; qcr status has the detail).`,
    ts: now().toISOString(),
  });
  mem.lastWritten = key;
  return name;
}

// ---- the day's curation did not reach memory → the same pipeline ----------

/** The causes a curation failure is filed under, likewise. */
const CURATION_MISSING_CAUSE = "eod-curation-missing";
const LESSONS_NOT_PERSISTED_CAUSE = "eod-lessons-not-persisted";

export interface CurationAlertMemory {
  /** `<state>@<day>` the last written file covered. */
  lastWritten: string;
}

/**
 * Bridge from status.json `memory.curation` into the alert pipeline: ONE
 * alert-tier file per (state, day) when the EOD curation is `missing` (no
 * receipt) or `not_persisted` (a lesson refused or not found) — badge,
 * notify-send and cooldown from the existing consumer, exactly like the memory
 * alert, so a curation that persisted nothing reaches a person. Fresh
 * snapshots only; a day that recovers re-arms it, and an unread block (null)
 * or none at all is unknown — it neither alerts nor re-arms.
 */
export function maybeWriteCurationAlert(
  alertsDir: string,
  memory: MemoryStatus | undefined,
  fresh: boolean,
  mem: CurationAlertMemory,
  now: () => Date = () => new Date(),
): string | undefined {
  if (!fresh || !memory) return undefined;
  const c = memory.curation;
  if (!c) return undefined;
  if (!curationNeedsAttention(c)) {
    mem.lastWritten = "";
    return undefined;
  }
  const key = `${c.state}@${c.day ?? "?"}`;
  if (mem.lastWritten === key) return undefined;
  const missing = c.state === "missing";
  const cause = missing ? CURATION_MISSING_CAUSE : LESSONS_NOT_PERSISTED_CAUSE;
  const name = alertFileName(now().toISOString(), cause);
  publishAlert(alertsDir, name, {
    tier: "alert",
    cause,
    pr: null,
    title: missing
      ? `EOD curation missing for ${c.day ?? "?"}`
      : `EOD lessons not persisted for ${c.day ?? "?"}`,
    body: missing
      ? `The EOD sweep for ${c.day ?? "?"} offered ${c.offered} lesson candidate(s) and no curation receipt came back — nothing says the day's outcomes were curated (state/eod/${c.day ?? "?"}/outcomes.md).`
      : `${c.not_persisted} lesson(s) from the ${c.day ?? "?"} curation are not in reviewer memory (a write refused, or a claimed lesson no header cites); the candidates ride the next packet. qcr status has the detail.`,
    ts: now().toISOString(),
  });
  mem.lastWritten = key;
  return name;
}

// ---- a PR parked by the worker crash-loop breaker → the same alert pipeline ----

/** The cause a worker park is filed under, likewise. */
const WORKER_PARK_CAUSE = "worker-crash-loop";
/** The cause a worker-failures drain is filed under, likewise. */
const WORKER_DRAIN_CAUSE = "worker-failures-drain";

export interface WorkerCrashAlertMemory {
  /** `<pr>@<parked_at>` of every park a file was already written for. */
  written: Set<string>;
}

/**
 * Bridge from status.json (`prs[].worker_crash.parked_at`, and `draining_reason`
 * `worker_failures`) into the alert pipeline: ONE alert-tier file per park, and
 * one per breaker drain. The file is named for when the park or drain began, and
 * a name already in the alerts dir or its `.done/` is not written again, so a
 * TUI that opens later, or a second TUI on the same alerts dir, does not repeat
 * what was already said. A drain that reports no start is named by the clock
 * and remembered by this process only. Fresh snapshots only.
 */
export function maybeWriteWorkerCrashAlerts(
  alertsDir: string,
  snapshot:
    | Pick<
        StatusSnapshot,
        "prs" | "draining" | "draining_reason" | "draining_since" | "draining_until"
      >
    | undefined,
  fresh: boolean,
  mem: WorkerCrashAlertMemory,
  now: () => Date = () => new Date(),
): string[] {
  if (!fresh || !snapshot) return [];
  const names: string[] = [];
  const write = (
    key: string,
    began: string | undefined,
    cause: string,
    pr: number | null,
    title: string,
    body: string,
  ): void => {
    if (mem.written.has(key)) return;
    const name = alertFileName(began ?? now().toISOString(), cause, pr);
    const record = { tier: "alert", cause, pr, title, body, ts: now().toISOString() };
    const published = publishAlertOnce(alertsDir, name, record);
    mem.written.add(key);
    if (published) names.push(name);
  };
  for (const pr of snapshot.prs) {
    const crash = pr.worker_crash;
    if (!crash?.parked_at) continue;
    write(
      `${pr.number}@${crash.parked_at}`,
      crash.parked_at,
      WORKER_PARK_CAUSE,
      pr.number,
      `PR #${pr.number} parked: its workers keep failing`,
      `${crash.failures} consecutive worker failures; no worker starts for it until rerun-round or restart-session. Last error: ${crash.last_error ?? "unknown"}`,
    );
  }
  if (snapshot.draining && snapshot.draining_reason === "worker_failures") {
    const lim = DEFAULT_BREAKER_LIMITS;
    const drainTrip = `Workers failed on ${lim.drainAfterPrs} PRs within ${lim.windowMs / 60_000} minutes with no success,`;
    write(
      `drain@${snapshot.draining_since ?? ""}`,
      snapshot.draining_since || undefined,
      WORKER_DRAIN_CAUSE,
      null,
      "workers failing on several PRs: the bot is draining",
      snapshot.draining_until
        ? `${drainTrip} so the bot drains: no round, answer or debug worker starts. It lifts itself at ${snapshot.draining_until} and the queue retries; if workers fail again it drains again, each time waiting twice as long (up to ${DEFAULT_BREAKER_LIMITS.healMaxMs / 3_600_000} h). Run drain off to retry now.`
        : `${drainTrip} so the bot drains: no round, answer or debug worker starts. Fix the cause, then run drain off.`,
    );
  }
  return names;
}

// ---- reviews run on another model or credential → the same alert pipeline ----

/** The cause a route change is filed under, likewise. */
const MODEL_ROUTE_CAUSE = "model-route-changed";

export interface ModelRouteAlertMemory {
  /** The route the last fresh snapshot carried; undefined until one did. */
  last: RouteRecord | undefined;
}

/**
 * Bridge from status.json `model_route` into the alert pipeline: ONE
 * alert-tier file when the route a fresh snapshot carries is not the one the
 * snapshot before it carried, by the daemon's own test for its
 * `model_route_changed` anomaly (another model, another provider a pin was
 * moved off, a credential from another origin) and in the anomaly's own words.
 *
 * Only a change seen while this TUI runs notifies: the first route it reads is
 * where it starts, never news. A snapshot with no readable route (none
 * reported yet, an older daemon, a block this build cannot read) is unknown:
 * it raises nothing and is not remembered, so the route that comes after it is
 * still held against the last one that was known. Fresh snapshots only.
 */
export function maybeWriteModelRouteAlert(
  alertsDir: string,
  block: unknown,
  fresh: boolean,
  mem: ModelRouteAlertMemory,
  now: () => Date = () => new Date(),
): string | undefined {
  if (!fresh) return undefined;
  const route = parseRouteRecord(block);
  if (route === null) return undefined;
  const prev = mem.last;
  if (prev === undefined || !routeReportChanged(prev, route)) {
    mem.last = route;
    return undefined;
  }
  const name = alertFileName(now().toISOString(), MODEL_ROUTE_CAUSE);
  publishAlert(alertsDir, name, {
    tier: "alert",
    cause: MODEL_ROUTE_CAUSE,
    pr: null,
    title: "reviews now run on another model or credential",
    body: routeChangeText(prev, route),
    ts: now().toISOString(),
  });
  // Remembered only once the file is written: a failed write leaves the
  // change to the next poll.
  mem.last = route;
  return name;
}

// ---- the inbox's copy of an incident a bridge above also reports ----------

/**
 * Anomaly kind → the cause the status.json bridge above files the same
 * incident under. The daemon raises the anomaly into the companion inbox the
 * TUI pulls AND carries the fact in status.json, so both copies land in the
 * alerts dir; under one cause the later copy folds into the cooldown instead
 * of notifying again. The PR tells a worker park (one PR) from the drain (none).
 */
const BRIDGED_CAUSES: ReadonlyMap<string, (pr: number | null) => string> = new Map<
  string,
  (pr: number | null) => string
>([
  ["pi_auth_expired", () => PI_AUTH_CAUSE],
  [MEMORY_WAKE.auth, () => MEMORY_AUTH_CAUSE],
  [MEMORY_WAKE.down, () => MEMORY_DOWN_CAUSE],
  ["eod_curation_missing", () => CURATION_MISSING_CAUSE],
  ["eod_lessons_not_persisted", () => LESSONS_NOT_PERSISTED_CAUSE],
  ["worker_crash_loop", (pr) => (pr === null ? WORKER_DRAIN_CAUSE : WORKER_PARK_CAUSE)],
  ["model_route_changed", () => MODEL_ROUTE_CAUSE],
]);

/** An older daemon's item names no anomaly: its generic wake text opens
 * `ANOMALY (<kind>)`, then ` — PR #<n>` for a PR's. Legacy input, accepted
 * for as long as such a daemon may run. */
const LEGACY_ANOMALY_HEADER = /^ANOMALY \(([a-z_]+)\)(?: — PR #(\d+))?/;

/**
 * The cause an inbox item's alert is filed under when a bridge above reports
 * the same incident, from the anomaly the item names; an item that names none
 * (an older daemon's) is read by its `ANOMALY (<kind>)` header line. Undefined
 * for anything else: that item keeps its own cause.
 */
export function bridgedAnomalyCause(
  item: Pick<InboxItem, "class" | "text" | "anomaly">,
): string | undefined {
  if (item.anomaly) return BRIDGED_CAUSES.get(item.anomaly.kind)?.(item.anomaly.pr);
  if (item.class !== "anomaly") return undefined;
  const header =
    item.text
      .split("\n")
      .find((l) => l.trim() !== "")
      ?.trim() ?? "";
  const m = LEGACY_ANOMALY_HEADER.exec(header);
  if (!m?.[1]) return undefined;
  return BRIDGED_CAUSES.get(m[1])?.(m[2] === undefined ? null : Number(m[2]));
}
