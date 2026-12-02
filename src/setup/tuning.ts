// Setup's tuning behaviours: the interview's answers → the repo
// profile, and the pins the companion proposes → the operator. The engine
// (engine.ts) delegates here; the rules live in interview.ts (the table) and
// profile.ts (validate, stage, surgical edit), the commit hand-off in
// configcommit.ts.
//
// What persists, and where:
//   * `<state home>/setup/interview.json` — the answers so far (priorities per
//     concern, the goals in the operator's words) and the commit requests
//     this setup made. PC-only: the profile carries the SETTINGS, this file
//     carries WHY, so a re-tune starts from the last answers.
//   * `<config home>/profiles/<name>/` — the profile itself (profile.toml, and
//     a drafted `style-guide.md` when the repo writes no guide of its own).
//   * `<state home>/setup/pin-proposals.json` (pins.ts) — the entries the
//     companion proposes to pin. It PROPOSES; the operator pins, in the TUI's
//     memory tab, where each proposal is marked with its reason. No tool here
//     pins.
//
// A write needs the whole interview: every concern answered and the goals
// said. A preview never does, and never writes anything.
import { ALL_PASSES } from "@quickchatai/pi-quickreview/src/passes.js";
import { EXAMPLE_PROFILES, PROFILES_DIR } from "../install.js";
import { pinnedText } from "../memory/layout.js";
import {
  PINNED_BUDGET_CHARS,
  pinnedBudget,
  type MemoryEntry,
  type MemoryStore,
} from "../memory/store.js";
import {
  EMPHASIS_MAX_CHARS,
  PROFILE_GUIDE_MAX_CHARS,
  STYLE_LENS,
} from "@quickchatai/pi-quickreview/src/lenstuning.js";
import { leakChecker, readDigest } from "./history.js";
import { lineDiff } from "./portrait.js";
import {
  parsePinProposals,
  PIN_PROPOSALS_FILE,
  proposalKey,
  type PinProposal,
  type PinProposalsFile,
} from "./pins.js";
import type { Refusal, StateFs } from "./engine.js";
import { BASELINES_KEPT, recordBaseline } from "./baselines.js";
import {
  commitId,
  profileContentHash,
  requestFile,
  resultFile,
  type CommitRequest,
  type CommitResult,
} from "./configcommit.js";
import {
  CONCERN_NAMES,
  lensDecisions,
  parsePriorities,
  TABLE_KEYS,
  unansweredConcerns,
  type LensDecision,
  type Priority,
} from "./interview.js";
import {
  checkProfile,
  checkStaged,
  DEFAULT_BASE,
  DRAFTED_GUIDE_FILE,
  editLensTables,
  newProfileText,
  PROFILE_FILE,
  readProfileFile,
  readProfileTarget,
  writeProfileFiles,
  writeTarget,
  type LensChanges,
  type ProfileCheck,
  type ProfileFiles,
  type ProfileHome,
  type ProfileSummary,
  type ProfileTarget,
} from "./profile.js";

export const INTERVIEW_FILE = "setup/interview.json";
export const GOALS_MAX_CHARS = 2000;
/** A handful: pins are the head of every round, and the head is small. */
export const MAX_PIN_PROPOSALS = 8;
export const PIN_WHY_MAX = 200;
/** Commit requests the record remembers (newest kept) — as deep as the
 * baselines a replay names them by. */
const COMMITS_KEPT = BASELINES_KEPT;

export interface TuningDeps {
  state: StateFs;
  /** Null when this assembly cannot reach the config home's profiles. */
  profiles: ProfileHome | null;
  memory: MemoryStore | null;
  clock: () => Date;
}

// ---- the interview record ----------------------------------------------------

export interface InterviewRecord {
  version: 1;
  profile: string;
  goals: string | null;
  priorities: Record<string, Priority>;
  updated_at: string;
  commits: Array<{ id: string; requested_at: string }>;
}

