import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { ReviewedHeadRow } from "./state.js";
import {
  snapshotMark,
  standingReview,
  type StandingMarkSnapshot,
} from "@quickchatai/pi-quickreview/src/standing-review.js";
import { postingMarker } from "@quickchatai/pi-quickreview/src/postingkey.js";
import { withheldApprovalNote } from "@quickchatai/pi-quickreview/src/cigate.js";
import type { VerdictFile } from "@quickchatai/pi-quickreview/src/types.js";

export {
  postingKeyAnyHead,
  postingKeyHead,
  postingMarker,
  roundPostingKey,
} from "@quickchatai/pi-quickreview/src/postingkey.js";

export type PostingReceiptStatus = "prepared" | "confirmed" | "dryrun" | "deferred";

/** A receipt for a review the shell route attempted to post:
 * `prepared` brackets the ambiguous transport window, `confirmed` carries
 * GitHub's returned identity, `dryrun` records the intent that was written to
 * `state/dryrun/` instead of sent. `deferred`: GitHub answered the
 * POST with a 5xx or not at all, a read of the PR's reviews found no review
 * carrying the marker, and the script handed the exact payload (the outbox
 * job beside the receipt) to the daemon, which retries it through the gate on
 * a bounded schedule. Posting in flight — never a reason to requeue. */
export interface PostingReceipt {
  version: 1;
  posting_key: string;
  marker: string;
  pr: number;
  round_no: number;
  head_sha: string;
  intended_event: "APPROVE" | "REQUEST_CHANGES" | "COMMENT";
  actual_event: "APPROVE" | "REQUEST_CHANGES" | "COMMENT";
  status: PostingReceiptStatus;
  payload_sha256: string;
  prepared_at: string;
  confirmed_at?: string;
  gh_review_id?: number;
  gh_commit_id?: string;
  gh_state?: string;
  /** `deferred` only: when the script handed the POST to the daemon — the
   * first failure, from which the retry schedule runs. */
  deferred_at?: string;
  defer_reason?: string;
  /** Set on a receipt the daemon's deferred-posting retry confirmed, and on
   * any daemon delivery of an APPROVE that GitHub holds as a COMMENT. The
   * session was gone when the delivery ran, so an approval withheld for CI
   * (APPROVE posted as a COMMENT, by the delivery's CI pre-check or guard 4's
   * softening) is something the verdict file cannot know: see
   * `retrySoftenedApproval`. */
  delivered_by?: "daemon_retry";
  /** Written by a person-mode install (`[github] auth = "user"`): the posting
   * guard posts EVERY review as a COMMENT there, so `actual_event` COMMENT
   * proves nothing about the decision — `intended_event` carries it, and an
   * APPROVE posted as a COMMENT is a withheld approval only when
   * `approval_withheld` says so. */
  person_mode?: true;
  /** Person mode only: guard 4 withheld this APPROVE for CI. It runs before
   * the person-mode step, and the posted review carries its note
   * (`withheldApprovalPosted`), which is what tells it from the person-mode
   * rule's COMMENT. Outside person mode `delivered_by` records it. */
  approval_withheld?: true;
  /** In memory only, never written by the posting scripts: the
   * daemon SYNTHESISED this receipt from a bot review carrying the round's
   * marker, because the shell never persisted its own. `intended_event` is
   * then only the posted event — what the session asked for is unknown — so
   * `decidedVerdictFromReceipt` reads no decision off a COMMENT here. */
  reconciled?: true;
}

/**
 * The terminal record of a review the shell route was forbidden to post:
 * posting guard 2 found the head already reviewed with no author reply since,
 * and refused before any receipt was prepared. It proves that no POST was
 * attempted — it is written only by the posting journal, only
 * before `prepare`, and the journal refuses to write it over
 * any attempted-post status — and it carries the standing mark the guard read,
 * so settlement restores state from evidence rather than from session prose.
 *
 * Deliberately a separate shape rather than a fourth `PostingReceiptStatus`:
 * it has no `actual_event` (nothing was posted), no payload hash and no
 * GitHub identity, and every consumer that handles it must say so by name.
 */
export interface GuardedNoopReceipt {
  version: 1;
  posting_key: string;
  marker: string;
  pr: number;
  round_no: number;
  head_sha: string;
  status: "skipped";
  skip_reason: "no-new-evidence";
  /** The event the session asked for; recorded for the audit, never applied. */
  intended_event: "APPROVE" | "REQUEST_CHANGES" | "COMMENT";
  /** Which mode the refusing script ran in. Audit only: a guard-2 refusal is a
   * no-op in either mode, and the record is accepted in either. */
  mode: "live" | "dryrun";
  skipped_at: string;
  standing_mark: StandingMarkSnapshot;
}

/** Everything the round's receipt file can legitimately hold. */
export type PostingOutcome = PostingReceipt | GuardedNoopReceipt;

