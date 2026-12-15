// Operator recovery for a PR whose normal durable ownership protocol stopped
// making progress. This is deliberately outside dispatch: it fences
// the one sticky Pi first, repairs only that PR's command slot, then asks the
// ordinary pump to decide what work is actually eligible.
import { asyncCommandEffect, commandEffectKey } from "./commandeffects.js";
import { ovSessionIdForPr } from "./memory/ovsession.js";
import { verifiedPayload } from "./session-command-payload.js";
import type { GateResult } from "@quickchatai/pi-quickreview/src/gate.js";
import type { PrStateRow, ReviewFailureRow, StateStore } from "./state.js";

export type OperatorRecoveryMode = "rerun-round" | "restart-session";

export interface OperatorRecoveryDeps {
  /** Trusted watcher delivery identity, stable across retries. */
  deliveryKey?: string;
  store: StateStore;
  pump: () => Promise<void>;
  /** Required for restart-session. It must return only after the old Pi can no
   * longer acknowledge or consume the durable command slot. */
  killSession?: (pr: number) => Promise<void>;
  /** Does a worker of this PR run now (its lease, confirmed by the process
   * table — src/workerliveness.ts)? null = could not be asked. A running worker
   * is a live owner beside the command rows: `rerun-round` refuses it, and
   * `restart-session` releases ownership only once none runs. Absent = the
   * caller has no worker host to ask. */
  workerRuns?: (pr: number) => boolean | null;
  /** Worker-hosted PRs only: a fresh worker RESUMES the newest JSONL, so
   * restart-session must rotate it away or it would resume the very conversation
   * the operator is replacing. Called once the old worker is proven gone and before
   * the blocking command is released; returns the undo, run if the release fails.
   * The tmux host births a fresh session after a kill and needs none. */
  rotateSession?: (pr: number) => Promise<() => void> | (() => void);
  /** What the recovery is recorded as when the operator did not ask for it:
   * the daemon's own lift of a parked review (`tendParkedReviews`). Absent:
   * the mode. */
  recordedAs?: string;
  now?: () => Date;
}

export interface OperatorRecoveryResult {
  [key: string]: unknown;
  ok: boolean;
  reason?: string;
  requeued?: number;
  redispatched?: boolean;
  no_op_state?: string;
  blocking_command?: string;
  recovery_hold_cleared?: string;
  migration_precheck_mark_repaired?: boolean;
  cancelled_rounds?: number[];
  cancelled_session_commands?: string[];
  recovered_wakes?: number;
  exact_head_retired?: boolean;
  restored_state?: "awaiting_author" | "tracked";
}

/**
 * Recover one PR through the same state machine the normal command handlers
 * use. `rerun-round` is non-destructive and therefore refuses a live durable
 * owner. `restart-session` is the operator's explicit destructive override:
 * unlike automatic missing-receipt recovery, it may kill an ambiguously busy
 * conversation, but it fences that owner, verifies the immutable payload, and
 * transactionally preserves non-round work before releasing ownership.
 */
export async function recoverPrForOperator(
  deps: OperatorRecoveryDeps,
  pr: number,
  mode: OperatorRecoveryMode,
): Promise<OperatorRecoveryResult> {
  return asyncCommandEffect(deps.store, commandEffectKey(mode, deps.deliveryKey, pr), () =>
    recoverPrForOperatorNow(deps, pr, mode),
  );
}

/** Why a host lease (a takeover or a debug round, src/takeover.ts and
 * src/debuground.ts) holds the PR's session, or null when none does. */
function paneHolds(store: StateStore, pr: number): string | null {
  const lease = store.hostLease(pr);
  if (!lease) return null;
  return (
    `PR #${pr} is under a ${lease.kind} lease (${lease.holder}, ${lease.state}): its pane holds ` +
    `the session; release it first (qcr release ${pr})`
  );
}

