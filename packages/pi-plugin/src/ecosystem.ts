// The ONE ecosystem pre-check seam.
//
// Everything framework-specific about a round — the tier-forcing migration
// gate, the migration-number collision pre-check, and the round prompt's
// migration-gate prose — talks to `Ecosystem`. No caller knows which framework
// (if any) the reviewed repo uses: dispatch asks the seam, the templates ask
// the seam, and the profile (`profiles/<name>/profile.toml`, loaded by
// `packages/pi-plugin/src/profiles.ts`) picks the implementation.
//
// Exactly TWO implementations, both here:
//
//   * `DJANGO_ECOSYSTEM` — the migration collision pre-check (detection at
//     the pinned base sha, remedy posted as a gated COMMENT,
//     degraded-is-never-quieter), the `migrations/` tier gate, the MIGRATION
//     GATE prompt prose, and the round templates' "add on a missing
//     migration" rule (it names Django model fields). The detection/rendering
//     pure functions live in packages/pi-plugin/src/migrations.ts — this object is the seam over
//     them.
//   * `NONE_ECOSYSTEM` — the clean CONFIGURED-OFF state, first-class and
//     distinct from degradation: no pre-check runs (`{ status: "off" }` — an
//     answer, not an error), no degraded path, no gate note, no anomaly, no
//     tier forcing. A generic install's rounds carry no migration-gate prose
//     at all.
//
// Shape notes (deliberate — the same discipline as src/memory/store.ts):
//
//   * Every method is TOTAL. `preCheck` resolves with an outcome for every
//     input — a check that could not run is `{ status: "degraded" }`
//     (refusal-as-answer), an ecosystem with no check is `{ status: "off" }`;
//     only a broken caller contract could throw, and the Django
//     implementation swallows even its own I/O failures into events.
//   * "off" and "degraded" are DIFFERENT arms of the outcome union, never one
//     boolean. Degraded is the never-quieter path (gate note +
//     overseer anomaly + un-muzzled pass-data-safety); off is silence by
//     configuration, and conflating them would either spam a non-Django repo
//     with degradation noise or mute a Django repo's real degradation.
//   * The seam takes its I/O per call (`EcosystemPreCheckIo`), so the
//     implementations hold no state and dispatch keeps owning the store, the
//     gate-backed adapter and the git seam — nothing here can grow a second
//     mutation path.
import { classifyGitHubFailure, GitHubRequestError } from "./githubcore.js";
import { codePath } from "./codespan.js";
import type { GateResult } from "./gate.js";
import {
  isMigrationPath,
  migrationGate as djangoMigrationGate,
  type PrFile,
} from "./heuristics.js";
import type { CollisionCommentRecord } from "./storerows.js";
import {
  collisionFingerprint,
  detectMigrationCollisions,
  collisionDependencyAdvice,
  renamedDependencyReplacement,
  renderMigrationCollisionComment,
  type MigrationCollision,
} from "./migrations.js";

/** The ecosystems a profile may select (`profile.toml`, key `ecosystem`). */
export type EcosystemName = "django" | "none";

/** One round's facts, as the dispatch pre-check call site knows them. */
export interface EcosystemRound {
  pr: number;
  /** The PR's changed files (the files-API shape migrations.ts consumes).
   * `truncated`: GitHub cut the list short, so a file past the cut is
   * unseen — the listing cannot rule a migration out. */
  files: Array<{ filename: string; status?: string; patch?: string }> & { truncated?: boolean };
  head_sha: string;
  base_ref: string;
  base_sha: string;
}

/** The I/O the pre-check may perform, passed per call by dispatch. Every
 * write still rides the caller's gate-backed adapter (`createReview` is
 * dispatch's own gated COMMENT route) — the seam adds no mutation path. */
