// Daemon-side ledger freshness enforcement.
//
// A prompt mandate to "rewrite your ledger at round end" is not reliably
// followed, so the daemon checks: after each verdicted round (once
// ledger-pin's mirror has had its chance, i.e. AFTER compactSession) it parses
// `state/ledgers/pr-<n>.md` and requires the header
// `LEDGER PR #<n> @ <round head sha>`.
//
// Stale/missing/wrong-PR ⇒ a queryable anomaly (`ledger_stale`) AND exactly
// ONE re-nudge wake through `wakeOrHold` telling the session to ONLY rewrite
// its ledger — no review work, no posting, no verdict file. A second stale
// detection for the same round never nudges again: it logs
// `ledger_stale_unresolved`, the grade that wakes the overseer (the session
// ignored its one nudge), once per nudge key; later checks at the same key
// are a quiet `ledger_stale_repeat` event. The once-mark is persisted BEFORE
// the inject, so even a crashed inject can never turn into a nudge loop.
//
// A recheck uphold (round-less) updates the ledger only "if the delta settled
// or re-opened a finding" (prompts/round-recheck.md), so on that path a header
// naming the head the PR was last reviewed at, or a head a recheck decided
// since (upheld, or requested changes at), is fresh too.
import { readFileSync } from "node:fs";
import type { StateStore } from "./state.js";
import { wakeOrHold } from "./wakes.js";

/** The mirrored snapshot's header (see packages/pi-plugin/extensions/ledger-pin.ts LEDGER_RE):
 * `LEDGER PR #<n> @ <sha>`. The sha is whatever the session wrote — often
 * abbreviated — so freshness accepts a ≥7-char hex prefix of the round head. */
export const LEDGER_HEADER_RE = /LEDGER\s+PR\s+#(\d+)\s*@\s*([0-9a-fA-F]+)/;

export type LedgerFreshness = "fresh" | "missing" | "unparseable" | "wrong_pr" | "stale_sha";

/** Minimum abbreviated-sha length accepted as a prefix of the round head. */
const MIN_SHA_PREFIX = 7;

/**
 * Classify a ledger snapshot against the round's PR + head. `null` content
 * means the file was missing/unreadable. Anything but "fresh" is enforced
 * identically (anomaly + capped nudge) — the distinction is for the record.
 */
export function classifyLedger(
  content: string | null,
  pr: number,
  headSha: string,
  alsoFresh: readonly string[] = [],
): LedgerFreshness {
  if (content === null) return "missing";
  const match = LEDGER_HEADER_RE.exec(content);
  if (!match) return "unparseable";
  if (Number(match[1]) !== pr) return "wrong_pr";
  const written = (match[2] as string).toLowerCase();
  const names = (sha: string): boolean => {
    const head = sha.toLowerCase();
    return written === head || (written.length >= MIN_SHA_PREFIX && head.startsWith(written));
  };
  return names(headSha) || alsoFresh.some(names) ? "fresh" : "stale_sha";
}

/** The heads a recheck uphold may find in the header besides its own: the head
 * of the PR's last verdicted round and every head a recheck decided since —
 * upheld, or requested changes at (that recheck re-opened a finding, so it
 * rewrote the ledger). */
export function upheldLedgerHeads(store: StateStore, pr: number): string[] {
  const reviewed = store
    .roundsFor(pr)
    .filter((r) => r.verdict !== null)
    .sort((a, b) => b.round_no - a.round_no)[0];
  const since = reviewed ? (reviewed.finished_at ?? reviewed.started_at) : null;
  return [...(reviewed?.head_sha ? [reviewed.head_sha] : []), ...store.recheckHeads(pr, since)];
}

/** Whether a numbered round's stale ledger already names work done after that
 * round: the PR's current head, or a head a recheck decided since the round
 * finished (an uphold, or a request_changes), other than the round's own. A
 * recheck at an idle push rewrites the ledger without opening a round, so no
 * later round row says so — and the PR may have moved past that head again
 * before the round's delayed check runs. */
function namesNewerWork(
  content: string | null,
  store: StateStore,
  pr: number,
  roundNo: number,
  roundHead: string,
): boolean {
  const round = store.roundsFor(pr).find((r) => r.round_no === roundNo);
  const since = round ? (round.finished_at ?? round.started_at) : null;
  const current = store.getPr(pr)?.head_sha;
  const newer = [
    ...(typeof current === "string" && current !== "" ? [current] : []),
    ...store.recheckHeads(pr, since),
  ].filter((head) => head.toLowerCase() !== roundHead.toLowerCase());
  return newer.some((head) => classifyLedger(content, pr, head) === "fresh");
}

/** The re-nudge wake. Explicitly bookkeeping-only: the rewrite arrives
 * OUTSIDE a round, and the session must not mistake it for review work. */
export function ledgerRewriteWake(pr: number, headSha: string): string {
  return [
    `LEDGER REFRESH — PR #${pr}`,
    `Your ledger snapshot (state/ledgers/pr-${pr}.md) is missing or stale for the round that just ended.`,
    `Rewrite ONLY your ledger block now, in this conversation, headed exactly: LEDGER PR #${pr} @ ${headSha}`,
    "Do NOT do any review work, do NOT post anything to GitHub, do NOT run passes, and do NOT write a verdict file — this is a bookkeeping rewrite only.",
  ].join("\n");
}