async function recoverPrForOperatorNow(
  deps: OperatorRecoveryDeps,
  pr: number,
  mode: OperatorRecoveryMode,
): Promise<OperatorRecoveryResult> {
  const row = deps.store.getPr(pr);
  if (!row) return { ok: false, reason: `unknown PR #${pr}` };
  if (row.state === "closed") return { ok: false, reason: `PR #${pr} is closed` };

  // A takeover or debug pane works in the PR's JSONL itself, beside no worker:
  // the worker fence cannot end it, so a rotation would move the file from
  // under a writer, and the release below would cancel a debug pane's round.
  // The lease's own release ends the pane and proves it gone.
  if (mode === "restart-session") {
    const held = paneHolds(deps.store, pr);
    if (held !== null) return { ok: false, reason: held };
  }

  const blockers = deps.store.blockingSessionCommandsForPr(pr);
  if (mode === "rerun-round") {
    const runs = deps.workerRuns?.(pr);
    if (runs === true || runs === null)
      return {
        ok: false,
        reason:
          runs === true
            ? `PR #${pr} has a running worker; use restart-session to fence it`
            : `PR #${pr}: worker leases could not be read; use restart-session to fence it`,
      };
  }
  if (mode === "rerun-round" && blockers.length > 0) {
    return {
      ok: false,
      reason: `PR #${pr} is owned by session command ${blockers[0]!.id}; use restart-session to fence it`,
      blocking_command: blockers[0]!.id,
    };
  }

  // The worker crash-loop breaker parked this PR after repeated worker
  // failures; either lever is the operator's word that it may run again.
  const by = deps.recordedAs ?? mode;
  if (deps.store.clearWorkerBreaker(pr)) deps.store.logEvent("worker_unparked", pr, { by });

  const failure = deps.store.openReviewFailure(pr);
  if (
    mode === "rerun-round" &&
    failure?.stage === "posting_receipt" &&
    failure.command_id !== null &&
    failure.round_id !== null &&
    failure.round_no !== null &&
    failure.head_sha !== ""
  ) {
    const retired = deps.store.resolveExactHeadReviewedFailure({
      pr,
      incident_id: failure.incident_id,
      command_id: failure.command_id,
      round_id: failure.round_id,
      round_no: failure.round_no,
      head_sha: failure.head_sha,
    });
    if (retired.kind === "blocked") return { ok: false, reason: retired.reason };
    if (retired.kind === "resolved") {
      return {
        ok: true,
        redispatched: false,
        exact_head_retired: true,
        restored_state: retired.restored_state,
        recovery_hold_cleared: retired.incident_id,
      };
    }
  }

  let reset: { cancelled_command_ids: string[]; recovered_wake_ids: number[] } = {
    cancelled_command_ids: [],
    recovered_wake_ids: [],
  };
  if (mode === "restart-session") {
    if (!deps.killSession) return { ok: false, reason: "restart-session kill hook unavailable" };

    const payloads: Array<{ command: (typeof blockers)[number]; text: string }> = [];
    for (const command of blockers) {
      const read = verifiedPayload(command, `session command ${command.id} payload`);
      if (!read.ok) return { ok: false, reason: read.why };
      const payload = read.payload;
      const text = payload.toString("utf8");
      if (!Buffer.from(text, "utf8").equals(payload)) {
        return {
          ok: false,
          reason: `session command ${command.id} payload is not UTF-8; refusing byte-changing recovery`,
        };
      }
      payloads.push({ command, text });
    }

    await deps.killSession(pr);
    // The kill's own answer is not the proof: the lease and the process table
    // are. A worker still running could append to the JSONL beside a fresh one.
    if (deps.workerRuns && deps.workerRuns(pr) !== false)
      return {
        ok: false,
        reason: `PR #${pr}: a worker still runs after the fence; ownership unchanged`,
      };

    // A pane granted while the kill was in flight holds the session now.
    const held = paneHolds(deps.store, pr);
    if (held !== null) return { ok: false, reason: `${held}; ownership unchanged` };

    // Keep the blocker in SQLite until the old session is rotated away; if
    // the exact blocker set changed while kill was in flight, the CAS below
    // refuses and the rotation is put back.
    let unrotate: (() => void) | undefined;
    try {
      if (deps.rotateSession) unrotate = await deps.rotateSession(pr);
      reset = deps.store.cancelBlockingSessionCommandsForOperator(
        pr,
        payloads
          .filter(({ command }) => command.kind !== "round" && command.kind !== "answer")
          .map(({ command, text }) => ({ id: command.id, payload: text })),
        "restart-session",
        blockers.map((command) => command.id),
      );
    } catch (error) {
      unrotate?.();
      throw error;
    }
  }

  const current = deps.store.getPr(pr) ?? row;
  const migrationMarkRepaired =
    failure?.stage === "posting_receipt"
      ? deps.store.repairMigrationPrecheckReviewedHead(pr)
      : false;
  const cancelled = deps.store.cancelRunningRounds(pr, by);
  const recoveredFailure = deps.store.recoverReviewFailure(pr, by);
  const successor = deps.store.successorFor(pr);
  if (successor) deps.store.promoteSuccessor(pr);
  // A human may explicitly retrigger the unchanged head while old receipt debt
  // waits for recovery — or while restart-session awaited the kill. It is
  // already queued; replacing its timestamp and provenance with an
  // operator-system trigger would erase that new request. Read the row as it
  // is now, not as it was before the kill.
  else if (!(
    current.state === "queued" &&
    current.trigger_ts !== null &&
    current.trigger_provenance === "human"
  )) {
    deps.store.queuePrForOperatorRecovery(pr, (deps.now ?? (() => new Date()))().toISOString());
  }
  // The operator's word is a fresh request: a self-requeue's backoff no longer
  // holds the queued row, whose FIFO identity was kept above.
  deps.store.liftSelfRequeueBackoff(pr, by);

  await deps.pump();
  const after = deps.store.getPr(pr);
  const redispatched = deps.store.hasRunningRound(pr);
  const base = {
    requeued: pr,
    redispatched,
    ...(recoveredFailure ? { recovery_hold_cleared: recoveredFailure.incident_id } : {}),
    ...(migrationMarkRepaired ? { migration_precheck_mark_repaired: true } : {}),
    ...(cancelled.length > 0 ? { cancelled_rounds: cancelled } : {}),
    ...(reset.cancelled_command_ids.length > 0
      ? { cancelled_session_commands: reset.cancelled_command_ids }
      : {}),
    ...(reset.recovered_wake_ids.length > 0
      ? { recovered_wakes: reset.recovered_wake_ids.length }
      : {}),
  };
  if (!redispatched) {
    const blocker = deps.store.blockingSessionCommand(ovSessionIdForPr(pr));
    const held = deps.store.heldWakes(pr).length;
    return {
      ok: false,
      ...base,
      reason: blocker
        ? `PR #${pr} remains queued behind session command ${blocker.id} (${blocker.status})`
        : held > 0
          ? `PR #${pr} remains queued behind ${held} held conversational wake(s)`
          : `PR #${pr} has no running round after ${mode} (state=${after?.state ?? "missing"})`,
      no_op_state: after?.state ?? "missing",
      ...(blocker ? { blocking_command: blocker.id } : {}),
    };
  }
  return { ok: true, ...base };
}

