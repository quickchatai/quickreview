// What `qcr review` remembers about a target between runs (repo plus branch
// today; a PR keys the same way), so a second review covers only what changed
// and never repeats a finding that is still open.
//
// The state is the production reasoning record in miniature: one row per
// finding a round recorded (`RoundFindingRow`) and one per status a later
// round reported for a prior finding. The open list handed to the next round
// is production's `computePriorFindings` over them, so the chain, supersede
// and resolution rules are the daemon's, not a copy.
//
// Kept in the install's state home (packages/pi-plugin/src/reviewstore.ts), never tracked, never
// shared. Unreadable state is no state: the next review is a full one.
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { normalizeDisposition, recordString, type FindingDisposition } from "./findingkey.js";
import {
  parseFindingsRecord,
  type FindingsRecordEntry,
  type PriorStatus,
} from "./findingsrecord.js";
import { lensEnabled } from "./lenstuning.js";
import { ALL_PASSES } from "./passes.js";
import { computePriorFindings, type PriorFindingsList } from "./priorfindings.js";
import type { CoreConfig } from "./reviewconfig.js";
import type { RoundFindingRow } from "./storerows.js";

export const STATE_VERSION = 1;

/** The target a review is of: the key its state is kept under. */
export function branchTargetKey(repo: string, branch: string): string {
  return `branch:${repo}@${branch}`;
}

/** A PR's key: the repo and the PR number, apart from any branch of the
 * repo. GitHub names one repository in any case, and the PR target's own
 * check compares the spellings so (prtarget.ts `parsePrTarget`): the key
 * keeps the repo in lower case, so `Owner/Repo#5` and `owner/repo#5` are one
 * state. */
export function prTargetKey(repo: string, number: number): string {
  return `pr:${repo.toLowerCase()}#${number}`;
}

/** The keys a PR's state may sit under from before its key folded the
 * repo's case: the repo as the person spelled it. Read, never written (a
 * legacy fold, tests/legacy-acceptance.test.ts); none when the spelling is
 * the folded one. */
export function legacyPrTargetKeys(repo: string, number: number): string[] {
  const older = `pr:${repo}#${number}`;
  return older === prTargetKey(repo, number) ? [] : [older];
}

/** The key a target's state is kept under for the profile a run reviews
 * under: the target's own key for no profile (`""`), where every state was
 * kept before states were kept per profile, and the target plus the profile
 * for any other. A review under one profile (a one-off `--profile`) therefore
 * never moves another profile's checkpoint, and its own next run still finds
 * its own. The key names the file only; the state inside names the target. */
export function profileStateKey(targetKey: string, profile: string): string {
  return profile === "" ? targetKey : `${targetKey} profile:${profile}`;
}

/** One review of the target. */
export interface ReviewRound {
  round_no: number;
  head_sha: string;
  base_sha: string;
  merge_base: string;
  reviewed_at: string;
  verdict: string | null;
  scope: "full" | "delta";
  cost_usd: number | null;
  /** The lenses the round could plan. Absent on a round saved before rounds
   * recorded it: such a round keeps the behaviour it was saved under. */
  coverage?: RoundCoverage;
}

/** What a round could read the target with: the profile it ran under and
 * the lenses its config let through, in name order. A family-only profile
 * narrows its plan through overlays read later in the run, so the profile
 * name stands in for them. */
export interface RoundCoverage {
  profile: string;
  lenses: string[];
}

/** The run's coverage, from its config alone: pure, read before any plan. */
export function coverageOf(config: Pick<CoreConfig, "review" | "lenses">): RoundCoverage {
  const skip = new Set(config.review.skip_lenses ?? []);
  return {
    profile: config.review.profile,
    lenses: ALL_PASSES.filter((p) => !skip.has(p) && lensEnabled(config.lenses, p)).sort(),
  };
}

/** A coverage as a saved state holds it: a profile name and a list of lens
 * names. Anything else (a hand-edited file, another build's shape) is not one. */
const isCoverage = (c: unknown): c is RoundCoverage =>
  typeof c === "object" &&
  c !== null &&
  typeof (c as RoundCoverage).profile === "string" &&
  Array.isArray((c as RoundCoverage).lenses) &&
  (c as RoundCoverage).lenses.every((l) => typeof l === "string");

const within = (inner: RoundCoverage, outer: RoundCoverage): boolean =>
  inner.profile === outer.profile && inner.lenses.every((l) => outer.lenses.includes(l));

/** Did `round` read the target with every lens `cur` would? Only then may a
 * run take it as "nothing new" or review only the change since it. A round
 * with no recorded coverage is taken as covering. */
