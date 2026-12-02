// The two PR-row sync steps both ingestion paths share: the webhook receiver
// and the reconcile poll each refresh a tracked PR's head and each apply a
// close. One implementation, so a change to push recording or to the
// closure's durable ledger lands in both paths at once.
import { applyEvent, mergedOverBlock, type PrMeta } from "./statemachine.js";
import { ledgerFeedbackSignal } from "./feedback.js";
import type { StateStore } from "./state.js";

export type IngestSource = "webhook" | "reconcile";

interface ApplyOpts {
  botLogin?: string;
  now?: () => Date;
}

/** Apply a head/metadata refresh (`synchronize` or `track`) and publish the
 * `head_push` audit event when the head moved. Returns whether it did. The
 * caller owns the surrounding transaction. */
export function refreshPrHead(
  store: StateStore,
  pr: number,
  event: { type: "synchronize" } | { type: "track" },
  meta: PrMeta,
  opts: ApplyOpts,
  source: IngestSource,
): boolean {
  const before = store.getPr(pr);
  const result = applyEvent(store, pr, event, meta, opts);
  const changed =
    !result.skipped && before !== undefined && !!meta.head_sha && before.head_sha !== meta.head_sha;
  if (changed) store.logEvent("head_push", pr, { head_sha: meta.head_sha, source });
  return changed;
}

/** Apply a close and ledger it: the `pr_closed` event (a merge carries
 * GitHub's own time), the cleared review requests, and the durable
 * merged-over-block signal, all under the closure's own transaction. An
 * already-closed PR gets the idempotent replay (`replayClosed`, with empty
 * metadata) or nothing. The caller owns the transaction. */
export function applyPrClosure(
  store: StateStore,
  pr: number,
  closure: {
    meta: PrMeta;
    merged: boolean;
    mergedAt?: string | null | undefined;
    /** The webhook path also withdraws the PR's open review requests. */
    clearRequests: boolean;
  },
  opts: ApplyOpts,
  source: IngestSource,
  ledger: { timezone: string; now?: Date; memoryEnabled: boolean; memoryOffNote?: string },
  replayClosed: boolean,
): void {
  const priorState = store.getPr(pr)?.state;
  if (priorState === "closed") {
    if (replayClosed) applyEvent(store, pr, { type: "closed" }, {}, opts);
    return;
  }
  const result = applyEvent(store, pr, { type: "closed" }, closure.meta, opts);
  if (result.skipped) return;
  store.logEvent("pr_closed", pr, {
    merged: closure.merged,
    ...(closure.merged && closure.mergedAt ? { merged_at: closure.mergedAt } : {}),
    source,
  });
  if (closure.clearRequests) store.clearReviewRequests(pr, "pr-closed");
  if (mergedOverBlock(closure.merged, priorState))
    ledgerFeedbackSignal(store, { kind: "merged_over_block", pr }, ledger);
}