export interface EcosystemPreCheckIo {
  logEvent(kind: string, pr: number | null, payload?: unknown): void;
  /** Has this exact (head, collision set) already been commented?
   * (Staleness-round dedupe — suppress the repost, never the check.) `unknown`
   * — a comment row the ledger cannot read — also suppresses the post: a
   * duplicate on the reviewed repo is the mutation this read exists to
   * prevent, and an unreadable row cannot rule it out. */
  migrationCollisionCommented(pr: number, fingerprint: string): CollisionCommentRecord;
  /** Read-only marker reconciliation; absent adapters retain unknown delivery. */
  findCollisionComment?(pr: number, marker: string, head: string): Promise<boolean>;
  isDryRun?: boolean;
  /** The gated COMMENT delivery — dispatch's `adapter.createReview`. */
  createReview(
    pr: number,
    payload: { commit_id: string; event: "APPROVE" | "REQUEST_CHANGES" | "COMMENT"; body: string },
    options?: { purpose?: "migration_precheck" },
  ): Promise<GateResult>;
  /** Every migration path on the base branch at a sha (read-only git).
   * Absent ⇒ the Django check degrades (never a throw, never silence). */
  listBaseMigrations?: (baseSha: string) => Promise<string[]>;
  log?: (msg: string, extra?: unknown) => void;
}

/**
 * What one round's pre-check concluded. THE off/degraded distinction lives in
 * this union:
 *
 *   * `"off"`       — configured off (`ecosystem = "none"`): no check exists,
 *                     nothing ran, nothing degraded, nothing to say.
 *   * `"checked"`   — the check ran; `collisions` is what it found (usually
 *                     empty, and already delivered as a COMMENT when not).
 *                     `comment_withheld` marks the one checked round whose
 *                     COMMENT was deliberately NOT posted: the ledger holds a
 *                     comment row it cannot read. The caller owes the
 *                     operator an anomaly for it — a withheld comment is
 *                     quieter than a posted one, and the bar is "more
 *                     reliable, never quieter".
 *   * `"degraded"`  — the check EXISTS but could not run this round (no base
 *                     reader, no base sha, or the base read threw) while the
 *                     PR touches migrations. The never-quieter path:
 *                     the caller raises the overseer anomaly and the round
 *                     prompt un-muzzles the lens.
 */
export type EcosystemPreCheckOutcome =
  | { status: "off" }
  | {
      status: "checked";
      collisions: MigrationCollision[];
      comment_withheld?: true;
      /** Why it was withheld: an earlier delivery of this exact comment is
       * unconfirmed (its call's answer was lost and its marker is not found
       * on the PR), or the ledger holds a comment row it cannot read. Only
       * the second is a ledger defect a person repairs. */
      withheld_reason?: CommentWithheldReason;
      /** The collisions' COMMENT is not known to be on the PR: withheld,
       * guard-refused, or the gated call threw. The gate note then hands the
       * remedy to the session instead of claiming it was posted. */
      comment_undelivered?: true;
    }
  | { status: "degraded" };

/** Why a checked round's collision COMMENT was withheld. */
export type CommentWithheldReason = "unconfirmed_delivery" | "unreadable_comment_row";

/** Did GitHub cut this file list short (the files API's `truncated` flag)? */
export function filesTruncated(files: readonly unknown[]): boolean {
  return (files as { truncated?: unknown }).truncated === true;
}

/** The slice of a RoundOrder the gate note renders from — structural, so a
 * full RoundOrder satisfies it as-is. */
export interface GateNoteFacts {
  migration_gate: boolean;
  migration_precheck_degraded?: boolean;
  migration_collisions?: MigrationCollision[] | undefined;
  migration_collisions_undelivered?: boolean | undefined;
}