export interface LedgerCheckDeps {
  store: StateStore;
  /** Where the mirrored snapshot lives — sessions.ts ledgerPath(`pr-<n>`). */
  ledgerPathFor: (pr: number) => string;
  /** SessionHooks.inject — rides wakeOrHold, so a mid-round check holds. */
  inject: (pr: number, message: string) => Promise<void>;
  log?: (msg: string, extra?: unknown) => void;
}

export interface LedgerCheckTarget {
  pr: number;
  /** The verdicted round, when the caller has one (round end). Null for the
   * recheck-uphold path — the once-per-round key falls back to the head. */
  roundNo: number | null;
  headSha: string;
}

export type LedgerCheckResult = "fresh" | "nudged" | "already_nudged" | "superseded" | "closed";

/**
 * The enforcement step. Fresh ⇒ nothing. Otherwise: logAnomaly("ledger_stale")
 * every time, plus at most ONE nudge per round (per head on the round-less
 * recheck path). A check that newer work has already overtaken — a later
 * round, a ledger a recheck since rewrote at a newer head, or (round-less) a
 * newer PR head — is "superseded": the anomaly is still recorded, but no
 * nudge. A closed PR is "closed": its worker refuses every wake, so the miss
 * is recorded and nothing is nudged or marked.
 * Read failures are treated as "missing" — enforcement, not
 * crash — and the caller additionally wraps this in its own safe().
 */
export async function enforceLedgerFreshness(
  deps: LedgerCheckDeps,
  target: LedgerCheckTarget,
): Promise<LedgerCheckResult> {
  const { store, log } = deps;
  const { pr, roundNo, headSha } = target;
  const path = deps.ledgerPathFor(pr);
  let content: string | null = null;
  try {
    content = readFileSync(path, "utf8");
  } catch {
    content = null;
  }
  const freshness = classifyLedger(
    content,
    pr,
    headSha,
    roundNo === null ? upheldLedgerHeads(store, pr) : [],
  );
  if (freshness === "fresh") return "fresh";

  const detail = `ledger ${freshness} at ${path}: expected header "LEDGER PR #${pr} @ ${headSha}"`;
  log?.(`ledger: #${pr}${roundNo !== null ? ` round ${roundNo}` : ""} ${freshness}`, {
    path,
    head_sha: headSha,
  });

  // Closed: the worker refuses every wake into a closed PR's session
  // (worker-session-host.ts), so there is no one to rewrite the ledger. The
  // round tail is owed work, retried until it returns: checked BEFORE the
  // once-mark, so a nudge the close refused — the PR closed between the mark
  // and the inject — never reads, on that retry, as one the session ignored.
  if (store.getPr(pr)?.state === "closed") {
    store.logAnomaly("ledger_stale", pr, roundNo, detail);
    store.logEvent("ledger_check_closed", pr, { round_no: roundNo, head_sha: headSha, freshness });
    return "closed";
  }

  // Superseded: the check runs on a settle delay, and by then the PR's next
  // round may already have started (a fresh-head successor is promoted at
  // verdict time). That round owns the ledger now and has its own check; a
  // rewrite wake for THIS round would be held behind it and delivered after
  // it, demanding the older head's header over the newer snapshot. Newer work
  // is not always a round: a push at idle is a recheck, with no round row,
  // and a ledger it already rewrote at its head (the PR's head now, or one a
  // recheck decided since this round) is overtaken the same way. A
  // round-less (recheck) check is overtaken once the PR's head has moved
  // past the one it names. Keep the miss on record (the same quiet anomaly),
  // nudge nothing.
  const currentHead = store.getPr(pr)?.head_sha;
  const superseded =
    roundNo !== null
      ? store.roundsFor(pr).some((r) => r.round_no > roundNo) ||
        namesNewerWork(content, store, pr, roundNo, headSha)
      : typeof currentHead === "string" &&
        currentHead !== "" &&
        currentHead.toLowerCase() !== headSha.toLowerCase();
  if (superseded) {
    store.logAnomaly("ledger_stale", pr, roundNo, detail);
    store.logEvent("ledger_check_superseded", pr, {
      round_no: roundNo,
      head_sha: headSha,
      freshness,
    });
    return "superseded";
  }

  // Once-per-round cap: the mark is stamped BEFORE the inject, so no failure
  // mode ever nudges twice — the safety direction is "never a loop", and the
  // wake itself is best-effort on top of a durable anomaly record.
  const key = roundNo !== null ? `round-${roundNo}` : `head-${headSha}`;
  if (store.ledgerNudgeSent(pr, key)) {
    // Still stale AFTER the re-nudge: the session ignored its one nudge —
    // this grade WAKES the overseer (the severity map in src/anomalies.ts), first-detection
    // "ledger_stale" stays quiet (the nudge itself is the response). Raised
    // once per key: a later check at the same key has no new nudge to give,
    // so it is the quiet repeat event alone.
    if (!store.ledgerRepeatSeen(pr, key))
      store.logAnomaly("ledger_stale_unresolved", pr, roundNo, detail);
    store.logEvent("ledger_stale_repeat", pr, {
      key,
      round_no: roundNo,
      head_sha: headSha,
      freshness,
    });
    return "already_nudged";
  }
  store.logAnomaly("ledger_stale", pr, roundNo, detail);
  store.recordLedgerNudge(pr, key, { round_no: roundNo, head_sha: headSha, freshness });
  await wakeOrHold(
    { store, inject: deps.inject, ...(log ? { log } : {}) },
    pr,
    ledgerRewriteWake(pr, headSha),
    "ledger_stale",
  );
  return "nudged";
}
