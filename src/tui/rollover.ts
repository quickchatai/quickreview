// Daily rollover — a fresh companion conversation per ops day, with the five
// carry items handed over as the first message.
//
// Rollover fires on the first TUI start of a new day
// (ops timezone), never mid-use; the sequence is the rotateOverseer pattern from
// src/sessions.ts — archive the run date-stamped, kill the tmux session,
// respawn — and the opening context carries: yesterday's EOD digest, the
// compacted summary of yesterday's conversation, yesterday's conversation
// tail, unresolved alerts, and the live board snapshot (plus the alert knobs
// in force, so the companion's tiering matches the config it is judged by).
//
// Everything the container owns goes through the DockerRunner seam (the pihome
// volume is only reachable via `docker exec`); everything the host owns is a
// plain path, so the tests need neither docker nor pi.
//
// The day-open text is delivered as an inject file, not a pi CLI flag:
// `extensions/inject-bridge.ts` drains its directory on `session_start`
// (VERIFY-ON-PIN: the drain-then-watch behaviour depends only on our own code,
// but `pi.sendUserMessage` and the `session_start` event name are pi's), so
// writing the file before spawning pi is race-free. The alternative — a pi CLI
// initial-message flag — is undocumented for 0.84.1; if one turns up it is a
// drop-in replacement for writeDayOpen().
import { stripModelDocs } from "@quickchatai/pi-quickreview/src/promptdoc.js";
import { spendText } from "@quickchatai/pi-quickreview/src/pricing.js";
import { isNoTmuxServer } from "../tmux.js";
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import type { CompanionConfig } from "../config.js";
import { zoneDateString } from "../eod.js";
import { splitInjectMarker } from "../session-bridge.js";
import type { StatusSnapshot } from "../state.js";
import { parseAlert, readPolicyState } from "./alerts.js";
import {
  CONTAINER,
  DAY_OPEN_SUFFIX,
  companionSessionDir,
  dockerFailureLine as execReason,
  type DockerRunner,
} from "./companion.js";

/** What a lookup of the previous conversation found. `none` (the volume holds
 * no conversation) and `unreadable` (the exec never answered) are separate
 * answers. */
export type SessionFileLookup =
  { state: "found"; file: string } | { state: "none" } | { state: "unreadable"; reason: string };

/** Likewise for the conversation's contents: an empty conversation and one we
 * could not fetch are different facts. `partial`: the conversation is longer
 * than the bounded read, so `text` is its tail and its opening was not read. */
export type ConversationRead =
  { state: "read"; text: string; partial: boolean } | { state: "unreadable"; reason: string };

function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Bounds for the compacted summary and the raw tail — the opening message is
 * a briefing, not a transcript. */
export const SUMMARY_MAX_CHARS = 4000;
export const TAIL_MAX_CHARS = 2000;
export const TURN_MAX_CHARS = 400;
export const HEAD_TURNS = 6;
export const TAIL_TURNS = 12;
/** How much of yesterday's conversation file is read: its last this-many
 * bytes. A longer file is read in part, and the summary says so. */
export const CONVERSATION_READ_BYTES = 400_000;

// ---- the last-open date -----------------------------------------------------

export interface RolloverState {
  /** Ops-timezone calendar date of the conversation currently on the volume. */
  last_open_date: string;
  /** Bookkeeping only — when the state file was last written. */
  updated_at: string;
  /** Date-stamped archive of the run that was rotated out most recently. */
  last_archive?: string;
  /** Ops-timezone date the first-run interview was delivered. Present
   * ⇒ the interview fired once and never fires again; resuming an abandoned
   * interview is a conversation with the companion, not a re-delivery. */
  first_run_interviewed?: string;
  /** Ops-timezone date a due first-run interview could not be delivered (its
   * template unreadable). Present ⇒ the interview is still owed, whatever
   * else the state says; cleared by the delivery. */
  first_run_owed?: string;
}

/** What a read of the rollover state found. `absent` is a fresh installation;
 * `unreadable` is one whose day we cannot know. */
export type RolloverStateRead =
  | { state: "state"; value: RolloverState }
  | { state: "absent" }
  | { state: "unreadable"; reason: string };

/**
 * The rollover state, with "there is no state" and "the state is unreadable"
 * kept apart.
 *
 * This is the read that gates the rollover itself, so collapsing it defeats
 * it: an unparseable `rollover.json` read as absent would look exactly like a
 * fresh installation, `decideRollover` would say `first-run`, and the run
 * would record today's date over it and never retry. Worse,
 * `interviewDue(marker, undefined)` is true, so a torn state file could
 * re-fire the first-run interview at a months-old install.
 *
 * A structurally invalid payload (no usable `last_open_date`) is unreadable,
 * not absent — the file is there, we simply cannot understand it.
 */
export function readRolloverStateFile(path: string): RolloverStateRead {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code === "ENOENT") return { state: "absent" };
    return { state: "unreadable", reason: code ?? errText(err) };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    return { state: "unreadable", reason: errText(err) };
  }
  // `null`, a number, an array: valid JSON, still not a state row. Without
  // this the property read below throws past the catch above.
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return { state: "unreadable", reason: "not a JSON object" };
  }
  const raw = parsed as Partial<RolloverState>;
  if (typeof raw.last_open_date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(raw.last_open_date)) {
    return { state: "unreadable", reason: "no usable last_open_date" };
  }
  return {
    state: "state",
    value: {
      last_open_date: raw.last_open_date,
      updated_at: String(raw.updated_at ?? ""),
      last_archive: raw.last_archive,
      ...(typeof raw.first_run_interviewed === "string"
        ? { first_run_interviewed: raw.first_run_interviewed }
        : {}),
      ...(typeof raw.first_run_owed === "string" ? { first_run_owed: raw.first_run_owed } : {}),
    },
  };
}

/** Absent or unreadable ⇒ undefined. For read-back and display only: anything
 * that decides from the state must use `readRolloverStateFile` — see there. */