export function postingReceiptPath(dir: string, pr: number, roundNo: number): string {
  return join(dir, `pr-${pr}-round-${roundNo}.json`);
}

/** The state GitHub reports for each review event it accepted: the one
 * mapping `postedEventOf` inverts and a confirmed receipt is checked against. */
export const STATE_OF_EVENT: Record<PostingReceipt["actual_event"], string> = {
  APPROVE: "APPROVED",
  REQUEST_CHANGES: "CHANGES_REQUESTED",
  COMMENT: "COMMENTED",
};

/** The event a submitted GitHub review state says was posted; undefined for
 * any other state (PENDING, DISMISSED) or none, which says nothing. */
export function postedEventOf(state: unknown): PostingReceipt["actual_event"] | undefined {
  const s = typeof state === "string" ? state.toUpperCase() : "";
  return (Object.keys(STATE_OF_EVENT) as PostingReceipt["actual_event"][]).find(
    (e) => STATE_OF_EVENT[e] === s,
  );
}

function event(value: unknown): PostingReceipt["actual_event"] | undefined {
  return value === "APPROVE" || value === "REQUEST_CHANGES" || value === "COMMENT"
    ? value
    : undefined;
}

function isoDate(value: unknown): value is string {
  return typeof value === "string" && Number.isFinite(Date.parse(value));
}

/** The identity fields every outcome shape shares, validated once. */
function identityOk(value: Partial<PostingReceipt | GuardedNoopReceipt>): boolean {
  return (
    value.version === 1 &&
    typeof value.posting_key === "string" &&
    value.marker === postingMarker(value.posting_key) &&
    typeof value.pr === "number" &&
    Number.isInteger(value.pr) &&
    typeof value.round_no === "number" &&
    Number.isInteger(value.round_no) &&
    typeof value.head_sha === "string" &&
    value.head_sha.length > 0
  );
}

/**
 * Parse a guarded no-op record, failing closed on every lookalike. Beyond the
 * shared identity, the standing mark inside must itself SATISFY guard 2 —
 * same head as the record, a decided or at least posted review, no author
 * reply at or after it, not an undecided NEEDS_HUMAN — because a record whose
 * own evidence says the guard would have let the post through is not a
 * guard-2 refusal, whatever its status field claims.
 */
function parseGuardedNoop(
  value: Partial<GuardedNoopReceipt> & { standing_mark?: Partial<StandingMarkSnapshot> },
): GuardedNoopReceipt | undefined {
  if (
    value.status !== "skipped" ||
    value.skip_reason !== "no-new-evidence" ||
    !event(value.intended_event) ||
    (value.mode !== "live" && value.mode !== "dryrun") ||
    !isoDate(value.skipped_at) ||
    !value.standing_mark ||
    typeof value.standing_mark !== "object"
  )
    return undefined;
  const recorded = value.standing_mark;
  if (
    typeof recorded.head_sha !== "string" ||
    recorded.head_sha.toLowerCase() !== value.head_sha!.toLowerCase() ||
    !isoDate(recorded.reviewed_at) ||
    !(recorded.verdict === null || typeof recorded.verdict === "string") ||
    !(recorded.posted_event === null || typeof recorded.posted_event === "string") ||
    !(
      recorded.round_no === null ||
      (typeof recorded.round_no === "number" && Number.isInteger(recorded.round_no))
    ) ||
    !(recorded.last_author_reply_at === null || isoDate(recorded.last_author_reply_at))
  )
    return undefined;
  // The guard-2 condition, re-derived from the record's own evidence. `>=`
  // reads an ambiguous same-millisecond reply as new evidence, exactly as
  // guards.ts does.
  if (
    recorded.last_author_reply_at !== null &&
    recorded.last_author_reply_at >= recorded.reviewed_at
  )
    return undefined;
  const asRow: ReviewedHeadRow = {
    pr: value.pr!,
    head_sha: recorded.head_sha,
    reviewed_at: recorded.reviewed_at,
    verdict: recorded.verdict ?? null,
    posted_event: recorded.posted_event ?? null,
    round_no: recorded.round_no ?? null,
    last_author_reply_at: recorded.last_author_reply_at ?? null,
  };
  // Read through the one interpretation: an undecided mark would not have
  // been refused by guard 2, so a record claiming it was is a lookalike.
  if (standingReview(asRow).kind === "undecided") return undefined;
  return {
    version: 1,
    posting_key: value.posting_key!,
    marker: value.marker!,
    pr: value.pr!,
    round_no: value.round_no!,
    head_sha: value.head_sha!,
    status: "skipped",
    skip_reason: "no-new-evidence",
    intended_event: value.intended_event!,
    mode: value.mode,
    skipped_at: value.skipped_at,
    standing_mark: snapshotMark(asRow),
  };
}