export type RecordRead =
  | { state: "absent" }
  | { state: "ok"; record: InterviewRecord }
  | { state: "unreadable"; error: string };

export function readRecord(state: StateFs): RecordRead {
  let text: string | null;
  try {
    text = state.read(INTERVIEW_FILE);
  } catch (err) {
    return { state: "unreadable", error: `${INTERVIEW_FILE} cannot be read: ${String(err)}` };
  }
  if (text === null) return { state: "absent" };
  try {
    const raw = JSON.parse(text) as Partial<InterviewRecord>;
    if (raw.version !== 1 || typeof raw.profile !== "string")
      throw new Error("not a version-1 interview record");
    const p = parsePriorities(raw.priorities ?? {});
    if (!p.ok) throw new Error(p.errors.join("; "));
    return {
      state: "ok",
      record: {
        version: 1,
        profile: raw.profile,
        goals: typeof raw.goals === "string" ? raw.goals : null,
        priorities: p.priorities,
        updated_at: typeof raw.updated_at === "string" ? raw.updated_at : "",
        commits: Array.isArray(raw.commits)
          ? raw.commits.filter((c) => typeof c?.id === "string")
          : [],
      },
    };
  } catch (err) {
    return {
      state: "unreadable",
      error: `${INTERVIEW_FILE} in ${state.location} is not an interview record (${String(err)}) — nothing will overwrite it; move it aside to start over`,
    };
  }
}

function readResult(state: StateFs, id: string): CommitResult | null | "unreadable" {
  try {
    const text = state.read(resultFile(id));
    return text === null ? null : (JSON.parse(text) as CommitResult);
  } catch {
    return "unreadable";
  }
}

// ---- status ------------------------------------------------------------------------

export interface ProfileStatus {
  target: ProfileTarget;
  /** The profile setup works on: the recorded one, else the config's own. */
  profile: string | null;
  /** The daemon's own check of it; null when there is none to check. */
  check: ProfileCheck | null;
  /** No profile of the install's own is in use — the companion nudges.
   * Null when the live config cannot be read: whether setup is owed is then
   * UNKNOWN, never guessed either way (`why_setup` says why). */
  needs_setup: boolean | null;
  why_setup: string | null;
  interview: RecordRead;
  /** Null when the interview record cannot be read — unknown, never "all". */
  unanswered: string[] | null;
  commits: Array<{ id: string; requested_at: string; result: CommitResult | null | "unreadable" }>;
}

/** The bytes a drafted style guide is written as: exactly one trailing
 * newline. A re-tune compares against these to tell a change from none. */
export function draftedGuideBytes(guide: string): string {
  return guide.replace(/\n*$/, "\n");
}

/**
 * The profile setup works on: the one the interview record names, else the
 * one the live config names — "" when neither does. Status, validation and
 * application all target it, so what is shown, checked and written agree.
 */
function setupProfile(recorded: string | undefined, named: string | null): string {
  return recorded || named || "";
}

/** A profile update and its handoff/audit records share a durable intent.
 * Explicit write retries finish it; previews refuse it without writing. */
export const PROFILE_WRITE_FILE = "setup/qcr-profile-write.json";
interface ProfileWriteIntent {
  version: 1;
  profile: string;
  files: ProfileFiles;
  before: Record<string, string>;
  state: Record<string, string>;
}