export interface Ecosystem {
  readonly name: EcosystemName;
  /** The tier-forcing gate (heuristics: forces standard and flags the round's
   * `migration_gate`). Pure and total; `none` is constantly false. A list
   * flagged `truncated` (`filesTruncated`) cannot rule a migration out. */
  migrationGate(files: PrFile[]): boolean;
  /**
   * The round's pre-check, run by dispatch after the worktree is prepared and
   * BEFORE the session hears about the round. Total: resolves with an outcome
   * for every input, never throws — a failure inside is an event plus a
   * degraded/checked outcome.
   */
  preCheck(io: EcosystemPreCheckIo, round: EcosystemRound): Promise<EcosystemPreCheckOutcome>;
  /** The round prompt's entire `{{migration_gate_note}}` text. `none` renders
   * `""` — a none round carries NO migration-gate prose at all. */
  gateNote(facts: GateNoteFacts): string;
  /** The round templates' `{{missing_migration_note}}`: the rule
   * that tells the session to add pass-data-safety when models change with no
   * migration. The placeholder sits on its own line after a paragraph, so
   * the text carries its own leading blank line; `none` renders `""` — no
   * Django rule and no stray blank line. */
  readonly missingMigrationNote: string;
}

// ---- Django prose -----------------------------------------------------------

// The migration gate is a data-safety signal: it forces the standard tier and
// tells the session the DDL must be judged. It never escalates.
const GATE_ON =
  "MIGRATION GATE: this PR touches migrations — pass-data-safety must judge the ORM operations and any supplied generated SQL for destructive mutation, concrete rebuild/locking risk, backfill safety, and rolling-deploy ordering. Ordinary Django ORM operations are acceptable and must not be rewritten as handwritten SQL merely for reviewability. Only a concrete migration hazard blocks; missing generated SQL or an unproven database algorithm does not.";
const GATE_OFF = "no migration gate on this round";

// The missing-migration add trigger for the three round templates: it is a
// Django rule, so a `none` round omits it.
const MISSING_MIGRATION_NOTE =
  "\n**Add on a missing migration.** If the diff changes a Django model's fields — a\n" +
  "field added, removed or altered, or a changed `db_index`/`unique`/`choices`/\n" +
  "`default` — and the PR carries **no migration file at all**, add\n" +
  "`pass-data-safety` and give that as your one-line reason. The daemon's plan is\n" +
  "path-shaped: `pass-data-safety` is selected on `migrations/`, `.sql`,\n" +
  "`backfills/` and management commands, so the one case where the **absence** of a\n" +
  "file is the defect is invisible to it. This is the team's longest-running\n" +
  "migration complaint; the lens carries the rule, but only you can see that it\n" +
  "needs to run.\n";

/**
 * The GATE NOTES paragraph that carries the migration pre-check result to
 * the session (rendered inside `migration_gate_note`, which all three round
 * templates already print — no seed and no template edit needed).
 *
 * The daemon detected these collisions itself, before this round was ordered,
 * and already posted the remedy as a COMMENT. Without this paragraph the
 * session would re-derive the same fact from the diff and raise it as a
 * blocker — the finding would be correct and the verdict wrong. So the note
 * is imperative — the collision is
 * settled mechanics, it is not a finding, and it never moves the verdict.
 *
 * Every filename-derived field is the PR author's (a migration name is
 * `[^/]+`, backticks and newlines included), so each renders through
 * `codePath`: it can never close its span or open a line of GATE NOTES.
 */