export function parsePostingReceipt(raw: string): PostingOutcome | undefined {
  try {
    const value = JSON.parse(raw) as Partial<PostingReceipt>;
    if (!value || typeof value !== "object" || !identityOk(value)) return undefined;
    if ((value as { status?: unknown }).status === "skipped")
      return parseGuardedNoop(value as Partial<GuardedNoopReceipt>);
    if (
      !event(value.intended_event) ||
      !event(value.actual_event) ||
      (value.status !== "prepared" &&
        value.status !== "confirmed" &&
        value.status !== "dryrun" &&
        value.status !== "deferred") ||
      (value.status === "deferred" && !isoDate(value.deferred_at)) ||
      (value.delivered_by !== undefined && value.delivered_by !== "daemon_retry") ||
      (value.person_mode !== undefined && value.person_mode !== true) ||
      (value.approval_withheld !== undefined && value.approval_withheld !== true) ||
      typeof value.payload_sha256 !== "string" ||
      !/^[a-f0-9]{64}$/.test(value.payload_sha256) ||
      !isoDate(value.prepared_at)
    )
      return undefined;
    if (value.status === "confirmed") {
      const expectedState =
        STATE_OF_EVENT[value.actual_event as PostingReceipt["actual_event"]] ??
        STATE_OF_EVENT.COMMENT;
      if (
        typeof value.gh_review_id !== "number" ||
        !Number.isInteger(value.gh_review_id) ||
        typeof value.gh_commit_id !== "string" ||
        value.gh_commit_id.toLowerCase() !== value.head_sha!.toLowerCase() ||
        value.gh_state !== expectedState ||
        !isoDate(value.confirmed_at)
      )
        return undefined;
    }
    return value as PostingReceipt;
  } catch {
    return undefined;
  }
}

/** Does a posted review's body carry guard 4's withheld-approval note for
 * this head (`withheldApprovalNote`, for any CI state that withholds)? */
function carriesWithheldNote(body: string | null | undefined, head: string): boolean {
  if (!body) return false;
  return (["red", "pending", "none"] as const).some(
    (state) =>
      body.includes(withheldApprovalNote(state, head)) ||
      body.includes(withheldApprovalNote(state, head.toLowerCase())),
  );
}

/** An APPROVE that GitHub holds as a COMMENT is a withheld approval: guard 4
 * softened it on the gate (on its own CI read, or on the state a daemon
 * delivery's CI pre-check carried there). Outside person mode that is the one
 * path that posts an approval as a COMMENT. In person mode every review is a
 * COMMENT, so only guard 4's own note in the posted review (`posted`) tells
 * it apart: guard 4 runs before the person-mode step, which leaves a COMMENT
 * as it is. Read the same way wherever the posted review is found: the
 * journal's and the outbox's confirmations and the verdict watcher's marker
 * reconciliation (`withheldApprovalFields`). */
export function withheldApprovalPosted(
  intended: PostingReceipt["intended_event"],
  actual: PostingReceipt["actual_event"],
  personMode: boolean,
  posted?: { body?: string | null; head: string },
): boolean {
  if (intended !== "APPROVE" || actual !== "COMMENT") return false;
  return !personMode || (posted !== undefined && carriesWithheldNote(posted.body, posted.head));
}

/** What a confirmed receipt records of a withheld approval
 * (`withheldApprovalPosted`): `delivered_by` outside person mode, as it
 * always did; `approval_withheld` in person mode, where `delivered_by` says
 * nothing of it (every deferred delivery carries it). */
export function withheldApprovalFields(
  intended: PostingReceipt["intended_event"],
  actual: PostingReceipt["actual_event"],
  personMode: boolean,
  posted: { body?: string | null; head: string },
): Pick<PostingReceipt, "delivered_by" | "approval_withheld"> {
  if (!withheldApprovalPosted(intended, actual, personMode, posted)) return {};
  return personMode ? { approval_withheld: true } : { delivered_by: "daemon_retry" };
}

/** An approval guard 4 withheld on the gate and GitHub holds as a COMMENT:
 * CI was not green at the head, on the state the daemon delivery's CI
 * pre-check carried there or on guard 4's own read. The session that wrote
 * the verdict file had finished long before (or posted before the softening),
 * so its verdict says APPROVE without `approval_withheld` — and the receipt
 * is the evidence that the approval was withheld: `delivered_by`, or in
 * person mode `approval_withheld` (`withheldApprovalFields`). */
export function retrySoftenedApproval(receipt: PostingReceipt): boolean {
  return (
    receipt.status === "confirmed" &&
    receipt.intended_event === "APPROVE" &&
    receipt.actual_event === "COMMENT" &&
    (receipt.person_mode === true
      ? receipt.approval_withheld === true
      : receipt.delivered_by === "daemon_retry")
  );
}