export function readRolloverState(path: string): RolloverState | undefined {
  const r = readRolloverStateFile(path);
  return r.state === "state" ? r.value : undefined;
}

export function writeRolloverState(path: string, state: RolloverState): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`);
  renameSync(tmp, path);
}

/**
 * Today's calendar date in the operations timezone (`cfg.ops.timezone`;
 * the TUI threads it through — the UTC default only covers callers
 * with no config in hand). `QCR_FAKE_TODAY=YYYY-MM-DD` overrides it — the
 * only way to exercise a rollover without waiting for midnight (the smoke
 * script uses exactly this).
 */
export function todayDate(
  now: Date,
  env: NodeJS.ProcessEnv = process.env,
  timeZone: string = "UTC",
): string {
  const fake = env.QCR_FAKE_TODAY?.trim();
  if (fake && /^\d{4}-\d{2}-\d{2}$/.test(fake)) return fake;
  return zoneDateString(now, timeZone);
}

export type RolloverVerdict =
  /** No recorded day yet — record today and leave the conversation alone. */
  | { kind: "first-run"; today: string }
  | { kind: "same-day"; today: string }
  | { kind: "rollover"; today: string; previous: string }
  /** The state file exists and could not be read, so we do not know which of
   * the three this is. Nothing is decided, nothing is recorded. */
  | { kind: "unknown"; today: string; reason: string };

/**
 * Pure decision: string compare is correct for ISO dates, and a clock that
 * went backwards (previous > today) is treated as same-day, never a rotate.
 *
 * It takes the read, not a `RolloverState | undefined`, on purpose: handed the
 * collapsed value it cannot tell a fresh installation from a torn state file,
 * and those two want opposite behaviour (record today vs. touch nothing).
 */
export function decideRollover(today: string, read: RolloverStateRead): RolloverVerdict {
  if (read.state === "unreadable") return { kind: "unknown", today, reason: read.reason };
  if (read.state === "absent") return { kind: "first-run", today };
  if (read.value.last_open_date >= today) return { kind: "same-day", today };
  return { kind: "rollover", today, previous: read.value.last_open_date };
}

// ---- yesterday's conversation ----------------------------------------------

export interface Turn {
  role: "user" | "assistant";
  text: string;
  /** A wake the inject bridge delivered (the day-open, an alert, a TUI ask):
   * pi records it in the user role, but nobody typed it. */
  automated?: true;
}

/**
 * Extract the user/assistant text turns from a pi session .jsonl.
 *
 * VERIFY-ON-PIN: the on-disk session-file schema is not documented for 0.84.1.
 * Three shapes are accepted (`{role,content}`, `{type:"message",message:{…}}`,
 * `{entry:{role,content}}`) and content may be a string or an array of
 * `{type:"text",text}` parts. An unrecognised line is skipped, so a schema
 * drift degrades the summary rather than breaking the rollover.
 *
 * A user-role turn carrying the inject bridge's marker is `automated`: the
 * bridge delivers every wake through pi's user role, so the role alone would
 * attribute the day-open, alerts and the TUI's asks to the owner. The marker
 * itself is plumbing and is dropped from the text.
 */
export function parseConversation(jsonl: string): Turn[] {
  const turns: Turn[] = [];
  for (const line of jsonl.split("\n")) {
    if (line.trim() === "") continue;
    let obj: unknown;
    try {
      obj = JSON.parse(line);
    } catch {
      continue;
    }
    const node = unwrap(obj);
    if (!node) continue;
    const role = node.role;
    if (role !== "user" && role !== "assistant") continue;
    const raw = contentText(node.content);
    const { text: body, injected } =
      role === "user" ? splitInjectMarker(raw) : { text: raw, injected: false };
    const text = body.trim();
    if (text === "") continue;
    turns.push(injected ? { role, text, automated: true } : { role, text });
  }
  return turns;
}

function unwrap(obj: unknown): { role?: unknown; content?: unknown } | undefined {
  if (typeof obj !== "object" || obj === null || Array.isArray(obj)) return undefined;
  const v = obj as Record<string, unknown>;
  for (const inner of [v, v.message, v.entry]) {
    if (typeof inner === "object" && inner !== null && !Array.isArray(inner)) {
      const cand = inner as Record<string, unknown>;
      if (typeof cand.role === "string") return cand;
    }
  }
  return undefined;
}

function contentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const part of content) {
    if (typeof part === "string") parts.push(part);
    else if (typeof part === "object" && part !== null) {
      const p = part as Record<string, unknown>;
      if (typeof p.text === "string") parts.push(p.text);
    }
  }
  return parts.join("\n");
}

function oneLine(text: string, max = TURN_MAX_CHARS): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length <= max ? flat : `${flat.slice(0, max - 1)}…`;
}

/** The user-turn role label: the configured owner name, or the
 * neutral role when none is configured. */
function ownerLabel(ownerName?: string): string {
  return ownerName?.trim() || "the operator";
}

/** Who a turn is from: the owner, the companion ("you"), or a delivered wake. */
function speaker(t: Turn, ownerName?: string): string {
  if (t.automated) return "automated";
  return t.role === "user" ? ownerLabel(ownerName) : "you";
}

/** Renders turns in chronological order within a character budget. `keep`
 * says which end survives when the budget runs out: an opening keeps its
 * oldest turns, an ending its newest. */
function renderTurns(
  turns: Turn[],
  budget: number,
  ownerName?: string,
  keep: "oldest" | "newest" = "oldest",
): string {
  const ordered = keep === "oldest" ? turns : [...turns].reverse();
  const lines: string[] = [];
  let used = 0;
  for (const t of ordered) {
    const line = `- **${speaker(t, ownerName)}**: ${oneLine(t.text)}`;
    if (used + line.length > budget) break;
    lines.push(line);
    used += line.length + 1;
  }
  if (keep === "newest") lines.reverse();
  return lines.join("\n");
}

/**
 * Deterministic compaction — no LLM in this path (the daemon's rule applies to
 * the TUI too). Head + tail sectioning with a hard character budget: the
 * opening of the day tells the companion how yesterday started, how it ended,
 * and how much it is not being shown.
 *
 * `partial`: the turns are the tail of a conversation longer than the
 * bounded read. Their first turns are then not how the day opened, nor is
 * their count the day's, and the summary says so instead of claiming either.
 */
export function compactConversation(
  turns: Turn[],
  budget: number = SUMMARY_MAX_CHARS,
  ownerName?: string,
  partial = false,
): string {
  if (turns.length === 0) return "";
  const head = turns.slice(0, HEAD_TURNS);
  const tail =
    turns.length > HEAD_TURNS ? turns.slice(Math.max(HEAD_TURNS, turns.length - TAIL_TURNS)) : [];
  const skipped = turns.length - head.length - tail.length;
  const half = Math.floor((budget - 200) / 2);
  const automated = turns.filter((t) => t.automated).length;
  const who =
    `${turns.filter((t) => t.role === "user" && !t.automated).length} from ${ownerLabel(ownerName)}` +
    (automated > 0 ? `, ${automated} automated` : "");
  const sections = [
    partial
      ? `Yesterday (only its last ${CONVERSATION_READ_BYTES / 1000} KB could be read — how it opened is not shown): ${turns.length} turns read (${who}).`
      : `Yesterday: ${turns.length} turns (${who}).`,
  ];
  sections.push(
    `**${partial ? "Earliest turns read" : "How it opened"}**\n${renderTurns(head, half, ownerName)}`,
  );
  if (skipped > 0) sections.push(`…${skipped} turn${skipped === 1 ? "" : "s"} elided…`);
  if (tail.length > 0)
    sections.push(`**How it ended**\n${renderTurns(tail, half, ownerName, "newest")}`);
  const out = sections.join("\n\n");
  return out.length <= budget ? out : `${out.slice(0, budget - 1)}…`;
}

/** The raw last few turns, verbatim-ish and bounded — the carry item that is
 * deliberately not summarised. */
export function conversationTail(turns: Turn[], budget: number = TAIL_MAX_CHARS): string {
  if (turns.length === 0) return "";
  return renderTurns(turns.slice(-6), budget, undefined, "newest");
}

// ---- the other carry items --------------------------------------------------

export function readSnapshot(feedDir: string): StatusSnapshot | undefined {
  try {
    return JSON.parse(readFileSync(join(feedDir, "snapshot.json"), "utf8")) as StatusSnapshot;
  } catch {
    return undefined;
  }
}

/** The newer of two snapshots by `written_at`, either of which may be
 * missing; a stamp that does not parse loses to one that does. */
export function freshestSnapshot(
  a: StatusSnapshot | undefined,
  b: StatusSnapshot | undefined,
): StatusSnapshot | undefined {
  if (!a) return b;
  if (!b) return a;
  const ta = Date.parse(a.written_at);
  const tb = Date.parse(b.written_at);
  if (!Number.isFinite(tb)) return a;
  if (!Number.isFinite(ta)) return b;
  return tb > ta ? b : a;
}

/**
 * One paragraph of board state: counts by state, rounds, mode, spend.
 *
 * `day`: the ops day the reader takes as "now". A snapshot written on any
 * other ops day (or at a time that does not parse) is not the board now, and
 * its `today_spend_usd` is its own day's: it is labelled stale and its day's
 * spend carries that day's date, never "today".
 */
export function snapshotSummary(
  snap: StatusSnapshot | undefined,
  day?: { today: string; timeZone: string },
): string {
  if (!snap) return "";
  const written = Date.parse(snap.written_at);
  const writtenDay = Number.isFinite(written)
    ? zoneDateString(new Date(written), day?.timeZone ?? "UTC")
    : undefined;
  const stale = day !== undefined && writtenDay !== day.today;
  const dayWord = !stale ? "today" : writtenDay ? `on ${writtenDay}` : "on an unknown day";
  const byState = new Map<string, number>();
  for (const p of snap.prs) byState.set(p.state, (byState.get(p.state) ?? 0) + 1);
  const states = [...byState.entries()]
    .sort((a, b) => (a[0] < b[0] ? -1 : 1))
    .map(([s, n]) => `${n} ${s}`);
  const lines = [
    `${snap.prs.length} tracked PR${snap.prs.length === 1 ? "" : "s"}${states.length > 0 ? ` (${states.join(", ")})` : ""}; ` +
      `${snap.running_rounds} round${snap.running_rounds === 1 ? "" : "s"} running; mode ${snap.dry_run ? "dry-run" : "LIVE"}; ` +
      // Each sum with the rounds it could not count beside it, never as $0.
      `spend ${spendText(snap.total_spend_usd, snap.total_unknown_spend_rounds)} total${snap.today_spend_usd !== undefined ? ` / ${spendText(snap.today_spend_usd, snap.today_unknown_spend_rounds)} ${dayWord}` : ""}.`,
    `Snapshot written ${snap.written_at}.`,
  ];
  if (stale)
    lines.unshift(
      `STALE — the newest board snapshot is from ${writtenDay ?? "an unknown time"}, not today (${day.today}): the board right now is unknown.`,
    );
  const notable = snap.prs
    .filter((p) => p.state !== "closed")
    .slice(0, 8)
    .map(
      (p) =>
        `- #${p.number} ${p.state}${p.last_verdict ? ` (${p.last_verdict})` : ""}${p.paused ? " [paused]" : ""} — ${oneLine(p.title ?? "", 70)}`,
    );
  return [...lines, ...notable].join("\n");
}