export function renderMigrationCollisionsNote(
  collisions: readonly MigrationCollision[],
  undelivered = false,
): string {
  if (collisions.length === 0) return "";
  const lines = undelivered
    ? [
        "",
        "",
        "MIGRATION NUMBERING — REMEDY NOT DELIVERED, CARRY IT IN YOUR REVIEW. The",
        "daemon checked this PR's migration numbers against the base branch at the",
        "pinned base sha before this round was ordered and found the collision(s)",
        "below, but its COMMENT with the remedy was NOT delivered to the PR this",
        "round (withheld, refused by a posting guard, or the call failed):",
        "",
      ]
    : [
        "",
        "",
        "MIGRATION NUMBERING — ALREADY HANDLED, DO NOT RAISE IT. The daemon checked",
        "this PR's migration numbers against the base branch at the pinned base sha",
        "before this round was ordered, found the collision(s) below, and has already",
        "posted the exact remedy to the PR as a COMMENT:",
        "",
      ];
  for (const c of collisions) {
    if (c.kind === "renamed-dependency") {
      const stale = c.stale_dependency ?? "";
      lines.push(
        `- ${codePath(c.pr_path)} references renamed ${codePath(`"${stale}"`)} → in its dependencies ${renamedDependencyReplacement(c)}, keeping every other entry` +
          (c.renumber ? `; rename to ${codePath(c.target_path)}` : ""),
      );
      continue;
    }
    lines.push(
      `- ${codePath(c.pr_path)} collides with ${codePath(c.base_path)} → rename to ${codePath(c.target_path)}; ${collisionDependencyAdvice(c)}`,
    );
  }
  if (undelivered) {
    lines.push(
      "",
      "So the author has not been told. Put this remedy in your review body, once,",
      'in a short "Migration numbering (mechanics, not a blocker)" paragraph that',
      "states each rename and `dependencies` entry above. It is still mechanics:",
      "it is not a finding, not a blocker, never inline, and it never moves the",
      "verdict — a PR whose only migration problem is this numbering collision is",
      "still APPROVE-able on its merits. Everything else about these migrations is",
      "judged exactly as it always was.",
    );
    return lines.join("\n");
  }
  lines.push(
    "",
    "This is mechanics, not review content: it is deterministic, it has exactly",
    "one remedy and it carries no design decision. It is **not a finding** — do",
    "not report it, do not post it inline or in the body, do not let any pass",
    "raise it, and above all do not let it become a `[blocker]` or move the",
    "verdict. A PR whose only migration problem is this numbering collision is",
    "still APPROVE-able on its merits. Everything else about these migrations —",
    "the DDL itself, ALGORITHM, backfill safety, rolling-deploy ordering — is",
    "judged exactly as it always was.",
  );
  return lines.join("\n");
}

/**
 * The GATE NOTES paragraph for a DEGRADED pre-check ("more reliable, never
 * quieter"). When the daemon could not run the collision check at all —
 * no base reader, no base sha, or the base read failed — the class must not
 * fall between two stools: the daemon caught nothing AND the pass-data-safety
 * addendum (packages/pi-plugin/src/include.ts) muzzles the lens. This note is the key that
 * un-muzzles it for exactly this round: the addendum's withdrawal is
 * conditional on the round prompt NOT carrying this text.
 */
export function renderMigrationPrecheckDegradedNote(): string {
  return [
    "",
    "",
    "MIGRATION PRE-CHECK DID NOT RUN — CHECK COLLISIONS YOURSELF. The daemon",
    "normally checks this PR's migration numbers against the base branch before",
    "each round and posts the renumber remedy itself as a COMMENT. This round the",
    "migration pre-check did not run (the base branch facts were unavailable or",
    "the base read failed), so nothing has been checked and nothing has been",
    "posted. YOU must check base-branch migration-number collisions yourself this",
    "round: compare every migration this PR adds against the base branch's",
    "migrations, and report a number the base already occupies as a normal",
    "finding — with the remedy (the free target number and the exact",
    "`dependencies` entry) stated. This lifts, for this round only, the standing",
    "rule that base-branch numbering collisions are handled daemon-side.",
  ].join("\n");
}

// ---- the two implementations ----------------------------------------------

/**
 * Django: the migration-number collision pre-check.
 *
 * A PR migration sitting on a number the base branch already took is
 * deterministic, has exactly one remedy and carries no design content — so the
 * daemon states the remedy itself, as a **COMMENT**. It is never a blocker, it
 * consumes no verdict, and it does not touch the PR's lifecycle state. The
 * write is `io.createReview`, i.e. the ordinary MutationGate path; in dry-run
 * it lands in state/dryrun/ like every other intent.
 *
 * Every failure here is logged and swallowed: a round must never be lost to
 * the pre-check. A degraded check must never be quieter than no check at all
 * ("more reliable, never quieter"): the caller renders an
 * explicit "the pre-check did not run — check collisions yourself" note into
 * the round prompt, which is what conditionally un-muzzles pass-data-safety's
 * withdrawn finding class for exactly that round (see packages/pi-plugin/src/include.ts,
 * MIGRATION_NUMBERING_ADDENDUM), and raises the overseer anomaly.
 */
