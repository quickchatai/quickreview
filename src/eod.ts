// EOD scheduling — a daily wall-clock fire in the configured [eod] timezone,
// DST-correct, using Intl only (no date libs).
//
// Why daemon-side: every pi scheduler extension is in-process —
// it fires only while a session happens to be open, queues nothing, and none
// exposes a timezone, so a "Warsaw end of day" trigger would drift an hour
// across CET/CEST and silently skip days. The daemon owns the clock instead.
//
// DST semantics chosen (documented, tested):
//   * The fire instant is the next instant strictly after `now` whose WALL
//     CLOCK in `timeZone` reads exactly `timeHHMM`. Exactly one fire per local
//     calendar day, on transition days too: the spring-forward day is 23h long
//     (gap between consecutive fires 23h), the fall-back day 25h — the fire
//     still lands at 18:00 local on both, with the UTC offset flipping
//     (18:00 CEST = 16:00Z, 18:00 CET = 17:00Z).
//   * Nonexistent wall times (inside a spring-forward gap — cannot happen for
//     18:00 in Warsaw, but the helper is general): fire at the shifted-forward
//     instant, i.e. the candidate whose local clock lands after the requested
//     time. Nothing is skipped.
//   * Ambiguous wall times (inside a repeated fall-back hour — again not 18:00
//     in Warsaw): fire at the FIRST (earlier, still-DST) occurrence, once only.
import { stripModelDocs } from "@quickchatai/pi-quickreview/src/promptdoc.js";
import { readFileSync } from "node:fs";
import { withinBudget } from "@quickchatai/pi-quickreview/src/budget.js";
import { NEUTRAL_IDENTITY_VARS } from "@quickchatai/pi-quickreview/src/include.js";
import { render, type TemplateVars } from "@quickchatai/pi-quickreview/src/templates.js";

const MAX_TIMEOUT_MS = 2 ** 31 - 1;
const DAY_MS = 86_400_000;

export interface ZonedParts {
  year: number;
  month: number; // 1-12
  day: number;
  hour: number;
  minute: number;
  second: number;
}

const formatterCache = new Map<string, Intl.DateTimeFormat>();

function formatter(timeZone: string): Intl.DateTimeFormat {
  let f = formatterCache.get(timeZone);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", {
      timeZone,
      hour12: false,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
    formatterCache.set(timeZone, f);
  }
  return f;
}

/** Wall-clock parts of `instant` in `timeZone`. */
export function zonedParts(instant: Date, timeZone: string): ZonedParts {
  const parts = formatter(timeZone).formatToParts(instant);
  const get = (type: string): number => Number(parts.find((p) => p.type === type)?.value ?? "0");
  // hour12:false can render midnight as "24" in some ICU versions — only the
  // hour field is affected.
  const hour = get("hour") % 24;
  return {
    year: get("year"),
    month: get("month"),
    day: get("day"),
    hour,
    minute: get("minute"),
    second: get("second"),
  };
}

/** "YYYY-MM-DD" local calendar date in `timeZone` — the digest/date stamp. */
export function zoneDateString(instant: Date, timeZone: string): string {
  const p = zonedParts(instant, timeZone);
  return `${String(p.year).padStart(4, "0")}-${String(p.month).padStart(2, "0")}-${String(p.day).padStart(2, "0")}`;
}

/** The digest files among `names` (`<YYYY-MM-DD>.md`, the sweep's own
 * naming), oldest first — lexicographic is chronological. The one reading the
 * daemon's headline and the TUI's digest tab share. */
/** The sandbox-root subdirectory the day digests live in. */
export const DIGEST_DIR_NAME = "digest";

export function digestFiles(names: Iterable<string>): string[] {
  return [...names].filter((f) => /^\d{4}-\d{2}-\d{2}\.md$/.test(f)).sort();
}