export function recoverProfileWrite(
  deps: TuningDeps,
  write: boolean,
): { ok: true; recovered: boolean } | Refusal {
  try {
    const text = deps.state.read(PROFILE_WRITE_FILE);
    if (text === null || JSON.parse(text) === null) return { ok: true, recovered: false };
    if (!write)
      return {
        ok: false,
        errors: [
          "a profile write is awaiting recovery — retry its explicit write before previewing or changing the profile",
        ],
      };
    const intent = JSON.parse(text) as ProfileWriteIntent;
    if (
      intent?.version !== 1 ||
      typeof intent.profile !== "string" ||
      !intent.files ||
      !intent.before ||
      !intent.state ||
      !deps.profiles
    )
      throw new Error("the profile write intent is not a supported record");
    const target = writeTarget(deps.profiles, intent.profile);
    if (!target.ok) return { ok: false, errors: [target.error] };
    const stateWrites = Object.entries(intent.state);
    for (const [path, bytes] of stateWrites) {
      if (
        !path.startsWith("setup/") ||
        path.split("/").some((s) => s === ".." || s === "" || s === ".") ||
        path === PROFILE_WRITE_FILE ||
        typeof bytes !== "string"
      )
        throw new Error("the profile write intent contains an unsupported handoff path");
    }
    const remaining: ProfileFiles = {};
    for (const [file, bytes] of Object.entries(intent.files)) {
      if (
        ![PROFILE_FILE, DRAFTED_GUIDE_FILE].includes(file) ||
        typeof bytes !== "string" ||
        typeof intent.before[file] !== "string"
      )
        throw new Error("the profile write intent contains an unsupported file");
      const current = readProfileFile(target.dir, file);
      if (current !== bytes && current !== intent.before[file])
        throw new Error(`${file} changed after the pending write; its later edits were preserved`);
      if (current !== bytes) remaining[file] = bytes;
    }
    writeProfileFiles(target.dir, remaining);
    for (const [path, bytes] of stateWrites) deps.state.write(path, bytes);
    deps.state.write(PROFILE_WRITE_FILE, "null\n");
    return { ok: true, recovered: true };
  } catch (err) {
    return {
      ok: false,
      errors: [
        `the pending profile write could not be completed: ${String(err)} — its recovery intent is retained`,
      ],
    };
  }
}

export function profileStatus(deps: TuningDeps): ProfileStatus | Refusal {
  const pending = recoverProfileWrite(deps, false);
  if (!pending.ok) return pending;
  if (!deps.profiles)
    return { ok: false, errors: ["this assembly has no config home to read profiles from"] };
  const target = readProfileTarget(deps.profiles);
  const interview = readRecord(deps.state);
  const record = interview.state === "ok" ? interview.record : null;
  const named = target.state === "ok" ? target.named : "";
  const profile = setupProfile(record?.profile, named) || null;
  const check = profile ? checkProfile(deps.profiles, profile) : null;
  let why: string | null = null;
  let owed: boolean | null = null;
  if (target.state !== "ok") why = `the live config cannot be read (${target.error})`;
  else if (named === "")
    why = "the live config names no repo profile — PR rounds run the untuned shipped behaviour";
  else if (EXAMPLE_PROFILES.includes(named))
    why = `the live config names "${named}", a generic example — the repo has no profile of its own`;
  else {
    // The profile PR rounds actually use — which may not be the one setup is
    // working on (a fresh profile the config does not name yet).
    const inUse = profile === named ? check : checkProfile(deps.profiles, named);
    if (inUse && !inUse.ok)
      why = `the profile the live config names does not load: ${inUse.errors[0]}`;
  }
  if (target.state === "ok") owed = why !== null;
  return {
    target,
    profile,
    check,
    needs_setup: owed,
    why_setup: why,
    interview,
    unanswered:
      interview.state === "unreadable" ? null : unansweredConcerns(record?.priorities ?? {}),
    commits: (record?.commits ?? []).map((c) => ({ ...c, result: readResult(deps.state, c.id) })),
  };
}

/** The daemon's check of a profile as it is on disk — for a direct edit. */
export function profileValidate(
  deps: TuningDeps,
  name?: unknown,
): { profile: string; check: ProfileCheck } | Refusal {
  if (!deps.profiles)
    return { ok: false, errors: ["this assembly has no config home to read profiles from"] };
  let profile = typeof name === "string" ? name.trim() : "";
  if (profile === "") {
    const r = readRecord(deps.state);
    const t = readProfileTarget(deps.profiles);
    profile = setupProfile(
      r.state === "ok" ? r.record.profile : undefined,
      t.state === "ok" ? t.named : null,
    );
  }
  if (profile === "")
    return {
      ok: false,
      errors: ["no profile to validate — the live config names none; pass `profile`"],
    };
  return { profile, check: checkProfile(deps.profiles, profile) };
}