async function djangoPreCheck(
  io: EcosystemPreCheckIo,
  round: EcosystemRound,
): Promise<EcosystemPreCheckOutcome> {
  const log = io.log ?? (() => {});
  // A list GitHub cut short may hide a migration past the cut: the check
  // cannot run over the whole PR, so it degrades — the session is told to
  // check collisions itself — rather than reading the cut as "none".
  if (filesTruncated(round.files)) {
    io.logEvent("migration_precheck_skipped", round.pr, {
      head_sha: round.head_sha,
      reason: "files_truncated",
    });
    return { status: "degraded" };
  }
  const touchesMigrations = round.files.some((f) => isMigrationPath(f.filename));
  if (!io.listBaseMigrations || !round.base_sha) {
    // Not a silent pass: the check is ~15% of all blockers and nothing else in
    // the pipeline catches the class, so a round that could not run it says so.
    if (touchesMigrations) {
      io.logEvent("migration_precheck_skipped", round.pr, {
        head_sha: round.head_sha,
        reason: !io.listBaseMigrations ? "no_base_reader" : "no_base_sha",
      });
      return { status: "degraded" };
    }
    return { status: "checked", collisions: [] };
  }
  let collisions: MigrationCollision[];
  try {
    const baseFiles = await io.listBaseMigrations(round.base_sha);
    collisions = detectMigrationCollisions({ files: round.files, baseFiles });
  } catch (err) {
    log(`dispatch: migration pre-check failed on #${round.pr}`, err);
    io.logEvent("migration_precheck_failed", round.pr, {
      head_sha: round.head_sha,
      error: String(err),
    });
    return touchesMigrations ? { status: "degraded" } : { status: "checked", collisions: [] };
  }
  if (collisions.length === 0) return { status: "checked", collisions };
  io.logEvent("migration_collision_detected", round.pr, {
    head_sha: round.head_sha,
    base_ref: round.base_ref,
    base_sha: round.base_sha,
    collisions: collisions.map((c) => ({
      pr_path: c.pr_path,
      base_path: c.base_path,
      target_path: c.target_path,
    })),
  });
  const fingerprint = collisionFingerprint(round.head_sha, collisions);
  // A staleness round re-runs at the same head and must not repost the same
  // comment. Detection still runs and is still logged; only the duplicate
  // COMMENT is suppressed.
  const commented = io.migrationCollisionCommented(round.pr, fingerprint);
  if (commented === "commented" || commented === "dryrun") {
    log(`dispatch: #${round.pr} migration collision already commented at ${round.head_sha}`);
    return {
      status: "checked",
      collisions,
      ...(commented === "dryrun" ? { comment_undelivered: true as const } : {}),
    };
  }
  const marker = `<!-- qcr-migration:${fingerprint} -->`;
  if (commented === "unknown" || commented === "pending") {
    try {
      if (await io.findCollisionComment?.(round.pr, marker, round.head_sha)) {
        io.logEvent("migration_collision_comment", round.pr, {
          head_sha: round.head_sha,
          fingerprint,
          executed: true,
          recovered: true,
        });
        return { status: "checked", collisions };
      }
    } catch (err) {
      log(`dispatch: #${round.pr} migration marker read unavailable`, err);
    }
    // The ledger holds a comment row it cannot read. Posting would risk the
    // exact duplicate the dedupe exists to prevent, so the COMMENT is withheld
    // — loudly, and with the check still counted as RUN: the collisions ride
    // the round order into the gate note, so the session still hears them.
    log(
      `dispatch: #${round.pr} migration collision comment withheld — ${commented === "pending" ? "an earlier delivery is unconfirmed" : "an earlier comment row is unreadable"}`,
    );
    const reason: CommentWithheldReason =
      commented === "pending" ? "unconfirmed_delivery" : "unreadable_comment_row";
    io.logEvent("migration_collision_comment_withheld", round.pr, {
      head_sha: round.head_sha,
      fingerprint,
      reason,
    });
    return {
      status: "checked",
      collisions,
      comment_withheld: true,
      withheld_reason: reason,
      comment_undelivered: true,
    };
  }
  let delivered = false;
  try {
    const body = renderMigrationCollisionComment({
      collisions,
      base_ref: round.base_ref,
      base_sha: round.base_sha,
    });
    if (!io.isDryRun)
      io.logEvent("migration_collision_comment_pending", round.pr, {
        head_sha: round.head_sha,
        fingerprint,
      });
    const result = await io.createReview(
      round.pr,
      {
        commit_id: round.head_sha,
        event: "COMMENT",
        body: `${body}\n\n${marker}`,
      },
      { purpose: "migration_precheck" },
    );
    // Only a delivered (or, in dry-run, recorded) comment marks the
    // fingerprint. A guard refusal returns without throwing and delivered
    // nothing, so it must not consume the dedupe: the next round retries.
    if (!result.executed && !result.dryRunFile) {
      log(
        `dispatch: #${round.pr} migration collision comment refused (${result.blocked ?? "not executed"})`,
      );
      io.logEvent("migration_collision_comment_refused", round.pr, {
        head_sha: round.head_sha,
        fingerprint,
        reason: result.blocked ?? "not_executed",
      });
    } else {
      delivered = result.executed;
      io.logEvent("migration_collision_comment", round.pr, {
        head_sha: round.head_sha,
        fingerprint,
        executed: result.executed,
        dry_run_file: result.dryRunFile ?? null,
      });
    }
  } catch (err) {
    // 408 is not a refusal: the request may have been accepted, so its
    // delivery stays unknown and the pending event is reconciled by marker.
    const kind = classifyGitHubFailure(err).kind;
    if (err instanceof GitHubRequestError && (kind === "rejected" || kind === "rate_limited"))
      io.logEvent("migration_collision_comment_refused", round.pr, {
        head_sha: round.head_sha,
        fingerprint,
        reason: String(err),
      });
    // The COMMENT failed, but the collisions are real, already detected and
    // already logged — throwing them away here would leave the round's gate
    // note empty while the addendum still muzzles the lens, i.e. NOBODY
    // holding the class. The check RAN (not degraded); a refused comment
    // retries on the next round because the fingerprint is only marked on
    // success, while an uncertain delivery (pending, no refusal) is
    // reconciled by marker and never resent.
    log(`dispatch: migration pre-check failed on #${round.pr}`, err);
    io.logEvent("migration_precheck_failed", round.pr, {
      head_sha: round.head_sha,
      stage: "create_review",
      error: String(err),
    });
  }
  return delivered
    ? { status: "checked", collisions }
    : { status: "checked", collisions, comment_undelivered: true };
}