// ---- a review parked for the operator ---------------------------------------
//
// A FAILED_LOUD incident whose next action is the operator's (`operator_unwedge`)
// holds the PR's review. Two rules keep that hold from being silent or final:
// the pull request is told, once per incident, and new evidence lifts the hold
// (a new head always; a person's fresh request unless a review may already be
// on GitHub for the head), each piece of evidence once.

/** The stages that fail with a review possibly on GitHub already: redoing the
 * round at the same head could post a second one. */
const MAYBE_POSTED_STAGES: ReadonlySet<string> = new Set([
  "posting_receipt",
  "posted_without_verdict",
]);

/** Why the review could not be completed, in a sentence for the PR's author. */
const PARK_REASONS: Readonly<Record<string, string>> = {
  command_start: "the review session did not start",
  first_pass_start: "the review did not get under way",
  passes_incomplete: "parts of the review did not finish",
  parent_finalize: "the review did not finish writing its result",
  settled_without_verdict: "the review ended without reaching a result",
  running_hard_bound: "the review ran out of time",
  round_deadline: "the review ran out of time",
  provider_unavailable: "the model provider was unavailable",
  malformed_verdict: "the result of the review could not be read",
  posting_receipt: "it could not be confirmed whether the review was posted",
  posted_without_verdict: "the result of the review was not recorded",
  session_command: "a message to the review session could not be delivered",
};