/** Digest headline: the feed snapshot carries the daemon's own copy; a local
 * digest/ dir is the offline fallback. Neither → degraded to "—". */
export function digestLine(snap: StatusSnapshot | undefined, localHeadline?: string): string {
  return (snap?.digest_headline ?? "").trim() || (localHeadline ?? "").trim();
}

/**
 * Alerts that are still open at the moment of rollover: anything sitting
 * unconsumed in the alerts dir, plus every `alert`-tier cause the policy state
 * saw on a previous day (a cause that fired yesterday evening and was never
 * spoken to is exactly the thing a fresh conversation would otherwise forget).
 */
export function openAlerts(alertsDir: string, policyStatePath: string, today: string): string {
  const lines: string[] = [];
  if (existsSync(alertsDir)) {
    for (const f of readdirSync(alertsDir)
      .filter((n) => n.endsWith(".json") && !n.startsWith("."))
      .sort()) {
      let parsed;
      try {
        parsed = parseAlert(readFileSync(join(alertsDir, f), "utf8"), f);
      } catch {
        continue;
      }
      if (parsed.ok)
        lines.push(
          `- [${parsed.alert.tier}] ${parsed.alert.title}${parsed.alert.pr !== null ? ` (PR #${parsed.alert.pr})` : ""} — cause \`${parsed.alert.cause}\` (unread)`,
        );
      else lines.push(`- [malformed] ${f}: ${parsed.error}`);
    }
  }
  const policy = readPolicyState(policyStatePath);
  if (policy && policy.day !== today) {
    for (const [cause, mem] of Object.entries(policy.causes)) {
      if (mem.lastTier !== "alert") continue;
      // The day's folds; a state file that predates `folded` has only its
      // last window's.
      const folded = mem.folded ?? mem.folds;
      lines.push(
        `- [alert] cause \`${cause}\` last raised ${policy.day}${folded > 0 ? ` (+${folded} folded repeats)` : ""} — carried over`,
      );
    }
  }
  return lines.join("\n");
}

/** The knobs the companion's tiering is judged against, verbatim from config. */
export function alertKnobs(cfg: CompanionConfig): string {
  return [
    `- overdue grace: ${cfg.overdue_grace_min} min`,
    `- stale daemon: ${cfg.stale_alert_s} s`,
    `- awaiting age: ${cfg.awaiting_age_h} h`,
    `- per-cause cooldown: ${cfg.cooldown_min} min`,
  ].join("\n");
}

// ---- the day-open message ---------------------------------------------------

export interface DayOpenSources {
  date: string;
  /** The ops timezone `date` is a calendar date in (`[ops] timezone`). */
  timezone: string;
  digest: string;
  yesterday_summary: string;
  yesterday_tail: string;
  open_alerts: string;
  snapshot_summary: string;
  alert_knobs: string;
}

const PLACEHOLDERS: Array<keyof DayOpenSources> = [
  "date",
  "timezone",
  "digest",
  "yesterday_summary",
  "yesterday_tail",
  "open_alerts",
  "snapshot_summary",
  "alert_knobs",
];

/** Fill a companion template: the model docs stripped, each `{{key}}` in
 * `keys` replaced by its trimmed source, and an empty source rendered as `—`
 * — a missing item is stated, never silent.
 *
 * One pass over the template, with a replacer function: the sources are
 * yesterday's conversation and other carried text, so an inserted value is
 * never scanned again (a `{{key}}` it quotes stays literal) and never read
 * as a replacement pattern (`$&`, `$$` stay as written). */
function renderTemplate<K extends string>(
  template: string,
  keys: readonly K[],
  sources: Partial<Record<K, string>>,
): string {
  const known = new Set<string>(keys);
  return stripModelDocs(template).replace(/\{\{(\w+)\}\}/g, (whole, key: string) => {
    if (!known.has(key)) return whole;
    const value = (sources[key as K] ?? "").trim();
    return value === "" ? "—" : value;
  });
}

/** Fill prompts/companion-day-open.md. An empty source renders as `—`, per the
 * template's own header — a missing carry item is stated, never silent. */
export function renderDayOpen(template: string, sources: DayOpenSources): string {
  return renderTemplate(template, PLACEHOLDERS, sources);
}

/** The inject file the bridge will deliver as the first user message. */
export function dayOpenFileName(date: string): string {
  // The suffix is how the companion's spawn knows the day rolled
  // (CompanionLifecycle.dayOpenPending): a waiting day-open opens a NEW
  // conversation, everything else resumes the saved one.
  return `${date}${DAY_OPEN_SUFFIX}`;
}

// ---- first-run interview ----------------------------------------------------

/** The onboarding wizard's marker contract: `state/companion/
 * first-run.json` with a `completed_at` ISO stamp, written when onboarding
 * finished. Malformed/absent → undefined, never a throw. */
export interface FirstRunMarker {
  completed_at: string;
}

export function readFirstRunMarker(path: string): FirstRunMarker | undefined {
  try {
    const raw = JSON.parse(readFileSync(path, "utf8")) as Partial<FirstRunMarker>;
    if (typeof raw.completed_at !== "string" || raw.completed_at.trim() === "") return undefined;
    return { completed_at: raw.completed_at };
  } catch {
    return undefined;
  }
}

/**
 * Should the first-run interview fire on this start? Pure decision:
 *
 *   * a delivered interview never fires again (the state records it);
 *   * no rollover state has ever existed ⇒ first run, interview due — the
 *     fallback that makes the feature work before/without the wizard;
 *   * an interview found due but not delivered stays due (`first_run_owed`);
 *   * otherwise the wizard's marker decides — its presence on an installation
 *     whose state carries no interview means onboarding finished and the
 *     greeting is owed.
 *
 * An existing installation (state present, no marker, nothing owed) never
 * gets one.
 */
export function interviewDue(
  marker: FirstRunMarker | undefined,
  state: RolloverState | undefined,
): boolean {
  if (state?.first_run_interviewed) return false;
  if (state === undefined) return true;
  if (state.first_run_owed) return true;
  return marker !== undefined;
}

export interface FirstRunSources {
  date: string;
  /** Owner label, already defaulted — never empty. */
  owner: string;
  snapshot_summary: string;
}

const FIRST_RUN_PLACEHOLDERS: Array<keyof FirstRunSources> = ["date", "owner", "snapshot_summary"];

/** Fill prompts/companion-first-run.md — same `—`-for-empty discipline as the
 * day-open (the owner label is pre-defaulted, so only the snapshot can be empty). */
export function renderFirstRun(template: string, sources: FirstRunSources): string {
  return renderTemplate(template, FIRST_RUN_PLACEHOLDERS, sources);
}

export function firstRunFileName(date: string): string {
  return `${date}-first-run.md`;
}

// ---- the sequence -----------------------------------------------------------

/**
 * The in-container listing of the newest conversation in `dir`: its path on
 * stdout, nothing when there is none — exit 0 either way — and a non-zero
 * exit with the cause on stderr when the dir cannot be listed. A dir that is
 * not there is a volume that never held a conversation; one that is there
 * but unreadable is not the same answer, and `ls`'s own status decides, not
 * the status of a `head` after it.
 */
/** `s` as one single-quoted shell word, whatever it holds: the paths below
 * are host paths on the native companion, and a host path may hold an
 * apostrophe. */
function sq(s: string): string {
  return `'${s.replaceAll("'", `'\\''`)}'`;
}

export function newestSessionScript(dir: string): string {
  return (
    `d=${sq(dir)}; [ -e "$d" ] || exit 0; ` +
    `[ -d "$d" ] && [ -r "$d" ] && [ -x "$d" ] || { echo "cannot list $d" >&2; exit 1; }; ` +
    `set -- "$d"/*.jsonl; [ -e "$1" ] || exit 0; ` +
    `out=$(ls -1t -- "$@") || exit 1; printf '%s\n' "$out" | head -1`
  );
}

/** How old a rollover lock is before it counts as a dead start's. The
 * section it guards — a re-read, one `tmux kill-session` (bounded by the
 * docker runner's own timeout), two file writes — takes seconds. */
export const ROLLOVER_LOCK_STALE_MS = 2 * 60_000;

type RolloverLock =
  { state: "taken"; release: () => void } | { state: "held" } | { state: "failed"; reason: string };

/**
 * Take the rollover lock: exclusive-create of `path` (the tracker's edit-lock
 * primitive, as the TUI's filing lock uses it). `held` while another start
 * holds it; a lock older than ROLLOVER_LOCK_STALE_MS is a dead start's,
 * removed and taken. Anything else that stops the create is `failed`.
 */
function takeRolloverLock(path: string): RolloverLock {
  try {
    mkdirSync(dirname(path), { recursive: true });
  } catch (err) {
    return { state: "failed", reason: errText(err) };
  }
  for (let attempt = 0; attempt < 2; attempt++) {
    let fd: number;
    try {
      fd = openSync(path, "wx");
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== "EEXIST") return { state: "failed", reason: code ?? errText(err) };
      let age: number;
      try {
        age = Date.now() - statSync(path).mtimeMs;
      } catch {
        continue; // released between the two calls: try again
      }
      if (age < ROLLOVER_LOCK_STALE_MS) return { state: "held" };
      rmSync(path, { force: true });
      continue;
    }
    try {
      // Who holds it, for a person reading the file; the lock is its existence.
      writeFileSync(fd, `qcr-tui ${process.pid} ${new Date().toISOString()}\n`);
    } catch {
      /* the lock holds without its note */
    } finally {
      closeSync(fd);
    }
    return {
      state: "taken",
      release: () => {
        try {
          rmSync(path, { force: true });
        } catch {
          /* left behind: stale after ROLLOVER_LOCK_STALE_MS */
        }
      },
    };
  }
  return { state: "held" };
}

export interface RolloverOptions {
  /** Host path of the last-open-date state file. */
  statePath: string;
  /** Host path of the persisted alert-policy state (for carried-over causes). */
  policyStatePath: string;
  /** Host path of prompts/companion-day-open.md. */
  templatePath: string;
  /** Host inject dir for the companion session (= <repo>/inject/companion). */
  injectDir: string;
  /** Offline digest headline, when the feed snapshot has none. */
  localDigestHeadline?: () => string | undefined;
  /** `[owner] name` — the user-turn label in the day-open summary.
   * Absent/empty ⇒ "the operator". */
  ownerName?: string;
  /** Host path of prompts/companion-first-run.md. Absent ⇒ the
   * first-run interview machinery is off entirely — back-compat for callers
   * that only want the daily rollover. */
  firstRunTemplatePath?: string;
  /** Host path of the onboarding wizard's marker (`state/companion/
   * first-run.json`). Absent/missing file is fine — the no-state-ever
   * fallback still detects a fresh installation. */
  firstRunMarkerPath?: string;
  /** The companion's own spelling of a path, for what this rollover tells
   * it and the operator: the native companion's container-path → host-path
   * rewrite (`NativeCompanion.hostText`). Absent: the container, whose paths
   * are the ones the messages and the archive already name. */
  hostText?: (text: string) => string;
  /** The freshest snapshot the TUI's own poll holds. The feed's copy is only
   * the fallback: the companion channels that write it are wired after the
   * rollover, so at a rollover it is the previous session's — usually
   * yesterday's. The newer of the two is the board. */
  snapshot?: () => StatusSnapshot | undefined;
  now?: () => Date;
  env?: NodeJS.ProcessEnv;
  timeZone?: string;
}

export interface RolloverReport {
  verdict: RolloverVerdict;
  /** Ordered step log — what actually happened, for the status line and tests. */
  steps: string[];
  /** Where the previous conversation was archived to, as the companion
   * reaches it: the in-container path, or the host path on the native one. */
  archivedTo?: string;
  /** Host path of the day-open inject file, when one was written. */
  dayOpenFile?: string;
  /** The rendered day-open text (tests assert on it; the TUI logs its size). */
  dayOpen?: string;
  /** Host path of the first-run interview inject file, when this
   * start delivered one (at most once per installation). */
  interviewFile?: string;
  /** The rendered interview text. */
  interview?: string;
  /** Set when the verdict was `rollover` but the container could not be read,
   * so the day was deliberately not recorded and nothing was killed or
   * queued. The next start retries the whole sequence. */
  deferred?: string;
  /** Set when another start rolled the day over while this one assembled
   * its context: this start killed and queued nothing — the day is not its. */
  stoodDown?: string;
  /** What went wrong without stopping the rollover (a dated archive that
   * could not be written, with its cause) — for the operator's notice line. */
  warnings?: string[];
}

/**
 * The rollover itself. Call it after the container is up and before
 * spawnPi; it returns a report and, on a rollover, leaves the tmux session
 * killed so the caller's spawnPi() births a fresh conversation that opens on
 * the day-open message.
 */
export class CompanionRollover {
  private readonly now: () => Date;
  private readonly env: NodeJS.ProcessEnv;
  private readonly timeZone: string;

  constructor(
    private readonly cfg: CompanionConfig,
    private readonly docker: DockerRunner,
    private readonly opts: RolloverOptions,
  ) {
    this.now = opts.now ?? (() => new Date());
    this.env = opts.env ?? process.env;
    this.timeZone = opts.timeZone ?? "UTC";
  }

  today(): string {
    return todayDate(this.now(), this.env, this.timeZone);
  }

  /** `text` with the paths as the companion that reads it reaches them. */
  private hostText(text: string): string {
    return this.opts.hostText ? this.opts.hostText(text) : text;
  }

  /** The cross-process lock over a rollover's re-read → kill → record. */
  private lockPath(): string {
    return `${this.opts.statePath}.lock`;
  }

  /** In-container session dir — the one pi is given (`companionSessionDir`). */
  private sessionDir(): string {
    return companionSessionDir(this.cfg.session);
  }

  private archiveDir(date: string): string {
    return `${CONTAINER.piHome}/archive/${this.cfg.session}/${date}`;
  }

  /**
   * The newest conversation file on the pihome volume.
   *
   * Three answers, never two: `found`, `none` (the exec ran and the volume
   * holds no conversation) and `unreadable` (the exec itself failed — an exec
   * immediately after a container recreate can lose that race, see
   * `companion.ts`). Folding the third into the second would archive nothing,
   * compact zero turns and hand the companion "nothing happened yesterday" as
   * its opening context, then record the day so it never retried.
   *
   * The script keeps that line inside the container too: a session dir that
   * is not there (a fresh volume) or holds no conversation is `none`, but one
   * that cannot be listed, or a listing that fails, exits non-zero — the
   * listing's status is its own, never a pipeline tail's.
   */
  async newestSessionFile(): Promise<SessionFileLookup> {
    const res = await this.docker([
      "exec",
      this.cfg.container_name,
      "sh",
      "-c",
      newestSessionScript(this.sessionDir()),
    ]);
    if (!res.ok) return { state: "unreadable", reason: execReason(res) };
    const file = res.stdout.trim();
    return file === "" ? { state: "none" } : { state: "found", file };
  }

  /** Archive it date-stamped (rotateOverseer pattern): the copy's
   * in-container path, or why the copy failed. Copy, never move: if anything
   * below fails, the original conversation is still where pi left it. */
  async archive(
    file: string,
    date: string,
  ): Promise<{ ok: true; dest: string } | { ok: false; reason: string }> {
    const dest = `${this.archiveDir(date)}/session.jsonl`;
    const res = await this.docker([
      "exec",
      this.cfg.container_name,
      "sh",
      "-c",
      `mkdir -p ${sq(this.archiveDir(date))} && cp ${sq(file)} ${sq(dest)}`,
    ]);
    return res.ok ? { ok: true, dest } : { ok: false, reason: execReason(res) };
  }

  /** Read a bounded tail of the conversation file through the docker seam.
   * A failed exec is `unreadable`, never `""` — an empty conversation and a
   * conversation we could not fetch produce very different day-opens, and
   * only one of them is true.
   *
   * One byte past the bound is asked for: getting it back is how a longer
   * file is known (`partial`), in the same exec, so no growth between two
   * reads can mislabel it. Measured in bytes, not characters: a cut through
   * a multi-byte character decodes to U+FFFD, which is never shorter than
   * the bytes it replaces, so a cut file still measures past the bound. */
  async readConversation(file: string): Promise<ConversationRead> {
    if (file === "") return { state: "read", text: "", partial: false };
    const res = await this.docker([
      "exec",
      this.cfg.container_name,
      "sh",
      "-c",
      `tail -c ${CONVERSATION_READ_BYTES + 1} ${sq(file)}`,
    ]);
    if (!res.ok) return { state: "unreadable", reason: execReason(res) };
    const partial = Buffer.byteLength(res.stdout, "utf8") > CONVERSATION_READ_BYTES;
    return { state: "read", text: res.stdout, partial };
  }

  /** Stop the old session. No session (or no tmux server) to kill is the
   * state we want, so it counts as `killed`; any other failure is `failed` —
   * the session may still be live, and `spawnPi` would adopt it (the
   * loss-vs-absence rule, applied to the kill). */
  async killSession(): Promise<{ state: "killed" } | { state: "failed"; reason: string }> {
    const res = await this.docker([
      "exec",
      this.cfg.container_name,
      "tmux",
      "kill-session",
      "-t",
      this.cfg.session,
    ]);
    // No such session, or no tmux server at all (a freshly started container),
    // means nothing is running; any other connect error does not.
    if (
      res.ok ||
      /can't find session|session not found/i.test(res.stderr) ||
      isNoTmuxServer(res.stderr)
    )
      return { state: "killed" };
    return { state: "failed", reason: execReason(res) };
  }

  /** tmp+rename into the inject dir — the bridge must never drain a torn file. */
  private writeInject(name: string, text: string): string {
    mkdirSync(this.opts.injectDir, { recursive: true });
    const target = join(this.opts.injectDir, name);
    const tmp = join(this.opts.injectDir, `.${name}.tmp`);
    writeFileSync(tmp, text);
    renameSync(tmp, target);
    return target;
  }

  /** Write the day-open message where inject-bridge will drain it. */
  writeDayOpen(text: string, date: string): string {
    return this.writeInject(dayOpenFileName(date), text);
  }

  /** The board an opening message describes: the newer of the TUI's polled
   * snapshot and the feed's copy (see `RolloverOptions.snapshot`). */
  private board(): StatusSnapshot | undefined {
    return freshestSnapshot(this.opts.snapshot?.(), readSnapshot(this.cfg.feed_dir));
  }

  /** Assemble the opening context from the five carry items + the knobs.
   * `partial`: the turns are the tail of a longer conversation. */
  buildDayOpen(date: string, turns: Turn[], partial = false): string {
    const snap = this.board();
    const template = readFileSync(this.opts.templatePath, "utf8");
    // A native companion reads it on the host: its paths are the host's.
    const text = renderDayOpen(template, {
      date,
      timezone: this.timeZone,
      digest: digestLine(snap, this.opts.localDigestHeadline?.()),
      yesterday_summary: compactConversation(turns, undefined, this.opts.ownerName, partial),
      yesterday_tail: conversationTail(turns),
      open_alerts: openAlerts(this.cfg.alerts_dir, this.opts.policyStatePath, date),
      snapshot_summary: snapshotSummary(snap, { today: date, timeZone: this.timeZone }),
      alert_knobs: alertKnobs(this.cfg),
    });
    return this.hostText(text);
  }

  /** `prior` is the state `run()` already read, passed in rather than re-read:
   * a second read could come back unreadable, and a collapsed
   * `undefined` here silently drops `first_run_interviewed` — the exact
   * re-arming the comment below exists to prevent. */
  private record(
    date: string,
    archive: string | undefined,
    prior: RolloverState | undefined,
  ): RolloverState {
    // Preserve the interview mark across rewrites: dropping it on a later
    // rollover would re-arm a marker-keyed interview forever.
    const written: RolloverState = {
      last_open_date: date,
      updated_at: this.now().toISOString(),
      ...(archive ? { last_archive: archive } : {}),
      ...(prior?.first_run_interviewed
        ? { first_run_interviewed: prior.first_run_interviewed }
        : {}),
      ...(prior?.first_run_owed ? { first_run_owed: prior.first_run_owed } : {}),
    };
    writeRolloverState(this.opts.statePath, written);
    // Returned so `maybeInterview` can add its mark to the row we know we
    // wrote, instead of re-reading the file it was just handed.
    return written;
  }

  /** Assemble the first-run interview from its template. */
  buildInterview(date: string): string {
    const template = readFileSync(this.opts.firstRunTemplatePath!, "utf8");
    return this.hostText(
      renderFirstRun(template, {
        date,
        owner: ownerLabel(this.opts.ownerName),
        snapshot_summary: snapshotSummary(this.board(), { today: date, timeZone: this.timeZone }),
      }),
    );
  }

  /**
   * Deliver the first-run interview if it is due — at most once per
   * installation, recorded in the rollover state. `prior` is the state as it
   * stood before this run touched it (the no-state-ever fallback must see the
   * original absence, not the row `record()` just created). `current` is the
   * row as it now stands — what `record()` just wrote, or `prior` when this
   * run wrote nothing. Nothing here ever blocks a start: a missing/broken
   * template degrades to a step note.
   */
  private maybeInterview(
    today: string,
    prior: RolloverState | undefined,
    current: RolloverState | undefined,
    steps: string[],
  ): { interviewFile?: string; interview?: string } {
    if (!this.opts.firstRunTemplatePath) return {};
    const marker = this.opts.firstRunMarkerPath
      ? readFirstRunMarker(this.opts.firstRunMarkerPath)
      : undefined;
    if (!interviewDue(marker, prior)) return {};
    // `current`, never a re-read: a re-read that came back unreadable would
    // collapse to a fabricated row — `last_open_date: today` stamped over a
    // day we could not see, `last_archive` dropped. `current` is undefined
    // only when the state was genuinely absent and this run wrote nothing, in
    // which case today is the row's true date.
    const state: RolloverState = current ?? {
      last_open_date: today,
      updated_at: this.now().toISOString(),
    };
    let interview: string;
    try {
      interview = this.buildInterview(today);
    } catch {
      // Still owed: the no-state fallback that found it due is gone once the
      // state exists, so the obligation is written down for the next start.
      if (!state.first_run_owed)
        writeRolloverState(this.opts.statePath, { ...state, first_run_owed: today });
      steps.push(
        "first-run interview template unreadable — skipped (system unaffected); still owed, retried on the next start",
      );
      return {};
    }
    const interviewFile = this.writeInject(firstRunFileName(today), interview);
    steps.push(`queued first-run interview → ${interviewFile}`);
    // Mark it delivered so it fires exactly once; later starts run the normal
    // day-open. An abandoned interview resumes in conversation, never here.
    const { first_run_owed: _owed, ...delivered } = state;
    writeRolloverState(this.opts.statePath, { ...delivered, first_run_interviewed: today });
    return { interviewFile, interview };
  }

  /**
   * first-run → record the date, touch nothing;
   * same-day  → nothing at all;
   * rollover  → archive → compact → assemble → kill → (caller respawns);
   * …and on any of the three, deliver the first-run interview when it
   * is due (fresh installation, or the wizard's marker with no interview on
   * record) — exactly once, ever.
   */
  async run(): Promise<RolloverReport> {
    const today = this.today();
    const read = readRolloverStateFile(this.opts.statePath);
    const prior = read.state === "state" ? read.value : undefined;
    // The row as it now stands: `prior` until `record()` replaces it.
    let current = prior;
    const verdict = decideRollover(today, read);
    const steps: string[] = [];
    let archivedTo: string | undefined;
    let dayOpenFile: string | undefined;
    let dayOpen: string | undefined;
    const warnings: string[] = [];

    // An unreadable state file gates everything below it: read as `first-run`
    // it would record today's date over it and the rollover would never
    // retry. We return before `maybeInterview` too:
    // `interviewDue(marker, undefined)` is true, so continuing could re-fire
    // the first-run interview at an install that had it months ago.
    if (verdict.kind === "unknown") {
      const deferred = `rollover state ${this.opts.statePath} exists but cannot be read (${verdict.reason}) — nothing rolled over, recorded or queued; retrying on the next start`;
      steps.push(deferred);
      return { verdict, steps, deferred };
    }

    if (verdict.kind === "first-run") {
      current = this.record(today, undefined, prior);
      steps.push(`first run — companion day set to ${today}`);
    } else if (verdict.kind === "rollover") {
      const lookup = await this.newestSessionFile();
      // A lost exec is not an empty volume. Standing down leaves the
      // day unrecorded, so the next start runs the whole rollover again; the
      // cost is one more day on yesterday's conversation, against handing the
      // companion a fabricated "nothing happened yesterday" that can never be
      // retried. The deferral is loud in the step log and the caller notices.
      if (lookup.state === "unreadable") {
        const deferred = `could not list the previous conversation (${lookup.reason}) — day NOT rolled over; retrying on the next start`;
        steps.push(deferred);
        return { verdict, steps, deferred, ...this.maybeInterview(today, prior, current, steps) };
      }
      const file = lookup.state === "found" ? lookup.file : "";
      steps.push(file === "" ? "no previous conversation found" : `found conversation ${file}`);
      // A failed copy is not a deferral: the conversation is still on the
      // volume and the day-open below is still assembled from the real turns,
      // so nothing fabricated is published. It is only the dated archive that
      // is missing — and going quiet about that is how it would stay missing,
      // so the cause reaches the operator's notice line (`warnings`).
      if (file !== "") {
        const copy = await this.archive(file, verdict.previous);
        if (copy.ok) {
          archivedTo = this.hostText(copy.dest);
          steps.push(`archived → ${archivedTo}`);
        } else {
          const warning = `archive FAILED — ${file} is unarchived (it remains on the volume): ${copy.reason}`;
          steps.push(warning);
          warnings.push(warning);
        }
      }
      const convo = await this.readConversation(file);
      if (convo.state === "unreadable") {
        const deferred = `could not read ${file} (${convo.reason}) — day NOT rolled over; retrying on the next start`;
        steps.push(deferred);
        return {
          verdict,
          steps,
          archivedTo,
          deferred,
          ...this.maybeInterview(today, prior, current, steps),
          ...(warnings.length ? { warnings } : {}),
        };
      }
      const turns = parseConversation(convo.text);
      steps.push(
        `compacted ${turns.length} turn${turns.length === 1 ? "" : "s"}${convo.partial ? ` (the last ${CONVERSATION_READ_BYTES / 1000} KB of a longer conversation)` : ""}`,
      );
      dayOpen = this.buildDayOpen(today, turns, convo.partial);
      steps.push(`assembled opening context (${dayOpen.length} chars)`);
      // The verdict was read before the awaits above. A second TUI starting
      // the same morning may be rolling the day over too; killing after its
      // spawn would end the fresh conversation it just birthed. The re-read,
      // the kill and the record are one section under a cross-process lock:
      // a start that finds it held, or that re-reads the day already
      // recorded, stands down and leaves the day to the other.
      const lockPath = this.lockPath();
      const lock = takeRolloverLock(lockPath);
      if (lock.state === "held") {
        const stoodDown = `another start is rolling the day over right now (${lockPath} is held) — nothing killed or queued`;
        steps.push(stoodDown);
        return { verdict, steps, archivedTo, stoodDown, ...(warnings.length ? { warnings } : {}) };
      }
      if (lock.state === "failed") {
        const deferred = `could not take the rollover lock ${lockPath} (${lock.reason}) — day NOT rolled over; retrying on the next start`;
        steps.push(deferred);
        return {
          verdict,
          steps,
          archivedTo,
          deferred,
          ...this.maybeInterview(today, prior, current, steps),
          ...(warnings.length ? { warnings } : {}),
        };
      }
      try {
        const now = readRolloverStateFile(this.opts.statePath);
        if (now.state === "state" && now.value.last_open_date >= today) {
          const stoodDown = `another start already rolled the day over to ${now.value.last_open_date} — nothing killed or queued`;
          steps.push(stoodDown);
          return {
            verdict,
            steps,
            archivedTo,
            stoodDown,
            ...(warnings.length ? { warnings } : {}),
          };
        }
        const kill = await this.killSession();
        if (kill.state === "failed") {
          // Yesterday's conversation may still be running: a day-open queued now
          // would land in it, and a recorded day would never retry the rotation.
          const deferred = `could not stop the companion session ${this.cfg.session} (${kill.reason}) — day NOT rolled over; retrying on the next start`;
          steps.push(deferred);
          return {
            verdict,
            steps,
            archivedTo,
            deferred,
            ...this.maybeInterview(today, prior, current, steps),
            ...(warnings.length ? { warnings } : {}),
          };
        }
        steps.push(`killed tmux session ${this.cfg.session}`);
        dayOpenFile = this.writeDayOpen(dayOpen, today);
        steps.push(`queued day-open message → ${dayOpenFile}`);
        current = this.record(today, archivedTo, prior);
      } finally {
        lock.release();
      }
    }

    const interview = this.maybeInterview(today, prior, current, steps);
    return {
      verdict,
      steps,
      archivedTo,
      dayOpenFile,
      dayOpen,
      ...interview,
      ...(warnings.length ? { warnings } : {}),
    };
  }
}