export function covers(round: ReviewRound, cur: RoundCoverage): boolean {
  return round.coverage === undefined || within(cur, round.coverage);
}

/** Does `cur` read the target with every lens `round` did? A round with no
 * recorded coverage is taken as wider than any. */
export function coversRound(cur: RoundCoverage, round: ReviewRound): boolean {
  return round.coverage !== undefined && within(round.coverage, cur);
}

/** A status a round reported for a prior finding. */
export interface StoredCheck {
  checked_round: number;
  round_no: number;
  finding_key: string;
  status: PriorStatus;
  evidence: string | null;
}

export interface ReviewState {
  version: typeof STATE_VERSION;
  target: string;
  rounds: ReviewRound[];
  rows: RoundFindingRow[];
  checks: StoredCheck[];
}

export function emptyState(target: string): ReviewState {
  return { version: STATE_VERSION, target, rounds: [], rows: [], checks: [] };
}

/** The target's state; null when there is none or it cannot be trusted. */
export function loadState(path: string | null, target: string): ReviewState | null {
  if (path === null || !existsSync(path)) return null;
  try {
    const s = JSON.parse(readFileSync(path, "utf8")) as Partial<ReviewState>;
    if (
      s.version !== STATE_VERSION ||
      s.target !== target ||
      !Array.isArray(s.rounds) ||
      !Array.isArray(s.rows) ||
      !Array.isArray(s.checks) ||
      !s.rounds.every((r) => typeof r === "object" && r !== null) ||
      !s.rows.every((r) => typeof r === "object" && r !== null) ||
      !s.checks.every((c) => typeof c === "object" && c !== null) ||
      s.rounds.length === 0
    )
      return null;
    const last = s.rounds[s.rounds.length - 1];
    if (typeof last?.head_sha !== "string" || typeof last.round_no !== "number") return null;
    // The last round's coverage decides what the next run may build on: one
    // that is present but not a coverage cannot be trusted.
    if (last.coverage !== undefined && !isCoverage(last.coverage)) return null;
    return s as ReviewState;
  } catch {
    return null;
  }
}

/**
 * The state a run under `profile` builds on: the profile's own file, else
 * (no file of its own yet) the target's shared file, but only when its last
 * round was saved under this same profile. A build that kept one state per
 * target saved every profile's rounds there, so a profile reviewed that way
 * keeps its history once; a round saved under another profile, or before
 * rounds recorded their profile, is never taken as this profile's.
 *
 * The second half departs, on purpose, from `covers`, which takes a round
 * with no recorded coverage as covering. That rule reads a profile's own
 * file. The shared file, read for a named profile, is another key's: before
 * rounds recorded their coverage, `--profile NAME` already ran one-off
 * reviews and saved them there, so a round with no coverage may be the
 * configured profile's or a one-off's, and taking one under the wrong profile
 * is how a review answers "nothing new" for code its profile never read. A
 * named profile therefore reviews such a target in full once.
 */
export function loadProfileState(
  ownPath: string | null,
  sharedPath: string | null,
  target: string,
  profile: string,
): ReviewState | null {
  const own = loadState(ownPath, target);
  if (own !== null || sharedPath === null || sharedPath === ownPath) return own;
  const shared = loadState(sharedPath, target);
  return shared !== null && lastRound(shared).coverage?.profile === profile ? shared : null;
}

/**
 * The state a run under `profile` builds on (`loadProfileState`): under the
 * target's key, else under each key the target's state was kept under before
 * (`olderKeys`, in order). A state read under an older key is re-keyed to
 * `target`, so the run's save keeps it under the key it is read by now.
 */
export function loadTargetState(
  pathOf: (key: string) => string | null,
  target: string,
  olderKeys: readonly string[],
  profile: string,
): ReviewState | null {
  for (const key of [target, ...olderKeys]) {
    const s = loadProfileState(pathOf(profileStateKey(key, profile)), pathOf(key), key, profile);
    if (s !== null) return key === target ? s : { ...s, target };
  }
  return null;
}

/** Atomic: a crash never leaves half a state. Best-effort by contract — a
 * state that could not be written only costs the next review its delta. */