// ---- apply ---------------------------------------------------------------------------

export interface ApplyInput {
  profile?: unknown;
  goals?: unknown;
  priorities?: unknown;
  /** lens → the words for it, or null to remove them. */
  emphasis?: unknown;
  /** A drafted style guide (markdown), or null to stop pointing at one. */
  style_guide?: unknown;
  /** true: the same as `style_guide: null` (a tool schema has no null). */
  drop_style_guide?: unknown;
  /** false (the default) previews; true writes. */
  write?: unknown;
}

export interface ApplyResult {
  ok: true;
  written: boolean;
  unchanged: boolean;
  profile: string;
  dir: string;
  created: boolean;
  decisions: LensDecision[];
  diff: Array<{ file: string; lines: string[] }>;
  unanswered: string[];
  goals_missing: boolean;
  summary: ProfileSummary;
  /** The profile the live config names ("" = none), for the "not in use" note. */
  config_names: string | null;
  commit: { id: string } | null;
  /** The profile as it was before this write, recorded for the PR
   * replay under the commit id — or why it could not be (the write still
   * landed; only the replay's default "old" side is missing). Null when
   * nothing was written. */
  baseline: { id: string } | { error: string } | null;
}

export function parseEmphasis(
  raw: unknown,
): { ok: true; emphasis: Record<string, string | null> } | Refusal {
  if (raw === undefined || raw === null) return { ok: true, emphasis: {} };
  if (typeof raw !== "object" || Array.isArray(raw))
    return { ok: false, errors: ["`emphasis` must be an object of {lens: text | null}"] };
  const errors: string[] = [];
  const out: Record<string, string | null> = {};
  for (const [lens, v] of Object.entries(raw as Record<string, unknown>)) {
    if (!ALL_PASSES.includes(lens)) errors.push(`emphasis: "${lens}" is not a lens`);
    else if (v === null) out[lens] = null;
    else if (typeof v !== "string" || v.trim() === "")
      errors.push(`emphasis for ${lens} must be text, or null to remove it`);
    else if (v.length > EMPHASIS_MAX_CHARS)
      errors.push(`emphasis for ${lens} is over ${EMPHASIS_MAX_CHARS} characters`);
    else out[lens] = v.trim();
  }
  return errors.length > 0 ? { ok: false, errors } : { ok: true, emphasis: out };
}

/**
 * The interview's answers applied to the profile: the table's settings on
 * every lens a concern names, the companion's emphasis, a drafted guide.
 * Staged and checked with the daemon's loaders before anything is written;
 * with `write` the files land, the answers are recorded and — when a file
 * changed — a commit is requested for the operator's machine to carry out.
 * `opts.message` is the commit message a caller other than the interview
 * asks for (a post-scan re-tune, retune.ts) — never a tool parameter.
 * `opts.decide`, when given, limits the table's settings to those lenses: a
 * re-tune re-decides only what its changed priorities name, so an operator's
 * direct edit of any other lens survives it (also never a tool parameter).
 */