/**
 * The operations-day token: "YYYY-MM-DD" in the configured
 * operations timezone (`[ops] timezone`, `cfg.ops.timezone`). The ONE
 * day-naming implementation — the [feedback] same-day addendum, the agent
 * rebuild rollover and the Slack day caps all derive their day through it;
 * callers thread the zone from config rather than importing a constant.
 */
export function opsDay(timeZone: string, now: Date = new Date()): string {
  return zoneDateString(now, timeZone);
}

/** Zone offset (ms east of UTC) in effect at `instant`. */
export function zoneOffsetMs(instant: Date, timeZone: string): number {
  const p = zonedParts(instant, timeZone);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  // Millisecond component is not exposed by the formatter; strip it from both sides.
  return asUtc - (instant.getTime() - (instant.getTime() % 1000));
}

/** Parse "HH:MM" strictly. */
export function parseHHMM(time: string): { hour: number; minute: number } {
  const m = /^(\d{2}):(\d{2})$/.exec(time.trim());
  if (!m) throw new Error(`bad eod time '${time}' — expected HH:MM`);
  const hour = Number(m[1]);
  const minute = Number(m[2]);
  if (hour > 23 || minute > 59) throw new Error(`bad eod time '${time}'`);
  return { hour, minute };
}

/**
 * The instant at which the wall clock in `timeZone` reads
 * yyyy-mm-dd hh:mm — resolving DST gaps/overlaps per the semantics above.
 */
export function localWallClockToInstant(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  timeZone: string,
): Date {
  const naive = Date.UTC(year, month - 1, day, hour, minute, 0);
  // The offset can only take one of (at most) two values around a transition:
  // sample a day either side of the target.
  const before = zoneOffsetMs(new Date(naive - DAY_MS), timeZone);
  const after = zoneOffsetMs(new Date(naive + DAY_MS), timeZone);
  const candidates = Array.from(new Set([naive - before, naive - after])).sort((a, b) => a - b);

  const matches = candidates.filter((ts) => {
    const p = zonedParts(new Date(ts), timeZone);
    return (
      p.year === year &&
      p.month === month &&
      p.day === day &&
      p.hour === hour &&
      p.minute === minute
    );
  });
  if (matches.length > 0) return new Date(matches[0]!); // ambiguous → first (earlier) occurrence

  // Nonexistent wall time (inside a spring-forward gap): take the candidate
  // whose local clock lands AFTER the requested time — the shifted-forward fire.
  const shifted = candidates.filter((ts) => {
    const p = zonedParts(new Date(ts), timeZone);
    return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute) > naive;
  });
  return new Date(shifted.length > 0 ? Math.min(...shifted) : Math.max(...candidates));
}

/**
 * The calendar day year-month-day in `timeZone` as a half-open instant window
 * [start, end): midnight to midnight on that zone's wall clock, so the 23 h
 * and 25 h DST days are exact.
 */
export function zoneDayBounds(
  year: number,
  month: number,
  day: number,
  timeZone: string,
): { start: Date; end: Date } {
  const next = new Date(Date.UTC(year, month - 1, day + 1));
  return {
    start: localWallClockToInstant(year, month, day, 0, 0, timeZone),
    end: localWallClockToInstant(
      next.getUTCFullYear(),
      next.getUTCMonth() + 1,
      next.getUTCDate(),
      0,
      0,
      timeZone,
    ),
  };
}

/**
 * The next instant strictly after `now` whose wall clock in `timeZone` reads
 * `timeHHMM`. Pure — no timers, no I/O.
 */
export function nextEodFire(now: Date, timeHHMM: string, timeZone: string): Date {
  const { hour, minute } = parseHHMM(timeHHMM);
  const today = zonedParts(now, timeZone);
  let candidate = localWallClockToInstant(
    today.year,
    today.month,
    today.day,
    hour,
    minute,
    timeZone,
  );
  if (candidate.getTime() > now.getTime()) return candidate;
  // Advance one local calendar day (calendar arithmetic on the wall date, so
  // 23h/25h days do not matter).
  const next = new Date(Date.UTC(today.year, today.month - 1, today.day) + DAY_MS);
  candidate = localWallClockToInstant(
    next.getUTCFullYear(),
    next.getUTCMonth() + 1,
    next.getUTCDate(),
    hour,
    minute,
    timeZone,
  );
  return candidate;
}