export const DJANGO_ECOSYSTEM: Ecosystem = {
  name: "django",
  // A list cut short cannot rule a migration out: the gate stays on.
  migrationGate: (files) => djangoMigrationGate(files) || filesTruncated(files),
  preCheck: djangoPreCheck,
  missingMigrationNote: MISSING_MIGRATION_NOTE,
  gateNote: (facts) =>
    (facts.migration_gate ? GATE_ON : GATE_OFF) +
    (facts.migration_precheck_degraded
      ? renderMigrationPrecheckDegradedNote()
      : renderMigrationCollisionsNote(
          facts.migration_collisions ?? [],
          facts.migration_collisions_undelivered === true,
        )),
};

/**
 * Configured off. Not a degraded Django: nothing runs, nothing is read,
 * nothing is logged, nothing is posted, no anomaly is raised, no prose is
 * rendered, and the tier gate never fires. `{ status: "off" }` is the
 * first-class answer that keeps every one of those a structural fact rather
 * than a skipped branch.
 */
export const NONE_ECOSYSTEM: Ecosystem = {
  name: "none",
  migrationGate: () => false,
  preCheck: async () => ({ status: "off" }),
  gateNote: () => "",
  missingMigrationNote: "",
};

/** The implementation a profile's `ecosystem` name selects. */
export function ecosystemFor(name: EcosystemName): Ecosystem {
  return name === "django" ? DJANGO_ECOSYSTEM : NONE_ECOSYSTEM;
}