/** A review may already be on GitHub for the failed round: its stage says so,
 * or the round has posting linkage on record. */
function reviewMaybePosted(store: StateStore, failure: ReviewFailureRow): boolean {
  if (MAYBE_POSTED_STAGES.has(failure.stage)) return true;
  if (failure.round_id === null) return false;
  const round = store.db
    .prepare("SELECT posted_at, gh_review_id FROM rounds WHERE id=?")
    .get(failure.round_id) as { posted_at: string | null; gh_review_id: number | null } | undefined;
  return round !== undefined && (round.posted_at !== null || round.gh_review_id !== null);
}

/** What the pull request is told of a parked review. Plain words only: no
 * command id, no stage name, no error text. */
export function parkedReviewComment(
  failure: Pick<ReviewFailureRow, "stage" | "head_sha">,
  maybePosted: boolean,
): string {
  const reason = PARK_REASONS[failure.stage] ?? "the review round failed repeatedly";
  const commit = failure.head_sha ? ` for commit \`${failure.head_sha.slice(0, 7)}\`` : "";
  return maybePosted
    ? `The automatic review of this pull request could not be completed${commit}: ${reason}. ` +
        "It will be tried again when a new commit is pushed."
    : `The automatic review of this pull request could not be completed, and nothing was posted${commit}: ${reason}. ` +
        "It will be tried again when a new commit is pushed or a review is requested again.";
}

export interface ParkedReviewDeps {
  store: StateStore;
  /** The conversation comment, through the gate (`create_issue_comment`:
   * GitHubAdapter.createIssueComment). Absent: the pull request is told
   * nothing. */
  comment?: (pr: number, body: string, note: string) => Promise<GateResult>;
  /** restart-session's own hooks. Without a kill hook nothing is lifted: a
   * fresh round is never started beside a session that cannot be ended. */
  recovery?: Pick<OperatorRecoveryDeps, "killSession" | "workerRuns" | "rotateSession">;
  now?: () => Date;
  log?: (msg: string) => void;
}

/** Attempts to say a parked review on its pull request that may throw before
 * the daemon stops trying for that incident. */
const PARKED_COMMENT_MAX_FAILURES = 3;

/** The evidence that lifts this parked review now, unspent, or undefined. */
function parkEvidence(
  store: StateStore,
  failure: ReviewFailureRow,
  row: PrStateRow,
  maybePosted: boolean,
): { kind: "new-head" | "new-request"; key: string } | undefined {
  const found: Array<{ kind: "new-head" | "new-request"; key: string }> = [];
  if (row.head_sha && failure.head_sha && row.head_sha !== failure.head_sha)
    found.push({ kind: "new-head", key: `head:${row.head_sha}` });
  if (!maybePosted) {
    const request = store.humanRequestSinceFailure(failure.pr, failure.incident_id);
    if (request !== undefined) found.push({ kind: "new-request", key: `request:${request}` });
  }
  return found.find((e) => !store.parkLiftSpent(failure.pr, e.key));
}