/**
 * The latest instant at or before `now` whose wall clock in `timeZone` reads
 * `timeHHMM` — the last EOD hour that has already come. Pure, the mirror of
 * `nextEodFire`.
 */
export function previousEodFire(now: Date, timeHHMM: string, timeZone: string): Date {
  const { hour, minute } = parseHHMM(timeHHMM);
  const today = zonedParts(now, timeZone);
  const candidate = localWallClockToInstant(
    today.year,
    today.month,
    today.day,
    hour,
    minute,
    timeZone,
  );
  if (candidate.getTime() <= now.getTime()) return candidate;
  const prev = new Date(Date.UTC(today.year, today.month - 1, today.day) - DAY_MS);
  return localWallClockToInstant(
    prev.getUTCFullYear(),
    prev.getUTCMonth() + 1,
    prev.getUTCDate(),
    hour,
    minute,
    timeZone,
  );
}

/** The headings of the sections the daemon renders after the seed. The
 * frozen eod-sweep seed sends the curator to "Outcomes to curate" by name, so
 * a rename here contradicts the seed — tests/eod-seed-coherence.test.ts holds
 * the two together. */
export const EOD_SECTIONS = Object.freeze({
  layout: "Reviewer memory layout",
  curation: "Outcomes to curate",
  digest: "Delivering the digest",
  improvement: "Handing over an improvement PR",
});

/**
 * The section that says how §4's digest reaches the daemon. The seed says
 * "Write `digest/{{date}}.md`", a path under the DAEMON's root — where the
 * dashboard (the TUI's digest tab), the status headline and the pinned-area
 * watch read it — while the sweep runs in the companion, on the owner's
 * machine, whose working directory is its own checkout: a file written there
 * is read by nobody. So the digest rides the command channel the receipt
 * already rides (`eod-digest`, src/commands.ts), and the daemon files it.
 * tests/eod-seed-coherence.test.ts drives the example through the real
 * handler.
 */
export function renderDigestDeliverySection(date: string): string {
  const example = {
    command: "eod-digest",
    day: date,
    text: `# Review sandbox — ${date}\n## Reviews      — …\n…the whole digest, as §4 lays it out…`,
  };
  return [
    `§4's \`${DIGEST_DIR_NAME}/${date}.md\` is the daemon's digest file — the one its dashboard, its status headline and its pinned-area watch read — and this session may not be running where the daemon's root is. So deliver the digest through the daemon rather than as a file: write ONE command file into \`commands/\`, the directory §1's receipt goes to, and the daemon files its \`text\` as that day's \`${DIGEST_DIR_NAME}/${date}.md\`:`,
    "",
    "```json",
    JSON.stringify(example),
    "```",
    "",
    "`text` is the whole digest, exactly as §4 lays it out. A digest written to a file anywhere else is read by nobody.",
  ].join("\n");
}

/** Render the eod-sweep template: `{{date}}` plus the identity
 * variables (`{{owner_name}}`/`{{repo}}`/`{{bot_login}}`), through the strict
 * renderer — an unknown `{{…}}` throws rather than reaching the session.
 * `dayContext` (optional) is daemon-measured context — e.g. the day's
 * cancellation summary — appended after the seeded template, which
 * we may not edit (rule 6): the sweep session is told to carry it into the
 * digest it writes. */