export function profileApply(
  deps: TuningDeps,
  input: ApplyInput,
  opts: {
    message?: string;
    decide?: ReadonlySet<string>;
    stateWrites?: (commit: { id: string } | null) => Record<string, string>;
  } = {},
): ApplyResult | Refusal {
  if (!deps.profiles)
    return { ok: false, errors: ["this assembly has no config home to write profiles to"] };
  const home = deps.profiles;
  const write = input.write === true;
  const recovered = recoverProfileWrite(deps, write);
  if (!recovered.ok) return recovered;
  const rec = readRecord(deps.state);
  if (rec.state === "unreadable") return { ok: false, errors: [rec.error] };
  const record = rec.state === "ok" ? rec.record : null;
  const target = readProfileTarget(home);
  const named = target.state === "ok" ? target.named : null;

  const asked = typeof input.profile === "string" ? input.profile.trim() : "";
  const profile = asked || setupProfile(record?.profile, named);
  if (profile === "") {
    return {
      ok: false,
      errors: [
        "the live config names no repo profile yet — pass `profile`: a plain name for this repo's own (the repo's name is a good one)",
      ],
    };
  }
  const where = writeTarget(home, profile);
  if (!where.ok) return { ok: false, errors: [where.error] };

  const pr = parsePriorities(input.priorities);
  if (!pr.ok) return pr;
  const em = parseEmphasis(input.emphasis);
  if (!em.ok) return em;
  if (
    input.goals !== undefined &&
    (typeof input.goals !== "string" ||
      input.goals.trim() === "" ||
      input.goals.length > GOALS_MAX_CHARS)
  ) {
    return {
      ok: false,
      errors: [
        `\`goals\` must be the project's goals in the operator's words, at most ${GOALS_MAX_CHARS} characters`,
      ],
    };
  }
  const guide = styleGuideInput(input);
  if (
    guide !== undefined &&
    guide !== null &&
    (typeof guide !== "string" || guide.trim() === "" || guide.length > PROFILE_GUIDE_MAX_CHARS)
  ) {
    return {
      ok: false,
      errors: [
        `\`style_guide\` must be markdown text of at most ${PROFILE_GUIDE_MAX_CHARS} characters, or null`,
      ],
    };
  }

  // New emphasis and a drafted guide land in the profile, which leaves the
  // state home: checked against the review history digest the way the themes
  // and the portrait narrative are — no raw comment, no comment author.
  const supplied: Array<[string, string]> = [
    ...Object.entries(em.emphasis).flatMap(([lens, text]): Array<[string, string]> =>
      text === null ? [] : [[`emphasis for ${lens}`, text]],
    ),
    ...(typeof guide === "string" ? [["the style guide", guide] as [string, string]] : []),
  ];
  if (supplied.length > 0) {
    const digest = readDigest(deps.state);
    if (digest.state === "unreadable") {
      return {
        ok: false,
        errors: [
          `${digest.error} — new emphasis or a style guide cannot be checked for raw review comments until it is pulled again`,
        ],
      };
    }
    if (digest.state === "ok") {
      const leaksOf = leakChecker(digest.digest);
      const leaks = supplied.flatMap(([what, text]) => leaksOf(text).map((l) => `${what} ${l}`));
      if (leaks.length > 0) return { ok: false, errors: leaks };
    }
  }

  // The answers so far: the record's (same profile only), then this call's.
  const priorities = {
    ...(record && record.profile === profile ? record.priorities : {}),
    ...pr.priorities,
  };
  const goals =
    typeof input.goals === "string"
      ? input.goals.trim()
      : record && record.profile === profile
        ? record.goals
        : null;
  const unanswered = unansweredConcerns(priorities);
  if (write && (unanswered.length > 0 || goals === null)) {
    const missing = [
      ...(goals === null ? ["the project's goals (`goals`)"] : []),
      ...(unanswered.length > 0 ? [`a priority for: ${unanswered.join(", ")}`] : []),
    ];
    return {
      ok: false,
      errors: [
        `the interview is not finished — still to ask: ${missing.join("; ")}. Preview (write: false) shows what the answers so far would do.`,
      ],
    };
  }

  // What the answers change.
  const decisions = lensDecisions(priorities);
  const changes: LensChanges = {};
  for (const d of decisions) {
    if (opts.decide && !opts.decide.has(d.lens)) continue;
    const keys: Record<string, string | boolean | null> = {};
    for (const k of TABLE_KEYS) keys[k] = d.settings[k] ?? null;
    changes[d.lens] = keys;
  }
  for (const [lens, text] of Object.entries(em.emphasis)) (changes[lens] ??= {}).emphasis = text;
  const files: ProfileFiles = {};
  if (typeof guide === "string") {
    (changes[STYLE_LENS] ??= {}).guide = DRAFTED_GUIDE_FILE;
    files[DRAFTED_GUIDE_FILE] = draftedGuideBytes(guide);
  } else if (guide === null) {
    (changes[STYLE_LENS] ??= {}).guide = null;
  }

  let before: string;
  let guideBefore: string;
  try {
    before = readProfileFile(where.dir, PROFILE_FILE);
    guideBefore = readProfileFile(where.dir, DRAFTED_GUIDE_FILE);
  } catch (err) {
    return {
      ok: false,
      errors: [`${where.dir} cannot be read: ${String(err)} — nothing was changed`],
    };
  }
  // A profile.toml written from nothing extends the shipped base — unless the
  // profile already loads without one (an addenda pack): it keeps its own
  // inheritance, never a new base with that base's posting and ecosystem.
  const keepsBase = before === "" && where.exists && checkProfile(home, profile).ok;
  const edited = editLensTables(
    before === "" ? newProfileText(keepsBase ? null : DEFAULT_BASE) : before,
    changes,
  );
  if (!edited.ok) return { ok: false, errors: [`${where.dir}/${PROFILE_FILE}: ${edited.error}`] };
  if (edited.text !== before) files[PROFILE_FILE] = edited.text;
  if (files[DRAFTED_GUIDE_FILE] === guideBefore) delete files[DRAFTED_GUIDE_FILE];

  // A changed file's previous bytes: the replay baseline and the recovery
  // intent read the same mapping.
  const priorBytes = (f: string): string =>
    f === PROFILE_FILE ? before : f === DRAFTED_GUIDE_FILE ? guideBefore : "";

  const check = checkStaged(home, profile, files);
  if (!check.ok) {
    return {
      ok: false,
      errors: [
        `the profile these answers produce would not load — nothing was written:`,
        ...check.errors,
      ],
    };
  }
  const diff: ApplyResult["diff"] = [];
  if (files[PROFILE_FILE] !== undefined)
    diff.push({ file: PROFILE_FILE, lines: lineDiff(before, files[PROFILE_FILE]) });
  if (files[DRAFTED_GUIDE_FILE] !== undefined)
    diff.push({
      file: DRAFTED_GUIDE_FILE,
      lines: lineDiff(guideBefore, files[DRAFTED_GUIDE_FILE]),
    });
  const unchanged = Object.keys(files).length === 0;

  let commit: { id: string } | null = null;
  let baseline: ApplyResult["baseline"] = null;
  if (write) {
    const now = deps.clock();
    const stateWrites: Record<string, string> = {};
    if (!unchanged) {
      // What the write is about to replace, kept for the replay's
      // "old" side — BEFORE the files change, so a crash in between leaves a
      // baseline of the profile still on disk, never a missing one.
      // An id is taken when a request or result already carries it. A lookup
      // that cannot be read refuses the write: it would fail the same way for
      // every candidate, and nothing is on disk yet.
      let id: string;
      try {
        id = commitId(
          now,
          profile,
          (candidate) =>
            deps.state.read(requestFile(candidate)) !== null ||
            deps.state.read(resultFile(candidate)) !== null,
        );
      } catch (err) {
        return {
          ok: false,
          errors: [
            `the commit requests in the state home cannot be read (${String(err)}) — nothing was written`,
          ],
        };
      }
      try {
        recordBaseline(deps.state, {
          id,
          taken_at: now.toISOString(),
          profile,
          existed: where.exists,
          files: Object.fromEntries(
            Object.keys(files).map((f) => {
              const was = priorBytes(f);
              return [f, was === "" ? null : was];
            }),
          ),
          config_named: named,
        });
        baseline = { id };
      } catch (err) {
        baseline = {
          error: `the profile before this write was not recorded for a replay: ${String(err)}`,
        };
      }
      const req: CommitRequest = {
        id,
        requested_at: now.toISOString(),
        profile,
        paths: Object.keys(files).map((f) => `${PROFILES_DIR}/${profile}/${f}`),
        message: opts.message ?? commitMessage(profile, priorities),
        hashes: Object.fromEntries(
          Object.entries(files).map(([path, text]) => [
            `${PROFILES_DIR}/${profile}/${path}`,
            profileContentHash(text),
          ]),
        ),
      };
      stateWrites[requestFile(id)] = `${JSON.stringify(req, null, 2)}\n`;
      commit = { id };
    }
    const next: InterviewRecord = {
      version: 1,
      profile,
      goals,
      priorities,
      updated_at: now.toISOString(),
      commits: [
        ...(record?.commits ?? []),
        ...(commit ? [{ id: commit.id, requested_at: now.toISOString() }] : []),
      ].slice(-COMMITS_KEPT),
    };
    stateWrites[INTERVIEW_FILE] = `${JSON.stringify(next, null, 2)}\n`;
    Object.assign(stateWrites, opts.stateWrites?.(commit));
    const intent: ProfileWriteIntent = {
      version: 1,
      profile,
      files,
      before: Object.fromEntries(
        Object.keys(files).map((file) => [file, priorBytes(file)]),
      ),
      state: stateWrites,
    };
    try {
      deps.state.write(PROFILE_WRITE_FILE, `${JSON.stringify(intent, null, 2)}\n`);
    } catch (err) {
      return {
        ok: false,
        errors: [
          `the profile write intent could not be saved (${String(err)}) — no profile file was changed`,
        ],
      };
    }
    const completed = recoverProfileWrite(deps, true);
    if (!completed.ok) return completed;
  }
  return {
    ok: true,
    written: write && !unchanged,
    unchanged,
    profile,
    dir: where.dir,
    created: !where.exists,
    decisions,
    diff,
    unanswered,
    goals_missing: goals === null,
    summary: check.summary,
    config_names: named,
    commit,
    baseline,
  };
}