/**
 * One pass over the reviews parked for the operator, run before the dispatch
 * pump reads the queue.
 *
 * LIFT. A parked review whose PR has a new head, or a person's request newer
 * than the failure, is recovered as the operator's `restart-session` recovers
 * it (the worker breaker unparked, the old session ended and rotated away,
 * the incident closed, the PR queued), recorded as `auto-restart:new-head` or
 * `auto-restart:new-request`; the pump then dispatches the round on a fresh
 * session. A request does not lift a failure that may have left a review on
 * GitHub: that waits for a new head or the operator. Each piece of evidence
 * is spent by its attempt (`review_park_lifted`), so a review that parks
 * again on the same head or the same request stays parked. A paused PR, a
 * draining bot and a session under a takeover or debug lease are left as
 * they are, with the evidence unspent.
 *
 * SAY. A review that stays parked is said once on its open pull request, per
 * incident (`review_parked_comment`). Dry-run and the posting guards are the
 * gate's; a post that throws is logged, tried again on a later pass at most
 * `PARKED_COMMENT_MAX_FAILURES` times, and never reaches the caller.
 */
export async function tendParkedReviews(
  deps: ParkedReviewDeps,
): Promise<{ lifted: number[]; said: number[] }> {
  const { store } = deps;
  const log = deps.log ?? ((): void => {});
  const lifted: number[] = [];
  const said: number[] = [];
  for (const failure of store.openReviewFailures()) {
    if (failure.next_action !== "operator_unwedge") continue;
    const row = store.getPr(failure.pr);
    if (!row || row.state === "closed") continue;
    const maybePosted = reviewMaybePosted(store, failure);

    const evidence = parkEvidence(store, failure, row, maybePosted);
    const held =
      row.paused !== 0 ||
      store.drainState().draining ||
      store.hostLease(failure.pr) !== undefined;
    if (evidence && deps.recovery?.killSession && !held) {
      const recovery = `auto-restart:${evidence.kind}`;
      let reason: string | undefined;
      try {
        await recoverPrForOperator(
          {
            store,
            pump: async () => {},
            ...deps.recovery,
            recordedAs: recovery,
            ...(deps.now ? { now: deps.now } : {}),
          },
          failure.pr,
          "restart-session",
        );
      } catch (error) {
        reason = String(error);
      }
      const ok = store.openReviewFailure(failure.pr)?.incident_id !== failure.incident_id;
      store.logEvent("review_park_lifted", failure.pr, {
        incident_id: failure.incident_id,
        evidence: evidence.key,
        recovery,
        ok,
        ...(reason !== undefined ? { reason: reason.slice(0, 300) } : {}),
      });
      log(
        `parked review: #${failure.pr} ${ok ? "recovered" : "not recovered"} on ${evidence.key.slice(0, 20)} (${recovery})`,
      );
      if (ok) {
        lifted.push(failure.pr);
        continue;
      }
    }

    if (!deps.comment) continue;
    const record = store.parkedCommentRecord(failure.pr, failure.incident_id);
    if (record.said || record.failures >= PARKED_COMMENT_MAX_FAILURES) continue;
    try {
      const result = await deps.comment(
        failure.pr,
        parkedReviewComment(failure, maybePosted),
        `tell PR #${failure.pr} its review could not be completed`,
      );
      // A guard that could not read the PR sent nothing and decided nothing:
      // that is a failed attempt, tried again, not the gate's answer.
      if (result.blocked === "pr-unreadable")
        throw new Error("the posting guard could not read the pull request");
      store.logEvent("review_parked_comment", failure.pr, {
        incident_id: failure.incident_id,
        head_sha: failure.head_sha,
        stage: failure.stage,
        executed: result.executed,
        ...(result.blocked !== undefined ? { blocked: result.blocked } : {}),
      });
      said.push(failure.pr);
    } catch (error) {
      store.logEvent("review_parked_comment_failed", failure.pr, {
        incident_id: failure.incident_id,
        error: String(error).slice(0, 300),
      });
      log(`parked review: could not tell #${failure.pr}: ${String(error)}`);
    }
  }
  return { lifted, said };
}