export function renderEodPrompt(
  template: string,
  date: string,
  dayContext?: string,
  identity: Readonly<TemplateVars> = NEUTRAL_IDENTITY_VARS,
  memoryLayout?: string,
  curation?: string,
  digestDelivery?: string,
  improvementHandoff?: string,
): string {
  let out = render(stripModelDocs(template), { ...identity, date });
  // Where each kind of memory entry lives — the memory layout, which the
  // seed does not spell in full. Not digest material: its own section, before
  // the lines the digest carries.
  if (memoryLayout?.trim())
    out = `${out.replace(/\n*$/, "\n")}\n## ${EOD_SECTIONS.layout}\n\n${memoryLayout.trim()}\n`;
  // What to do with the day's outcomes packet — the learner's
  // candidates, the typed-lesson write and the curation receipt. Instructions,
  // not digest material: its own section, like the layout note. The seed
  // names this section ("Start from the outcomes packet"), so the heading is
  // a contract with the seed (tests/eod-seed-coherence.test.ts).
  if (curation?.trim())
    out = `${out.replace(/\n*$/, "\n")}\n## ${EOD_SECTIONS.curation}\n\n${curation.trim()}\n`;
  // Where §4's digest goes (`renderDigestDeliverySection`): instructions,
  // not digest material, so its own section too.
  if (digestDelivery?.trim())
    out = `${out.replace(/\n*$/, "\n")}\n## ${EOD_SECTIONS.digest}\n\n${digestDelivery.trim()}\n`;
  // How §3's improvement branch reaches the daemon's clone
  // (src/improvements.ts `renderImprovementHandoffSection`): instructions too.
  if (improvementHandoff?.trim())
    out = `${out.replace(/\n*$/, "\n")}\n## ${EOD_SECTIONS.improvement}\n\n${improvementHandoff.trim()}\n`;
  if (!dayContext?.trim()) return out;
  return (
    `${out.replace(/\n*$/, "\n")}\n` +
    `## Daemon-measured context for ${date}\n\n` +
    `Carry these lines into today's digest verbatim (under Spend):\n\n` +
    `${dayContext.trim()}\n`
  );
}

export type TimerHandle = unknown;

/** What `dayContext` may answer: the digest's lines, and the curation
 * section the prompt renders after the seed. */
export interface EodDayContext {
  lines: string;
  curation?: string;
}

/** Wait for `dayContext`, total: a throw, a rejection or a timeout is "no
 * context" — the sweep itself must still fire — and is reported to
 * `onMissing` (a throw from which is swallowed). */
async function resolveDayContext(
  fn: EodTimerDeps["dayContext"],
  date: string,
  timeoutMs: number,
  onMissing?: EodTimerDeps["onContextMissing"],
): Promise<EodDayContext> {
  if (!fn) return { lines: "" };
  try {
    const read = await withinBudget(
      Promise.resolve().then(() => fn(date)),
      timeoutMs,
    );
    if (read.kind === "budget") {
      safely(() => onMissing?.(date, `no answer within ${timeoutMs} ms`));
      return { lines: "" };
    }
    const answer = read.value;
    if (answer === null || answer === undefined) return { lines: "" };
    return typeof answer === "string" ? { lines: answer } : answer;
  } catch (err) {
    safely(() => onMissing?.(date, err));
    return { lines: "" };
  }
}

/** `context`, with `noCuration`'s section in place of a curation it lacks.
 * Total: a throwing or empty fallback leaves it as it was. */
function withCurationFallback(
  context: EodDayContext,
  noCuration: EodTimerDeps["noCuration"],
  date: string,
): EodDayContext {
  if (context.curation?.trim() || !noCuration) return context;
  try {
    const curation = noCuration(date);
    return typeof curation === "string" && curation.trim() ? { ...context, curation } : context;
  } catch {
    return context;
  }
}

/** Why a day's sweep was deferred. */
export type EodHoldReason = "draining" | "sweep_in_flight";