/** The events a session asks a posting script for under each verdict: a
 * change request through `post-review.sh REQUEST_CHANGES`; an approval through
 * `approve-pr.sh`, or `post-review.sh COMMENT` for one withheld for CI; an
 * undecided round (NEEDS_HUMAN) as a COMMENT. */
function intentFitsVerdict(
  intended: PostingReceipt["intended_event"],
  verdict: VerdictFile,
): boolean {
  if (verdict.verdict === "REQUEST_CHANGES") return intended === "REQUEST_CHANGES";
  if (verdict.verdict === "APPROVE")
    return intended === "APPROVE" || (intended === "COMMENT" && verdict.approval_withheld === true);
  return intended === "COMMENT";
}

export function receiptMatchesVerdict(receipt: PostingReceipt, verdict: VerdictFile): boolean {
  if (
    receipt.pr !== verdict.pr ||
    receipt.round_no !== verdict.round_no ||
    receipt.head_sha.toLowerCase() !== verdict.head_sha.toLowerCase()
  )
    return false;
  // Person mode posts every review as a COMMENT. A receipt synthesised from
  // GitHub knows nothing more than that; any other one is matched on what
  // the session asked for, as if it had been posted as asked — unless guard 4
  // withheld the approval, a COMMENT read as it is everywhere else.
  if (
    receipt.person_mode === true &&
    receipt.actual_event === "COMMENT" &&
    !retrySoftenedApproval(receipt)
  ) {
    if (receipt.reconciled === true) return true;
    const asAsked: PostingReceipt = { ...receipt, actual_event: receipt.intended_event };
    delete asAsked.person_mode;
    delete asAsked.delivered_by;
    delete asAsked.approval_withheld;
    return receiptMatchesVerdict(asAsked, verdict);
  }
  // What the session asked for, when the receipt knows it, must be what the
  // verdict posts: a COMMENT alone says little (guard 1 softens a
  // REQUEST_CHANGES to one, guard 4 an APPROVE), so a softened change request
  // never certifies an approval, nor a withheld approval a change request.
  if (receipt.reconciled !== true && !intentFitsVerdict(receipt.intended_event, verdict))
    return false;
  if (verdict.verdict === "REQUEST_CHANGES")
    return receipt.actual_event === "REQUEST_CHANGES" || receipt.actual_event === "COMMENT";
  if (verdict.verdict === "APPROVE" && retrySoftenedApproval(receipt)) return true;
  if (verdict.verdict === "APPROVE")
    return verdict.approval_withheld === true
      ? receipt.actual_event === "COMMENT"
      : receipt.actual_event === "APPROVE";
  return receipt.actual_event === "COMMENT";
}

/**
 * Does the guarded no-op's recorded standing mark still describe the LIVE
 * mark? Every field but the author-reply memory must agree: the reply memory
 * is allowed to have moved forward (an author replying after the refusal is
 * new evidence for the NEXT interaction, not a contradiction of this one),
 * but a mark re-stamped at another head, at another time, or with another
 * event since the refusal means state changed under the record, and the
 * record is then no authority for restoring anything.
 */
export function guardedNoopMatchesMark(
  noop: GuardedNoopReceipt,
  mark: ReviewedHeadRow | undefined,
): boolean {
  if (!mark) return false;
  const live = snapshotMark(mark);
  const recorded = noop.standing_mark;
  if (
    live.head_sha.toLowerCase() !== recorded.head_sha.toLowerCase() ||
    live.head_sha.toLowerCase() !== noop.head_sha.toLowerCase() ||
    live.reviewed_at !== recorded.reviewed_at ||
    live.verdict !== recorded.verdict ||
    live.posted_event !== recorded.posted_event ||
    live.round_no !== recorded.round_no
  )
    return false;
  // The live reply memory is the one field allowed to differ — but only
  // FORWARD. A reply the LIVE mark carries at or after the review and at or
  // before the recorded refusal means guard 2 would have answered "new
  // evidence" at that moment: whoever wrote this record did not read the mark
  // it claims to have read. Fail closed; the ordinary loud path takes over.
  const reviewedMs = Date.parse(live.reviewed_at);
  const skippedMs = Date.parse(noop.skipped_at);
  // A refusal cannot precede the review it refused on.
  if (skippedMs < reviewedMs) return false;
  const reply = live.last_author_reply_at;
  if (reply !== null) {
    const replyMs = Date.parse(reply);
    if (replyMs >= reviewedMs && replyMs <= skippedMs) return false;
  }
  return true;
}

export function readPostingReceipt(
  dir: string,
  pr: number,
  roundNo: number,
): PostingOutcome | undefined {
  try {
    return parsePostingReceipt(readFileSync(postingReceiptPath(dir, pr, roundNo), "utf8"));
  } catch {
    return undefined;
  }
}