/** The style-guide input: `drop_style_guide` wins and means `null`. */
export function styleGuideInput(input: {
  style_guide?: unknown;
  drop_style_guide?: unknown;
}): unknown {
  return input.drop_style_guide === true ? null : input.style_guide;
}

/** The commit message: which profile, and the answers that shaped it. */
export function commitMessage(profile: string, priorities: Record<string, Priority>): string {
  const notable = CONCERN_NAMES.filter(
    (c) => priorities[c] !== undefined && priorities[c] !== "normal",
  ).map((c) => `${c} ${priorities[c]}`);
  return `qcr setup: tune profile ${profile}${notable.length > 0 ? ` (${notable.join(", ")})` : ""}`;
}

// ---- pin proposals -----------------------------------------------------------------

export interface PinProposeResult {
  ok: true;
  proposed: PinProposal[];
  replaced: number;
  /** Pinned-head characters now, and with every proposal pinned (each as
   * pinning writes it). Null when part of memory could not be read: the
   * head's size is then unknown, never a smaller number. */
  pinned_chars: number | null;
  projected_chars: number | null;
  /** Why the two sizes are unknown, or null when memory was read whole. */
  budget_unknown: string | null;
  budget_chars: number;
}

/**
 * Record the entries the companion proposes to pin — REPLACING the previous
 * proposals. Each must be a live, unpinned entry of the reviewer's memory as
 * it reads now, with one line of why. Nothing is pinned: the operator pins
 * in the TUI's memory tab, where these are marked.
 */