export interface EodTimerDeps {
  timeHHMM: string;
  timeZone: string;
  /** eod-sweep.md contents; read lazily so an edit lands without a restart. */
  readPrompt: () => string;
  /** Identity variable map (`identityVars(cfg)` in production);
   * neutral role wording when absent. */
  identity?: Readonly<TemplateVars>;
  /** Daemon-measured lines for the fired date, appended to the prompt so the
   * sweep carries them into the digest (e.g. the cancellation summary).
   * A throw here never loses the sweep: the prompt just goes out bare.
   * It may answer ASYNCHRONOUSLY (the learner builds the day's
   * outcomes packet here) and with a `curation` section beside the lines —
   * waited for at most `dayContextTimeoutMs`, after which the sweep goes out
   * without it. */
  dayContext?: (date: string) => string | EodDayContext | Promise<string | EodDayContext>;
  /** How long the sweep waits for `dayContext` (default 90 s). */
  dayContextTimeoutMs?: number;
  /** `dayContext` threw, rejected or missed `dayContextTimeoutMs`: the sweep
   * goes out without it; this says why (the error, or the timeout). */
  onContextMissing?: (date: string, why: unknown) => void;
  /** The `## Outcomes to curate` section for a sweep whose
   * `dayContext` brought no curation — no learner, a packet that failed, or a
   * context that did not answer in time. The seed starts §1 from
   * that section, so with this set it is never silently absent
   * (`renderNoPacketSection` in wire.ts). A throw costs the section, never
   * the sweep. */
  noCuration?: (date: string) => string;
  /** The memory layout the curator writes into (`MEMORY_LAYOUT_NOTE`),
   * rendered after the seed in its own section. */
  memoryLayout?: string;
  /** The `## Delivering the digest` section for a day
   * (`renderDigestDeliverySection` in production): how §4's digest reaches
   * the daemon from wherever the sweep runs. A throw costs the section,
   * never the sweep. */
  digestDelivery?: (date: string) => string;
  /** The `## Handing over an improvement PR` section
   * (`renderImprovementHandoffSection` in production): how §3's branch,
   * prepared in the sweep's own scratch worktree, reaches the daemon's clone. */
  improvementHandoff?: string;
  /** Deploy-window drain: when this returns true at fire time the sweep is
   * DEFERRED, never skipped:
   * `onHeld` fires, the day joins the `deferred` set, and it fires once this
   * returns false again — checked every `deferPollMs`, and across a restart
   * when `deferred` persists the set. A throwing probe counts as "not held":
   * a broken check must not silently eat the sweep. */
  shouldHold?: () => boolean;
  /** True while an earlier sweep is still being worked — wire.ts: the
   * pinned-area watch window is open. A day whose fire comes up
   * then is deferred behind it like a drained one, so two sweeps never run
   * at once: the curator works one day at a time, and the watch judges each
   * day's window on that day's work. A throwing probe counts as "not in
   * flight". */
  sweepInFlight?: () => boolean;
  /** A day was deferred: `draining` (the drain), or `sweep_in_flight` (an
   * earlier day's sweep is still open or still retrying its inject). */
  onHeld?: (date: string, why: EodHoldReason) => void;
  /** Where the owed days — deferred, or firing and not yet settled — survive
   * a restart (wire.ts: state.db). Without it they live as long as this
   * timer. `lastOwed` is the newest day the store ever held: every day whose
   * hour a running timer reached is owed first, so a boot finding the last
   * passed hour's day newer than it knows that no daemon was running at that
   * hour (a restart spanning it) and owes the day. Without `lastOwed`, or
   * when it answers null (no day was ever owed), a boot owes nothing. */
  deferred?: { load(): string[]; save(dates: string[]): void; lastOwed?(): string | null };
  /** A boot owed the last passed hour's day because no daemon was running
   * at that hour; it fires like a deferred day. */
  onMissed?: (date: string) => void;
  /** `deferred` threw: on `load` (`dates` null — what was owed is unknown) or
   * on `save` (the set it was writing). Scheduling carries on in memory; only
   * a restart could lose or repeat those days. */
  onDeferredStoreFailed?: (op: "load" | "save", dates: string[] | null, err: unknown) => void;
  /** How often a deferred sweep re-checks the drain. */
  deferPollMs?: number;
  /** Called when an owed day fires from the set — deferred, or loaded at boot
   * after a restart interrupted its fire — before its injection. */
  onDeferredFire?: (date: string) => void;
  /** Writes the day's sweep as one companion-inbox item (class `eod`, id
   * `eod-<date>`). `date` is the day the prompt sweeps — a deferred day's, not
   * today's — so a wrapper (the pin watch) can name the window after the day it
   * watches. Delivered once the item is on disk: the companion picks it up
   * whenever it is next running, so the sweep runs late, never not at all. */
  writeInbox: (message: string, date: string) => Promise<void>;
  /** The waits before each RETRY of a failed inbox write — its
   * length is the retry count. Defaults to `EOD_DEFAULTS.retryBackoffMs`. */
  retryBackoffMs?: readonly number[];
  /** Every attempt failed: the day's sweep did not reach the inbox.
   * wire.ts raises the `eod_inject_failed` wake. */
  onInjectFailed?: (date: string, err: unknown, attempts: number) => void;
  now?: () => Date;
  setTimer?: (cb: () => void, ms: number) => TimerHandle;
  clearTimer?: (handle: TimerHandle) => void;
  /** Called after a successful inbox write, with the local date that fired. */
  onFire?: (date: string) => void;
  /** Every failed attempt, retried or not. */
  onError?: (err: unknown) => void;
}