export function saveState(path: string | null, s: ReviewState): boolean {
  if (path === null) return false;
  try {
    mkdirSync(dirname(path), { recursive: true });
    const tmp = `${path}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(s, null, 2) + "\n");
    renameSync(tmp, path);
    return true;
  } catch {
    return false;
  }
}

export const lastRound = (s: ReviewState): ReviewRound => s.rounds[s.rounds.length - 1]!;

/** The findings still open for the round after the last one: production's
 * prior-findings list over the state. */
export function openFindings(s: ReviewState | null, nextRound?: number): PriorFindingsList {
  const roundNo = nextRound ?? (s ? lastRound(s).round_no + 1 : 1);
  if (s === null) return { pr: 0, round_no: roundNo, findings: [], dropped: [], incomplete: [] };
  return computePriorFindings({
    pr: 0,
    roundNo,
    rows: s.rows,
    checks: s.checks.map((c) => ({ ...c })),
  });
}

// ---- recording a round -----------------------------------------------------------

/** The dispositions a reader sees as findings (the terminal hides the
 * review's own kills): carried as open findings, whatever the record called
 * them. A candidate the validator doubted is not one: it is kept as its own
 * row and never listed as open. A state saved while it was stored as posted
 * still loads, and that row stays open as it was. */
const SHOWN_AS_POSTED = new Set<FindingDisposition>(["posted", "downgraded", "unknown"]);

const norm = (s: string | null): string =>
  (s ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9 ]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();

export interface RecordedRound {
  state: ReviewState;
  /** The round's findings that are new to the target. */
  fresh: FindingsRecordEntry[];
  /** Entries that re-raised a finding that was already open. Kept out of the
   * new findings. */
  repeats: FindingsRecordEntry[];
}

/**
 * Fold a finished round's findings record into the state. A finding that
 * re-raises one already open (the same key on the same file, a named older round, the same
 * title on the same file, or the same lens on the same line) is a repeat: it
 * is kept in the state as `merged` (auditable) and never reaches the reader as
 * new, whatever the session did. The statuses the round reported for the prior
 * findings are recorded, so the next list shrinks.
 */
export function recordRound(
  prev: ReviewState | null,
  target: string,
  round: ReviewRound,
  rawRecord: unknown,
): RecordedRound {
  const base: ReviewState =
    prev === null || round.scope === "full" ? emptyState(target) : structuredClone(prev);
  const open = round.scope === "delta" && prev ? openFindings(prev, round.round_no) : null;
  const raw =
    rawRecord !== null && typeof rawRecord === "object" && !Array.isArray(rawRecord)
      ? { ...(rawRecord as Record<string, unknown>), pr: undefined, round_no: undefined }
      : rawRecord;
  const parsed = parseFindingsRecord(raw, 0, round.round_no);
  const entries = parsed.record?.findings ?? [];
  const fresh: FindingsRecordEntry[] = [];
  const repeats: FindingsRecordEntry[] = [];
  let id = base.rows.reduce((m, r) => Math.max(m, r.id), 0);
  for (const e of entries) {
    const disposition = normalizeDisposition(e.disposition);
    const shown = SHOWN_AS_POSTED.has(disposition);
    const isRepeat =
      shown &&
      open !== null &&
      open.findings.some(
        (p) =>
          // A key is a round-local handle and `open` holds only earlier
          // rounds, so a key never names the same finding across them: a
          // repeat is a re-raise, the same title, or the same line and lens.
          (e.raised_in_round !== null && e.raised_in_round < round.round_no) ||
          (p.path !== null &&
            p.path === e.path &&
            ((norm(p.title) !== "" && norm(p.title) === norm(e.title)) ||
              (p.line !== null && p.line === e.line && p.lens === e.lens))),
      );
    if (shown) (isRepeat ? repeats : fresh).push(e);
    base.rows.push({
      id: ++id,
      pr: 0,
      round_id: null,
      round_no: round.round_no,
      head_sha: round.head_sha,
      finding_key: e.key,
      path: e.path,
      line: e.line,
      lens: e.lens,
      tier: e.tier,
      unplanned: 0,
      severity: e.severity,
      confidence: e.confidence,
      reachability: e.reachability,
      kind: e.kind,
      disposition: isRepeat ? "merged" : shown ? "posted" : disposition,
      axis: e.axis,
      word: isRepeat ? "repeat-of-open" : e.word,
      reason: e.reason,
      evidence: e.evidence,
      posted_as: shown ? (e.posted_as ?? recordString(e.severity) ?? "finding") : e.posted_as,
      raised_in_round: e.raised_in_round,
      thread_id: e.thread_id,
      recorded_at: round.reviewed_at,
      title: e.title,
      lens_ids: null,
    });
  }
  for (const p of parsed.record?.prior ?? [])
    base.checks.push({
      checked_round: round.round_no,
      round_no: p.round_no,
      finding_key: p.finding_key,
      status: p.status,
      evidence: p.evidence,
    });
  base.rounds.push(round);
  return { state: base, fresh, repeats };
}