export async function proposePins(
  deps: TuningDeps,
  raw: unknown,
): Promise<PinProposeResult | Refusal> {
  if (!deps.memory)
    return {
      ok: false,
      errors: ["reviewer memory is not reachable from here — nothing to propose against"],
    };
  if (!Array.isArray(raw) || raw.length === 0)
    return { ok: false, errors: ["`entries` must be a non-empty array of {id, ts, block, why}"] };
  if (raw.length > MAX_PIN_PROPOSALS) {
    return {
      ok: false,
      errors: [
        `at most ${MAX_PIN_PROPOSALS} proposals — pins are the head of every round; choose the few that matter most`,
      ],
    };
  }
  let entries: MemoryEntry[];
  let unread: string[] = [];
  try {
    // The seam's read() skips a file it could not read, which would price a
    // head missing that file. An engine that can say what it skipped
    // (OpenViking's sweep) is asked that way.
    const sweeper = deps.memory as MemoryStore & {
      sweep?: () => Promise<{ entries: MemoryEntry[]; unread: string[] }>;
    };
    if (typeof sweeper.sweep === "function") {
      ({ entries, unread } = await sweeper.sweep());
    } else {
      entries = await deps.memory.read();
    }
  } catch (err) {
    return { ok: false, errors: [`reviewer memory could not be read: ${String(err)}`] };
  }
  const errors: string[] = [];
  const proposed: PinProposal[] = [];
  for (const [i, item] of raw.entries()) {
    const r = (item ?? {}) as { id?: unknown; ts?: unknown; block?: unknown; why?: unknown };
    const block = typeof r.block === "string" && /^\d+$/.test(r.block) ? Number(r.block) : r.block;
    const e = entries.find((x) => x.id === r.id && x.ts === r.ts && x.block === block);
    const why = typeof r.why === "string" ? r.why.trim() : "";
    const oneLine = !/[\r\n]/.test(why);
    if (!e)
      errors.push(
        `entries[${i}]: no memory entry ${JSON.stringify({ id: r.id, ts: r.ts, block: r.block })} — read memory again`,
      );
    else if (e.pinned) errors.push(`entries[${i}]: ${e.id} is already pinned`);
    else if (why === "" || !oneLine || why.length > PIN_WHY_MAX)
      errors.push(`entries[${i}]: \`why\` must be one line of at most ${PIN_WHY_MAX} characters`);
    else if (proposed.some((p) => proposalKey(p) === proposalKey(e)))
      errors.push(`entries[${i}]: proposed twice`);
    else
      proposed.push({
        id: e.id,
        ts: e.ts,
        block: e.block,
        hash: e.hash,
        excerpt: e.text.replace(/\s+/g, " ").slice(0, 160),
        why,
      });
  }
  if (errors.length > 0) return { ok: false, errors };
  let prior: ReturnType<typeof parsePinProposals>;
  try {
    prior = parsePinProposals(deps.state.read(PIN_PROPOSALS_FILE));
  } catch (err) {
    return {
      ok: false,
      errors: [
        `${PIN_PROPOSALS_FILE} exists but cannot be read (${String(err)}) — not replacing it`,
      ],
    };
  }
  if (prior.state === "unreadable")
    return {
      ok: false,
      errors: [`${prior.error} — nothing will overwrite it; move it aside to start over`],
    };
  const file: PinProposalsFile = { proposed_at: deps.clock().toISOString(), entries: proposed };
  deps.state.write(PIN_PROPOSALS_FILE, `${JSON.stringify(file, null, 2)}\n`);
  const keys = new Set(proposed.map(proposalKey));
  // A proposal is priced as pinning writes it (`#pinned`, `from=<area>`).
  const projected = pinnedBudget(
    entries.map((e) =>
      keys.has(proposalKey(e)) ? { ...e, text: pinnedText(e.id, e.text), pinned: true } : e,
    ),
  ).chars;
  const known = unread.length === 0;
  return {
    ok: true,
    proposed,
    replaced: prior.state === "ok" ? prior.file.entries.length : 0,
    pinned_chars: known ? pinnedBudget(entries).chars : null,
    projected_chars: known ? projected : null,
    budget_unknown: known
      ? null
      : `part of reviewer memory could not be read (${unread[0]}${unread.length > 1 ? `, +${unread.length - 1} more` : ""}) — the pinned head may hold more than was counted`,
    budget_chars: PINNED_BUDGET_CHARS,
  };
}