export const EOD_DEFAULTS = Object.freeze({
  /** A deferred sweep looks for the drain to lift this often. */
  deferPollMs: 60_000,
  /** Three retries of a failed injection: after 1, 5 and 15 minutes. */
  retryBackoffMs: Object.freeze([60_000, 300_000, 900_000]),
  /** How long a fire waits for its day context (the learner builds the
   * outcomes packet there, a mine and a memory read included). */
  dayContextTimeoutMs: 90_000,
});

export interface EodTimer {
  /** The instant the currently-armed timer is aiming at. */
  nextFire(): Date;
  /** The days still owed a sweep: deferred, or firing and not yet settled. */
  deferredDates(): string[];
  stop(): void;
}

/** Read the seeded prompt file (never rewritten by us). */
export function promptReader(path: string): () => string {
  return () => readFileSync(path, "utf8");
}

/** Run an observer callback; a throw from it is swallowed — it must never
 * turn into a lost or a doubled sweep. */
function safely(fn: () => void): void {
  try {
    fn();
  } catch {
    // an observer's problem, not the sweep's
  }
}

/**
 * Arm the daily EOD injection: at each fire, render prompts/eod-sweep.md with
 * the zone-local date and write it to the companion inbox, then reschedule.
 * Long waits are chunked around the 2^31-1 ms setTimeout ceiling.
 *
 * Two guarantees ride on top. A drain DEFERS the day rather than
 * skipping it: the date joins a persisted set and fires, oldest first and
 * one at a time, once the drain lifts — a deploy-window drain is usually
 * followed by a restart, which is why the set is persisted. "One at a time"
 * means one SWEEP at a time, not one inject: a day never fires while another
 * fire is in flight or `sweepInFlight` says the last sweep is still being
 * worked, and a day whose hour comes up then is deferred behind it. And an injection
 * that fails is retried (`retryBackoffMs`) before `onInjectFailed` says the
 * day's curation did not happen; every firing day — its own hour's or a
 * deferred one — sits in the persisted set until its fire has finished, so a
 * restart mid-retry fires it again rather than never. And a restart spanning
 * the hour (no daemon running when it came) owes that day at the next boot
 * (`deferred.lastOwed`), so it fires late rather than never.
 */
export function startEodTimer(deps: EodTimerDeps): EodTimer {
  const now = deps.now ?? (() => new Date());
  const setT = deps.setTimer ?? ((cb, ms) => setTimeout(cb, ms));
  const clearT = deps.clearTimer ?? ((h) => clearTimeout(h as ReturnType<typeof setTimeout>));
  const backoff = deps.retryBackoffMs ?? EOD_DEFAULTS.retryBackoffMs;
  const deferPollMs = Math.max(1, deps.deferPollMs ?? EOD_DEFAULTS.deferPollMs);

  let target = nextEodFire(now(), deps.timeHHMM, deps.timeZone);
  let handle: TimerHandle | null = null;
  let pollHandle: TimerHandle | null = null;
  /** Pending retry waits: stop() cancels the timer AND releases the waiter,
   * so a fire in its backoff ends ("stopped") instead of hanging forever. */
  const waits = new Map<TimerHandle, () => void>();
  let stopped = false;
  let deferred: string[] = [];
  try {
    deferred = [...new Set(deps.deferred?.load() ?? [])].sort();
  } catch (err) {
    deferred = [];
    safely(() => deps.onDeferredStoreFailed?.("load", null, err));
  }
  /** A fire (the day's own, or a deferred one) is in flight — injecting or
   * waiting out a retry. One at a time. */
  let firing = false;

  const persist = (): void => {
    try {
      deps.deferred?.save(deferred);
    } catch (err) {
      // The in-memory set still fires it; only a restart could lose it.
      safely(() => deps.onDeferredStoreFailed?.("save", [...deferred], err));
    }
  };

  /** The day is owed until its fire settles. */
  const owe = (date: string): void => {
    if (deferred.includes(date)) return;
    deferred = [...deferred, date].sort();
    persist();
  };

  /** A fire finished: a settled day leaves the owed set and the next owed day
   * may fire. Stopped before it settled (a shutdown during the retries), it
   * stays in the persisted set, so the next boot fires it again. */
  const settle = (date: string, outcome: "delivered" | "failed" | "stopped"): void => {
    firing = false;
    if (outcome === "stopped") return;
    deferred = deferred.filter((d) => d !== date);
    persist();
    armPoll();
  };

  const held = (): boolean => {
    try {
      return deps.shouldHold?.() === true;
    } catch {
      return false;
    }
  };

  /** Another sweep is still running: ours, or the one the watch window is
   * open for. */
  const busy = (): boolean => {
    if (firing) return true;
    try {
      return deps.sweepInFlight?.() === true;
    } catch {
      return false;
    }
  };

  const arm = (): void => {
    if (stopped) return;
    const delay = Math.max(0, target.getTime() - now().getTime());
    handle = setT(tick, Math.min(delay, MAX_TIMEOUT_MS));
  };

  const wait = (ms: number): Promise<void> =>
    new Promise((resolve) => {
      const h = setT(() => {
        waits.delete(h);
        resolve();
      }, ms);
      waits.set(h, resolve);
    });

  /** Render and inject one day's sweep, retrying a failed injection.
   * `stopped` — the timer was stopped before the day was settled either way. */
  const fire = async (date: string): Promise<"delivered" | "failed" | "stopped"> => {
    // Context is best-effort and bounded; the sweep itself must still fire.
    const context = withCurationFallback(
      await resolveDayContext(
        deps.dayContext,
        date,
        deps.dayContextTimeoutMs ?? EOD_DEFAULTS.dayContextTimeoutMs,
        deps.onContextMissing,
      ),
      deps.noCuration,
      date,
    );
    let delivery: string | undefined;
    try {
      delivery = deps.digestDelivery?.(date);
    } catch {
      delivery = undefined;
    }
    let lastErr: unknown = null;
    for (let attempt = 0; attempt <= backoff.length; attempt += 1) {
      if (stopped) return "stopped";
      try {
        await deps.writeInbox(
          renderEodPrompt(
            deps.readPrompt(),
            date,
            context.lines,
            deps.identity,
            deps.memoryLayout,
            context.curation,
            delivery,
            deps.improvementHandoff,
          ),
          date,
        );
      } catch (err) {
        lastErr = err;
        safely(() => deps.onError?.(err));
        if (attempt < backoff.length) await wait(backoff[attempt]!);
        continue;
      }
      // Outside the try: a throwing observer must not read as a failed
      // injection and re-inject a sweep that was delivered.
      safely(() => deps.onFire?.(date));
      return "delivered";
    }
    if (stopped) return "stopped";
    safely(() => deps.onInjectFailed?.(date, lastErr, backoff.length + 1));
    return "failed";
  };

  /** `fire`, total. Its context, render and inject steps already catch their
   * own failures; should anything still reject, the day settles as failed —
   * reported like an exhausted inject, with no attempt counted — rather than
   * leaving `firing` set and every later sweep deferred behind it. */
  const fireSettled = (date: string): Promise<"delivered" | "failed" | "stopped"> =>
    fire(date).catch((err: unknown) => {
      safely(() => deps.onInjectFailed?.(date, err, 0));
      return "failed" as const;
    });

  const armPoll = (): void => {
    if (stopped || pollHandle !== null || deferred.length === 0) return;
    pollHandle = setT(poll, deferPollMs);
  };

  /** A deferred day fires once the drain has lifted — oldest first, one at
   * a time, never while another sweep is in flight; it leaves the set only
   * when its fire has finished. */
  const poll = (): void => {
    pollHandle = null;
    if (stopped || deferred.length === 0) return;
    if (busy() || held()) {
      armPoll();
      return;
    }
    const date = deferred[0]!;
    firing = true;
    safely(() => deps.onDeferredFire?.(date));
    void fireSettled(date).then((outcome) => settle(date, outcome));
  };

  // Move the target to the next daily fire and arm the wait for it.
  const advance = (): void => {
    target = nextEodFire(now(), deps.timeHHMM, deps.timeZone);
    arm();
  };

  const tick = (): void => {
    if (stopped) return;
    if (now().getTime() < target.getTime()) {
      arm(); // chunked wait — not yet due
      return;
    }
    const date = zoneDateString(target, deps.timeZone);
    const why: EodHoldReason | null = held() ? "draining" : busy() ? "sweep_in_flight" : null;
    if (why !== null) {
      owe(date);
      safely(() => deps.onHeld?.(date, why));
      armPoll();
      advance();
      return;
    }
    // The day is OWED until its fire settles: it rides the persisted set
    // with the deferred days, so a restart while its context is built or its
    // inject retries fires it again rather than never.
    owe(date);
    if (deferred[0] !== date) {
      // An older day is still owed: oldest first, so it fires now and this
      // day is deferred behind its sweep.
      if (pollHandle !== null) clearT(pollHandle);
      poll();
      safely(() => deps.onHeld?.(date, "sweep_in_flight"));
      advance();
      return;
    }
    firing = true;
    advance();
    void fireSettled(date).then((outcome) => settle(date, outcome));
  };

  /** The day whose hour passed while no timer ran: the last passed hour's
   * day, when it is newer than every day ever owed. Only that one day,
   * never a backlog of a long outage. */
  const catchUp = (): void => {
    let last: string | null;
    try {
      if (!deps.deferred?.lastOwed) return;
      last = deps.deferred.lastOwed();
    } catch (err) {
      safely(() => deps.onDeferredStoreFailed?.("load", null, err));
      return;
    }
    if (last === null) return;
    const missed = zoneDateString(
      previousEodFire(now(), deps.timeHHMM, deps.timeZone),
      deps.timeZone,
    );
    if (missed <= last || deferred.includes(missed)) return;
    owe(missed);
    safely(() => deps.onMissed?.(missed));
  };

  arm();
  catchUp();
  // A day a drain deferred before a restart still fires once it lifts.
  armPoll();
  return {
    nextFire: () => target,
    deferredDates: () => [...deferred],
    stop: () => {
      stopped = true;
      if (handle !== null) clearT(handle);
      if (pollHandle !== null) clearT(pollHandle);
      for (const [h, release] of waits) {
        clearT(h);
        release();
      }
      waits.clear();
    },
  };
}
