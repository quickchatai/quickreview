// Durable delivery of finished session reviews. This is NOT a round retry:
// payloads survive sessions/restarts and every resend uses the guarded adapter.
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { join } from "node:path";
import {
  ciBlocksApproval,
  classifyCi,
  type CheckSummary,
} from "@quickchatai/pi-quickreview/src/cigate.js";
import {
  DEADLINE_PASSED,
  type GateResult,
  type MutationIntent,
} from "@quickchatai/pi-quickreview/src/gate.js";
import {
  classifyGitHubFailure,
  type GitHubFailure,
} from "@quickchatai/pi-quickreview/src/githubcore.js";
import { anchorRejectionOf, bodyOnlyPayload } from "./diffplacement.js";
import { inlineCommentFault } from "./posting.js";
import type { PostingRetryRow } from "./state.js";
import {
  postingMarker,
  postedEventOf,
  postingReceiptPath,
  readPostingReceipt,
  roundPostingKey,
  withheldApprovalFields,
  type PostingReceipt,
} from "./posting-receipt.js";

/** The review events a posting may intend or land as: the one vocabulary the
 * job reader, the journal and the confirmation share. */
export const REVIEW_EVENTS: readonly string[] = ["APPROVE", "REQUEST_CHANGES", "COMMENT"];
/** The sha256 of a payload as JSON: the one hash the job, journal and receipt agree on. */
export const payloadHash = (payload: unknown): string =>
  createHash("sha256").update(JSON.stringify(payload)).digest("hex");

export interface PostingJob {
  version: 1;
  posting_key: string;
  repo: string;
  mode: "live" | "dryrun";
  pr: number;
  round_no: number;
  head_sha: string;
  intended_event: PostingReceipt["intended_event"];
  payload: {
    commit_id: string;
    event: PostingReceipt["actual_event"];
    body: string;
    comments?: unknown[];
  };
  payload_sha256: string;
  /** The hash of the payload as first queued by the journal (immutable). */
  source_sha256?: string;
  status: "pending" | "done" | "failed";
  attempts: number;
  created_at: string;
  next_attempt_at: string;
  attempted_at?: string;
  negative_at?: string;
  last_error?: string;
  /** Set by `PostingJournal.defer` — the session's POST got a
   * 5xx or no answer and no review carried the marker. The first failure;
   * the daemon's retry schedule (state.db `posting_retries`) runs from it. */
  deferred_at?: string;
  /** How many of the counted attempts ended with NO POST sent. Deferred
   * retry: of the ledger's attempts (a failed marker read, a gate read that
   * could not read the PR or its CI, a rate-limit refusal); they do not use
   * up the POST attempts, and while they happen the retry window stretches
   * (see `DEFERRED_READ_WINDOW_FACTOR`). Ordinary delivery: of `attempts`,
   * those the gate or the CI pre-check held before any POST
   * (`pr-unreadable`), so an exhausted job never claims a POST it did not
   * send. A deferral starts the count afresh. */
  unposted_attempts?: number;
  /** GitHub asked for a wait (`Retry-After`, a rate-limit reset) that ends
   * here. Deferred retry: no attempt — read or POST — runs before it, and the
   * retry window's end still exhausts the job on time. Ordinary delivery: the
   * window's end expires the job without a read while it holds; a wait that
   * is only the outbox's own backoff is not recorded here, so the marker is
   * read before such a job expires. */
  not_before?: string;
  /** The ordinary delivery's window ran out (`failed` with this set): the
   * terminal proof the verdict watcher's posting proof reads as `exhausted`,
   * loud on every path and never a requeue. A POST attempted earlier may
   * still have landed; only GitHub's marker says. */
  exhausted_at?: string;
}
/** A delivery's answer: the gate's, plus the wait GitHub asked for when a read
 * the delivery depends on was refused for now (`pr-unreadable`). */
export type DeliveryResult = GateResult & { retryAfterMs?: number };

/** The wait GitHub asked for behind a `pr-unreadable` delivery: the CI
 * pre-check's (`retryAfterMs`), else the posting guard's own failed PR read
 * (`blockedBy`). */
function requestedWaitMs(result: DeliveryResult): number | undefined {
  return result.retryAfterMs ?? result.blockedBy?.retryAfterMs;
}
/** A delivery's own refusal (`blocked`): the round stopped owing the posting
 * while a read the delivery makes before its POST was in flight (an
 * operator's `u` during an approval's CI read). Nothing was sent. */
export const NOT_OWED = "round-not-owed";
export interface PostingDeliveryAdapter {
  /** `owed`, when given, is asked again right before the POST, after every
   * read the delivery makes first; false answers `NOT_OWED`, nothing sent.
   * `deadlineMs`, when given, is the send window's end, carried to the gate
   * (MutationIntent.deadlineMs): a POST whose reads — the CI pre-check, the
   * gate's own guard reads — ran past it is not sent (`DEADLINE_PASSED`). */
  createReview(
    pr: number,
    payload: PostingJob["payload"],
    owed?: () => boolean,
    deadlineMs?: number,
  ): Promise<DeliveryResult>;
  /** The deferred-posting retry's POST — the adapter's createReview
   * through the ONE gate with `postingRetry` set, so guard 5 lets it post at
   * its original commit_id and every other guard (4's softening included)
   * applies as it does on any gated review. Absent ⇒ no deferred retry. */
  createDeferredReview?(
    pr: number,
    payload: PostingJob["payload"],
    postingKey: string,
    owed?: () => boolean,
    deadlineMs?: number,
  ): Promise<DeliveryResult>;
  listReviewsFull(pr: number): Promise<
    Array<{
      id: number;
      user: string;
      state: string;
      body: string;
      commit_id: string;
      submitted_at: string | null;
    }>
  >;
}

/** `<pid> <start time> <boot id>`, the owner record a posting lock holds
 * (the journal's and the outbox's alike): a reused pid after a container
 * restart is not mistaken for the owner. Undefined where procfs cannot be
 * read for `pid`. */
export function ownerRecord(pid: number): string | undefined {
  try {
    const start = readFileSync(`/proc/${pid}/stat`, "utf8").split(") ")[1]!.split(" ")[19];
    const boot = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
    return `${pid} ${start} ${boot}`;
  } catch {
    return undefined;
  }
}

/** How a lock's owner is asked whether it lives: its owner record from
 * procfs (undefined where procfs cannot be read for it), and signal 0 to its
 * pid (throws ESRCH when there is no such process). */
export interface OwnerProbe {
  record(pid: number): string | undefined;
  signal(pid: number): void;
}

export const PROC_PROBE: OwnerProbe = {
  record: ownerRecord,
  signal: (pid) => void process.kill(pid, 0),
};

/** Does the owner a lock's `pid` file records still live? False only once
 * its death is established: a full record (`<pid> <start> <boot>`) whose
 * pid procfs shows as another process (a reused pid), or a pid signal 0
 * answers ESRCH. A pid-only record, or a full one procfs cannot read (a host
 * with no /proc), is asked by signal 0 and never assumed dead; any other
 * answer (EPERM: someone's live process) is a live owner. A record with no
 * usable pid names no owner. */
export function lockOwnerAlive(recorded: string, probe: OwnerProbe = PROC_PROBE): boolean {
  const pid = Number(recorded.split(" ")[0]);
  if (recorded === "" || !Number.isInteger(pid) || pid <= 0) return false;
  if (recorded.includes(" ")) {
    const live = probe.record(pid);
    if (live !== undefined) return live === recorded;
  }
  try {
    probe.signal(pid);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

// Same fsync + rename protocol as the posting journal. File and directory sync
// are both required: a saved retry schedule must outlive a container restart.
export function writePostingFile(path: string, value: unknown): void {
  const temp = `${path}.tmp-${randomUUID()}`;
  const fd = openSync(temp, "wx", 0o600);
  try {
    writeFileSync(fd, JSON.stringify(value, null, 2) + "\n");
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(temp, path);
  const parent = openSync(join(path, ".."), "r");
  try {
    fsyncSync(parent);
  } finally {
    closeSync(parent);
  }
}
/** The replayable job file of one PR round, in the posting-receipts dir. */
export function jobPath(dir: string, pr: number, round: number): string {
  return join(dir, `pr-${pr}-round-${round}.outbox.json`);
}
export function readPostingJob(path: string): PostingJob | undefined {
  try {
    const j = JSON.parse(readFileSync(path, "utf8")) as PostingJob;
    if (
      j.version !== 1 ||
      !Number.isInteger(j.pr) ||
      j.pr < 1 ||
      !Number.isInteger(j.round_no) ||
      j.round_no < 1 ||
      typeof j.head_sha !== "string" ||
      j.posting_key !== roundPostingKey(j.pr, j.round_no, j.head_sha) ||
      typeof j.repo !== "string" ||
      !["live", "dryrun"].includes(j.mode) ||
      !["pending", "done", "failed"].includes(j.status) ||
      !Number.isInteger(j.attempts) ||
      j.attempts < 0 ||
      !Number.isFinite(Date.parse(j.next_attempt_at)) ||
      !Number.isFinite(Date.parse(j.created_at)) ||
      (j.attempted_at !== undefined && !Number.isFinite(Date.parse(j.attempted_at))) ||
      (j.negative_at !== undefined && !Number.isFinite(Date.parse(j.negative_at))) ||
      (j.deferred_at !== undefined && !Number.isFinite(Date.parse(j.deferred_at))) ||
      (j.not_before !== undefined && !Number.isFinite(Date.parse(j.not_before))) ||
      (j.exhausted_at !== undefined && !Number.isFinite(Date.parse(j.exhausted_at))) ||
      (j.unposted_attempts !== undefined &&
        (!Number.isInteger(j.unposted_attempts) || j.unposted_attempts < 0)) ||
      !REVIEW_EVENTS.includes(j.intended_event) ||
      !j.payload ||
      j.payload.commit_id !== j.head_sha ||
      !REVIEW_EVENTS.includes(j.payload.event) ||
      typeof j.payload.body !== "string" ||
      !j.payload.body.includes(postingMarker(j.posting_key)) ||
      (j.payload.comments !== undefined && !Array.isArray(j.payload.comments)) ||
      j.payload_sha256 !== payloadHash(j.payload) ||
      (j.payload.event !== j.intended_event && j.payload.event !== "COMMENT")
    )
      return undefined;
    if (j.payload.comments?.some((raw) => inlineCommentFault(raw) !== null)) return undefined;
    return j;
  } catch {
    return undefined;
  }
}
/** The reviews by one of `botLogins` at `head` that carry `key`'s posting
 * marker: the one identity rule the immediate handoff and the outbox share. */
export function markedReviewsOf<T extends { user: string; commit_id: string; body: string }>(
  reviews: readonly T[],
  botLogins: readonly string[],
  head: string,
  key: string,
): T[] {
  return reviews.filter(
    (r) =>
      botLogins.includes(r.user) &&
      r.commit_id.toLowerCase() === head.toLowerCase() &&
      r.body.includes(postingMarker(key)),
  );
}
export function pendingPosting(dir: string, pr: number, round: number, key: string): boolean {
  const j = readPostingJob(jobPath(dir, pr, round));
  return j?.posting_key === key && j.status === "pending";
}
/** The outbox's own eligibility: the only jobs its tick ever processes. A
 * pending job outside it — a dry-run snapshot, another repo's — is never
 * delivered by this daemon. (The tick also never runs on a dry-run daemon.) */
export function outboxProcesses(job: PostingJob, repo: string): boolean {
  return job.status === "pending" && job.mode === "live" && job.repo === repo;
}
/** A pending job for this round and posting key that this daemon's outbox
 * will deliver — {@link pendingPosting} narrowed by {@link outboxProcesses}. */
export function deliverablePosting(
  dir: string,
  pr: number,
  round: number,
  key: string,
  repo: string,
): boolean {
  const j = readPostingJob(jobPath(dir, pr, round));
  return j?.posting_key === key && outboxProcesses(j, repo);
}
/**
 * The CI pre-check every daemon delivery of an APPROVE carries: the ordinary
 * outbox's replay and the deferred retry alike. The checks at the payload's
 * commit are read BEFORE the gate, and what the read saw decides:
 *  - it failed (after the adapter's own retries): `pr-unreadable` with no
 *    POST sent, GitHub's requested wait carried along, so the delivery is
 *    retried later and an APPROVE is never posted over CI nobody could read;
 *  - CI is not green (red, pending, or none where that counts as red): the
 *    APPROVE goes to the gate as asked, carrying the state this read saw
 *    (`approvalCiWithheld`), and guard 4 withholds the approval on it with no
 *    read of its own — so a red CI this read SAW is never lost to a second
 *    read that fails open, and every guard reads the approval as an approval
 *    (guard 2's unchanged-head exemption, guard 4's withheld mark). Never a
 *    block, so a red-CI approval cannot loop on a refusal; the outbox's
 *    confirmation and the verdict apply read the COMMENT as the withheld
 *    approval (`daemon_retry`, `approval_withheld`), as for any guard 4
 *    softening;
 *  - CI is green: the APPROVE goes to the gate as asked.
 *
 * Whatever it read, `owed` (when given) is asked once more right before the
 * POST: a round cancelled while the read was in flight answers `NOT_OWED`
 * and nothing is sent.
 */
export async function withApprovalCiPrecheck(
  o: {
    /** The adapter's checks read. */
    listChecks: (head: string) => Promise<readonly CheckSummary[]>;
    /** `[guards] block_approve_on_red_ci`: off ⇒ no pre-check, as guard 4. */
    enabled: boolean;
    /** `[guards] no_checks_is_red`, as guard 4 reads it. */
    noChecksIsRed?: boolean;
    log?: (msg: string) => void;
    /** Does the round still owe this posting? Asked right before the POST. */
    owed?: () => boolean;
  },
  pr: number,
  payload: PostingJob["payload"],
  gatePost: (
    payload: PostingJob["payload"],
    approvalCiWithheld?: MutationIntent["approvalCiWithheld"],
  ) => Promise<GateResult>,
): Promise<DeliveryResult> {
  const post: typeof gatePost = (p, ci) => {
    if (o.owed && !o.owed()) {
      o.log?.(
        `#${pr}: delivery stopped — the round no longer owes this posting; nothing was posted`,
      );
      return Promise.resolve({ executed: false, blocked: NOT_OWED });
    }
    return ci === undefined ? gatePost(p) : gatePost(p, ci);
  };
  if (payload.event !== "APPROVE" || !o.enabled) return post(payload);
  const at = payload.commit_id.slice(0, 7);
  let ci: ReturnType<typeof classifyCi>;
  try {
    ci = classifyCi(await o.listChecks(payload.commit_id));
  } catch (err) {
    const f = classifyGitHubFailure(err);
    o.log?.(
      `#${pr}: approval delivery held — the checks at ${at} could not be read (${f.kind}: ${f.detail}); nothing was posted`,
    );
    return {
      executed: false,
      blocked: "pr-unreadable",
      ...(f.retryAfterMs !== undefined ? { retryAfterMs: f.retryAfterMs } : {}),
    };
  }
  if (ci !== "green" && ciBlocksApproval(ci, { noChecksIsRed: o.noChecksIsRed === true })) {
    o.log?.(`#${pr}: approval delivery withheld — CI ${ci} at ${at}; guard 4 posts the COMMENT`);
    return post(payload, ci);
  }
  return post(payload);
}

/** What the daemon's delivery route needs of the GitHub adapter: its gated
 * review POST (`GitHubAdapter.createReview`, through the ONE gate), its
 * checks read and its reviews read. */
export interface GatedReviewPoster {
  createReview(
    pr: number,
    payload: PostingJob["payload"],
    options?: {
      postingRetry?: string;
      approvalCiWithheld?: MutationIntent["approvalCiWithheld"];
      deadlineMs?: number;
    },
  ): Promise<GateResult>;
  listChecks(head: string): Promise<readonly CheckSummary[]>;
  listReviewsFull: PostingDeliveryAdapter["listReviewsFull"];
}

/**
 * The daemon's delivery route over the gated adapter (src/wire.ts). Every
 * delivery of an APPROVE carries the CI pre-check (`withApprovalCiPrecheck`):
 * CI that cannot be read holds the delivery (`pr-unreadable`, no POST,
 * retried), so an approval is never posted over unknown CI, and CI the
 * pre-check reads red is carried to the gate with the approval
 * (`approvalCiWithheld`), where guard 4 withholds it with no second read that
 * could fail open. The outbox's `owed` is asked again right before the POST,
 * after the pre-check's read: a round cancelled meanwhile is not posted for.
 * The deferred retry's POST carries `postingRetry`, so guard 5 lets it post
 * at its original commit_id and every other guard binds. The send window's
 * end goes to the gate as the intent's deadline: the reads between the
 * outbox's own window check and the POST cannot carry it past the window.
 */
export function gatedPostingDelivery(
  adapter: GatedReviewPoster,
  precheck: { enabled: boolean; noChecksIsRed?: boolean; log?: (msg: string) => void },
): PostingDeliveryAdapter & Required<Pick<PostingDeliveryAdapter, "createDeferredReview">> {
  const deliver = (
    pr: number,
    payload: PostingJob["payload"],
    owed: (() => boolean) | undefined,
    gated: { postingRetry?: string; deadlineMs?: number },
  ): Promise<DeliveryResult> =>
    withApprovalCiPrecheck(
      {
        listChecks: (head) => adapter.listChecks(head),
        ...precheck,
        ...(owed ? { owed } : {}),
      },
      pr,
      payload,
      (asked, ci) =>
        adapter.createReview(pr, asked, { ...gated, ...(ci ? { approvalCiWithheld: ci } : {}) }),
    );
  const within = (deadlineMs: number | undefined) =>
    deadlineMs !== undefined ? { deadlineMs } : {};
  return {
    createReview: (pr, payload, owed, deadlineMs) => deliver(pr, payload, owed, within(deadlineMs)),
    createDeferredReview: (pr, payload, postingKey, owed, deadlineMs) =>
      deliver(pr, payload, owed, { postingRetry: postingKey, ...within(deadlineMs) }),
    listReviewsFull: (pr) => adapter.listReviewsFull(pr),
  };
}

/** The deferred retry's window stretches to this many times
 * `posting_retry_window_min` while its attempts end with no POST sent: a
 * GitHub that cannot be read is not a posting that failed. A hard ceiling. */
export const DEFERRED_READ_WINDOW_FACTOR = 3;
/** The least gap between two deferred attempts, so an attempt whose offset
 * already passed (a stretched window, a daemon that was down) is not retried
 * on every tick. */
const DEFERRED_MIN_GAP_MS = 60_000;

/** What the deferred-posting retry needs beyond the outbox. */
export interface DeferredPostingDeps {
  /** The durable schedule: state.db `posting_retries`. */
  ledger: PostingRetryLedger;
  /** Attempt offsets from the first failure, ms, strictly increasing. */
  offsetsMs: readonly number[];
  /** Every attempt lies inside this window from the first failure. */
  windowMs: number;
  /** The POST: the adapter's createReview through the ONE MutationGate with
   * `postingRetry` set (guard 5 exempt, every other guard binding). `owed`
   * is asked again right before it, after the delivery's own reads, and
   * `deadlineMs` (the retry window's end) goes to the gate, which sends
   * nothing once it has passed (`DEADLINE_PASSED`). */
  deliver: (
    pr: number,
    payload: PostingJob["payload"],
    postingKey: string,
    owed: () => boolean,
    deadlineMs: number,
  ) => Promise<DeliveryResult>;
  /** Does the round still owe this posting — running, same posting key? A
   * new push does NOT end the debt: the review posts at its original
   * commit_id. An operator's `u` (round cancelled) does. */
  owed: (job: PostingJob) => boolean;
  /** The window is spent or delivery is impossible: the verdict watcher's
   * posting proof now reads `failed` and every path fails the round loud. */
  onExhausted: (job: PostingJob, detail: string) => void;
}
export interface PostingRetryLedger {
  adoptPostingRetry(input: {
    posting_key: string;
    pr: number;
    round_no: number;
    head_sha: string;
    first_failed_at: string;
    now: string;
  }): PostingRetryRow;
  postingRetry(postingKey: string): PostingRetryRow | undefined;
  beginPostingRetryAttempt(postingKey: string, expected: number, now: string): boolean;
  notePostingRetryError(postingKey: string, error: string, now: string): void;
  settlePostingRetry(
    postingKey: string,
    status: "confirmed" | "exhausted" | "abandoned",
    detail: string | null,
    now: string,
  ): boolean;
}

/** A POST response that names the review it created (GitHub's answer
 * carries its body too, read for guard 4's note in person mode). */
type ReviewIdentity = { id: number; commit_id: string; state: string; body?: unknown };
function reviewIdentityOf(response: unknown): ReviewIdentity | undefined {
  const r = response as Partial<ReviewIdentity> | undefined;
  return r &&
    typeof r.commit_id === "string" &&
    typeof r.state === "string" &&
    Number.isInteger(r.id) &&
    (r.id as number) > 0
    ? (r as ReviewIdentity)
    : undefined;
}

/** GitHub's requested wait, as a not-before time from `now`; undefined
 * when it asked for none. */
function notBeforeOf(f: Pick<GitHubFailure, "retryAfterMs">, now: number): string | undefined {
  return f.retryAfterMs !== undefined && f.retryAfterMs > 0
    ? new Date(now + f.retryAfterMs).toISOString()
    : undefined;
}

/** The exact published snapshot, allowing only confirmed approval softening. */
function receiptMatchesJob(
  receipt: ReturnType<typeof readPostingReceipt>,
  job: PostingJob,
): boolean {
  if (
    !receipt ||
    receipt.posting_key !== job.posting_key ||
    receipt.head_sha.toLowerCase() !== job.head_sha.toLowerCase()
  )
    return false;
  if (receipt.status === "skipped") return true; // terminal refusal, never a replay
  return (
    receipt.payload_sha256.toLowerCase() === job.payload_sha256 &&
    receipt.intended_event === job.intended_event &&
    (receipt.actual_event === job.payload.event ||
      (receipt.status === "confirmed" && receipt.actual_event === "COMMENT"))
  );
}

/** The deferred receipt of this job, when its receipt says `deferred`. */
function deferredReceipt(dir: string, j: PostingJob): PostingReceipt | undefined {
  const r = readPostingReceipt(dir, j.pr, j.round_no);
  return r && r.status === "deferred" && receiptMatchesJob(r, j) ? r : undefined;
}

/** After a POST whose outcome is unknown, how long before its absence is
 * read at all: an accepted POST can take this long to show. The one policy
 * for an uncertain POST, the review outbox's and the thread reply's
 * (postops.ts) alike. */
export const QUIET_WINDOW_MS = 120_000;
/** And the least time between the two reads that must both find it absent
 * before it may be posted again. */
export const NEGATIVE_GAP_MS = 30_000;

/**
 * Where an uncertain POST stands after a read just found its marker absent.
 * GitHub offers no idempotency token, so one negative read proves nothing:
 *  - `quiet`: still inside the quiet window, `until` it ends;
 *  - `first-negative`: past it, and this is the first negative read — the
 *    caller records `now` as it and reads again after `until`;
 *  - `gap`: the second read came too soon after the first, `until`;
 *  - `post`: two negative reads apart, past the quiet window: it may be
 *    posted again.
 * Persisting `negative_at` and scheduling the next read are the caller's.
 */
export function uncertainPostStep(
  attemptedAt: string,
  negativeAt: string | undefined,
  now: number,
): { step: "quiet" | "first-negative" | "gap"; until: number } | { step: "post" } {
  const quietEnds = Date.parse(attemptedAt) + QUIET_WINDOW_MS;
  if (now < quietEnds) return { step: "quiet", until: quietEnds };
  if (negativeAt === undefined) return { step: "first-negative", until: now + NEGATIVE_GAP_MS };
  const gapEnds = Date.parse(negativeAt) + NEGATIVE_GAP_MS;
  if (now < gapEnds) return { step: "gap", until: gapEnds };
  return { step: "post" };
}
/** The identity of a file's bytes as a stat sees them: a writer that
 * replaces it by rename gives a new inode, one that rewrites it in place a new
 * change time. Undefined when it cannot be stat'ed. */
function fileIdentity(path: string): string | undefined {
  try {
    const s = statSync(path, { bigint: true });
    return `${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`;
  } catch {
    return undefined;
  }
}

export class PostingOutbox {
  private busy = false;
  /** The job files this outbox will not process (done, failed, a dry-run
   * snapshot, another repository's, or unreadable), by name, with the
   * identity of the bytes that said so: each is skipped on a stat alone
   * until it changes, so an idle tick does not read, parse and hash every
   * job a finished round left behind. */
  private readonly inert = new Map<string, string>();
  constructor(
    private readonly deps: {
      dir: string;
      repo: string;
      dryRun: boolean;
      botLogins: string[];
      /** `[github] auth = "user"`: receipts say `person_mode`, and an APPROVE
       * delivered as a COMMENT is the person-mode rule, not a guard-4
       * softening, unless the posted review carries guard 4's note
       * (posting-receipt.ts `withheldApprovalPosted`). */
      personMode?: boolean;
      adapter: PostingDeliveryAdapter;
      current: (job: PostingJob) => boolean;
      now?: () => Date;
      log: (message: string, job: PostingJob) => void;
      /** The deferred-posting retry. Absent ⇒ a deferred job is
       * never touched (nothing posts it; the verdict watcher's stage limits
       * still see it as in flight and fail loud once its window is over). */
      deferred?: DeferredPostingDeps;
      /** The ordinary delivery's bound (`posting_retry_window_min`), from
       * the job's `created_at`: past it a job the marker read did not find
       * on GitHub is failed and `onDeliveryExpired` makes it loud, never
       * retried for ever. Absent ⇒ unbounded. */
      deliveryWindowMs?: number;
      onDeliveryExpired?: (job: PostingJob, detail: string) => void;
    },
  ) {}
  private now(): Date {
    return this.deps.now?.() ?? new Date();
  }
  async tick(): Promise<void> {
    if (this.busy || this.deps.dryRun || !existsSync(this.deps.dir)) return;
    this.busy = true;
    try {
      // Serial, bounded work per tick; a large outage backlog must not hold
      // the daemon's other loops. The schedule is on disk, not in this object.
      let processed = 0;
      const names = readdirSync(this.deps.dir).filter((name) =>
        /^pr-\d+-round-\d+\.outbox\.json$/.test(name),
      );
      const present = new Set(names);
      for (const name of this.inert.keys()) if (!present.has(name)) this.inert.delete(name);
      for (const name of names) {
        const path = join(this.deps.dir, name);
        const identity = fileIdentity(path);
        if (identity !== undefined && this.inert.get(name) === identity) continue;
        const job = readPostingJob(path);
        if (!job || !outboxProcesses(job, this.deps.repo)) {
          if (identity === undefined) this.inert.delete(name);
          else this.inert.set(name, identity);
          continue;
        }
        this.inert.delete(name);
        if (job.deferred_at && !this.recoverDeferredHandoff(path, job)) {
          this.deps.log("posting deferred handoff unconfirmed — ordinary replay withheld", job);
          continue;
        }
        if (deferredReceipt(this.deps.dir, job)) {
          // A deferred job runs on its own bounded schedule and is
          // never touched by the open-ended path below.
          if (await this.deliverDeferred(path, job)) processed++;
          if (processed >= 8) break;
          continue;
        }
        if (Date.parse(job.next_attempt_at) > this.now().getTime() && !this.windowPassed(job))
          continue;
        await this.deliver(path, job);
        if (++processed >= 8) break;
      }
    } finally {
      this.busy = false;
    }
  }
  /** Finish an interrupted job-first handoff under the posting lock: the
   * job says `deferred_at`, and the receipt beside it is still `prepared`
   * (`PostingJournal.defer`) or not written at all (`deferUnattempted`). */
  private recoverDeferredHandoff(path: string, job: PostingJob): boolean {
    const receiptPath = postingReceiptPath(this.deps.dir, job.pr, job.round_no);
    const current = readPostingReceipt(this.deps.dir, job.pr, job.round_no);
    if (receiptMatchesJob(current, job) && current?.status !== "prepared") return true;
    const lock = `${receiptPath}.lock`;
    if (!this.acquire(lock)) return false;
    try {
      const fresh = readPostingJob(path);
      const receipt = readPostingReceipt(this.deps.dir, job.pr, job.round_no);
      if (
        !fresh ||
        !outboxProcesses(fresh, this.deps.repo) ||
        !fresh.deferred_at ||
        fresh.posting_key !== job.posting_key
      )
        return false;
      if (!receipt && !existsSync(receiptPath)) {
        // The job was written and the process stopped before the receipt.
        // Write the deferred receipt the handoff owed: the retry reads
        // GitHub for the marker before every POST, so it is safe whether or
        // not an attempt ran, and only a job with no attempt on record says
        // `unattempted`.
        writePostingFile(receiptPath, {
          version: 1,
          posting_key: fresh.posting_key,
          marker: postingMarker(fresh.posting_key),
          pr: fresh.pr,
          round_no: fresh.round_no,
          head_sha: fresh.head_sha.toLowerCase(),
          intended_event: fresh.intended_event,
          actual_event: fresh.payload.event,
          status: "deferred",
          payload_sha256: fresh.payload_sha256,
          prepared_at: fresh.attempted_at ?? fresh.deferred_at,
          deferred_at: fresh.deferred_at,
          defer_reason: fresh.last_error ?? "recovered interrupted deferred handoff",
          ...(fresh.attempted_at === undefined ? { unattempted: true as const } : {}),
          ...(this.deps.personMode ? { person_mode: true as const } : {}),
        } satisfies PostingReceipt);
        this.deps.log(
          "posting deferred handoff recovered: the deferred receipt was missing",
          fresh,
        );
        return true;
      }
      if (!receipt) return this.handoffUnproven(path, fresh, "its posting receipt cannot be read");
      if (!receiptMatchesJob(receipt, fresh))
        return this.handoffUnproven(
          path,
          fresh,
          `its ${receipt.status} receipt contradicts the job`,
        );
      if (receipt.status !== "prepared") return true;
      if (
        receipt.payload_sha256 !== fresh.payload_sha256 ||
        receipt.head_sha !== fresh.head_sha ||
        receipt.intended_event !== fresh.intended_event ||
        receipt.actual_event !== fresh.payload.event
      )
        return this.handoffUnproven(path, fresh, "its prepared receipt contradicts the job");
      writePostingFile(receiptPath, {
        ...receipt,
        status: "deferred",
        deferred_at: fresh.deferred_at,
        defer_reason: fresh.last_error ?? "recovered interrupted deferred handoff",
      });
      return true;
    } finally {
      rmSync(lock, { recursive: true, force: true });
    }
  }
  /**
   * A deferred handoff whose receipt contradicts its job, or cannot be read,
   * proves nothing and is never adopted. Past the deadline by which the
   * deferred retry would have given up (its window's ceiling from
   * `deferred_at`; without the retry, the ordinary delivery's window) nothing
   * can deliver it any more, so it fails closed: the job `failed` with
   * `exhausted_at`, the terminal proof the verdict watcher reads, and made
   * loud. The receipt is left as it is. Under the posting lock; always false,
   * the handoff being unconfirmed.
   */
  private handoffUnproven(path: string, j: PostingJob, why: string): false {
    const d = this.deps.deferred;
    const deadline = d
      ? Date.parse(j.deferred_at ?? j.created_at) + d.windowMs * DEFERRED_READ_WINDOW_FACTOR
      : this.deps.deliveryWindowMs !== undefined
        ? Date.parse(j.created_at) + this.deps.deliveryWindowMs
        : undefined;
    if (deadline === undefined || this.now().getTime() < deadline) return false;
    const detail = `the deferred handoff could not be confirmed by the retry deadline: ${why}`;
    j.exhausted_at = this.now().toISOString();
    this.fail(path, j, `deferred posting exhausted: ${detail}`);
    if (d) {
      d.ledger.settlePostingRetry(j.posting_key, "exhausted", detail, j.exhausted_at);
      d.onExhausted(j, detail);
    } else this.deps.onDeliveryExpired?.(j, detail);
    return false;
  }
  /** The ordinary delivery's next attempt: after our own backoff, after
   * `minimumMs` (a wait of ours: the quiet window, the gap between negative
   * reads), and after the wait GitHub asked for (`retryAfter`), which is kept
   * on the job as `not_before` — the one wait the window's end may not read
   * GitHub inside (`deliver`). */
  private schedule(
    path: string,
    j: PostingJob,
    error: string,
    minimumMs = 0,
    retryAfter: Pick<GitHubFailure, "retryAfterMs"> = {},
  ): void {
    const now = this.now().getTime();
    j.last_error = error;
    const notBefore = notBeforeOf(retryAfter, now);
    if (notBefore) j.not_before = notBefore;
    else delete j.not_before;
    const backoff = Math.min(900_000, 30_000 * 2 ** Math.min(j.attempts, 5));
    const wait = Math.max(minimumMs, retryAfter.retryAfterMs ?? 0, backoff);
    j.next_attempt_at = new Date(now + wait).toISOString();
    writePostingFile(path, j);
    this.deps.log(`posting pending: ${error}`, j);
  }
  /**
   * One delivery POST of the job's payload. When GitHub refuses it because it
   * could not place an inline comment (a 422 that does not say which), it is
   * posted once more with every comment in the body. A 422 landed nothing, so
   * this cannot post twice. The job's snapshot is not changed: the receipt
   * names the snapshot, and the second POST carries the same marker, so the
   * marker read and the confirmation find it as they find any review.
   */
  private async postFolding(
    j: PostingJob,
    post: (payload: PostingJob["payload"]) => Promise<DeliveryResult>,
  ): Promise<DeliveryResult> {
    try {
      return await post(j.payload);
    } catch (error) {
      const count = j.payload.comments?.length ?? 0;
      const validation = anchorRejectionOf(error, count);
      if (validation === undefined) throw error;
      this.deps.log(
        `posting: GitHub could not place ${count} inline comment(s) (${validation}); posting again with them in the body`,
        j,
      );
      return await post(bodyOnlyPayload(j.payload, postingMarker(j.posting_key)));
    }
  }
  private fail(path: string, j: PostingJob, reason: string): void {
    j.status = "failed";
    j.last_error = reason;
    writePostingFile(path, j);
    this.deps.log(`posting failed: ${reason}`, j);
  }
  /** The ordinary delivery's bound: a job older than the window (from its
   * `created_at`) that the marker read did not find on GitHub is failed and
   * made loud. A `prepared` receipt beside it stays as it is, so a POST that
   * may have landed still reads as ambiguous, never as "not posted". */
  private deliveryExpired(path: string, j: PostingJob, last: string): boolean {
    const windowMs = this.deps.deliveryWindowMs;
    if (windowMs === undefined || !this.windowPassed(j)) return false;
    const detail = `not delivered within ${Math.round(windowMs / 60_000)} min of being queued; last: ${last}`;
    // The terminal proof: the verdict watcher reads `exhausted_at` as an
    // exhausted posting (loud, never a requeue). A `prepared` receipt beside
    // it is left as it is.
    j.exhausted_at = this.now().toISOString();
    this.fail(path, j, `posting retry exhausted: ${detail}`);
    this.deps.onDeliveryExpired?.(j, detail);
    return true;
  }
  /** Is the ordinary delivery's window over for this job? Decided apart from
   * when its next attempt is due: a wait GitHub asked for that runs past the
   * window never stretches it. */
  private windowPassed(j: PostingJob): boolean {
    const end = this.windowEnd(j);
    return end !== undefined && this.now().getTime() >= end;
  }
  /** The ordinary delivery's window end for this job (epoch ms), undefined
   * with no window: the same bound `windowPassed` reads, and the deadline the
   * delivery's POST carries to the gate. */
  private windowEnd(j: PostingJob): number | undefined {
    const windowMs = this.deps.deliveryWindowMs;
    return windowMs === undefined ? undefined : Date.parse(j.created_at) + windowMs;
  }
  /** The bot's reviews at the job's head that carry its posting marker. */
  private markedReviews<T extends { user: string; commit_id: string; body: string }>(
    reviews: readonly T[],
    j: PostingJob,
  ): T[] {
    return markedReviewsOf(reviews, this.deps.botLogins, j.head_sha, j.posting_key);
  }
  private confirm(
    path: string,
    j: PostingJob,
    review: {
      id: number;
      commit_id: string;
      state: string;
      submitted_at?: string | null;
      body?: unknown;
    },
    deliveredBy?: "daemon_retry",
  ): boolean {
    const state = review.state.toUpperCase();
    const event = postedEventOf(state);
    if (
      !event ||
      (event !== j.intended_event && event !== "COMMENT") ||
      !Number.isInteger(review.id) ||
      review.id <= 0 ||
      review.commit_id.toLowerCase() !== j.head_sha.toLowerCase()
    ) {
      this.fail(path, j, "GitHub returned a contradictory review identity");
      return false;
    }
    writePostingFile(postingReceiptPath(this.deps.dir, j.pr, j.round_no), {
      version: 1,
      posting_key: j.posting_key,
      marker: postingMarker(j.posting_key),
      pr: j.pr,
      round_no: j.round_no,
      head_sha: j.head_sha,
      intended_event: j.intended_event,
      actual_event: event,
      status: "confirmed",
      payload_sha256: payloadHash(j.payload),
      prepared_at: j.created_at,
      confirmed_at: review.submitted_at ?? this.now().toISOString(),
      gh_review_id: review.id,
      gh_commit_id: review.commit_id,
      gh_state: state,
      ...(deliveredBy ? { delivered_by: deliveredBy } : {}),
      // An APPROVE that GitHub holds as a COMMENT was withheld for CI on the
      // gate (posting-receipt.ts `withheldApprovalPosted`); in person mode
      // the posted review's own note says so.
      ...withheldApprovalFields(j.intended_event, event, this.deps.personMode === true, {
        body: typeof review.body === "string" ? review.body : null,
        head: j.head_sha,
      }),
      ...(this.deps.personMode ? { person_mode: true as const } : {}),
    } satisfies PostingReceipt);
    j.status = "done";
    writePostingFile(path, j);
    this.deps.log("posting confirmed", j);
    return true;
  }

  /**
   * When the deferred retry's next attempt is due. Attempt k (the ledger's
   * count, every attempt) is due at first failure + offsets[k]. The POST
   * budget is the offsets' length, counted without the attempts that sent no
   * POST (`unposted_attempts`); once those happened the window stretches to
   * `DEFERRED_READ_WINDOW_FACTOR` × the window, and attempts past the last
   * offset run one offset gap apart until that ceiling. A spent POST budget
   * is due at the window's end, which exhausts it.
   */
  private deferredSchedule(
    d: DeferredPostingDeps,
    row: PostingRetryRow,
    unposted: number,
    notBefore?: string,
  ): { first: number; due: number; windowEnd: number; posts: number } {
    const first = Date.parse(row.first_failed_at);
    const windowEnd = first + d.windowMs * (unposted > 0 ? DEFERRED_READ_WINDOW_FACTOR : 1);
    const posts = Math.max(0, row.attempts - unposted);
    const n = d.offsetsMs.length;
    let due: number;
    if (posts >= n) due = windowEnd;
    else if (row.attempts < n) due = first + d.offsetsMs[row.attempts]!;
    else {
      const last = d.offsetsMs[n - 1]!;
      const step = Math.max(last - (d.offsetsMs[n - 2] ?? 0), DEFERRED_MIN_GAP_MS);
      due = first + last + (row.attempts - n + 1) * step;
    }
    // The least gap holds only an attempt whose time already passed when the
    // last one ran (a catch-up): a configured offset still in the future is
    // kept as it is, however close to the last attempt.
    if (row.last_attempt_at && due <= Date.parse(row.last_attempt_at))
      due = Date.parse(row.last_attempt_at) + DEFERRED_MIN_GAP_MS;
    // GitHub's own wait comes first; the window's end still bounds it.
    if (notBefore) due = Math.max(due, Date.parse(notBefore));
    return { first, due: Math.min(due, windowEnd), windowEnd, posts };
  }

  /**
   * One step of a deferred posting's bounded retry. Returns whether
   * it did GitHub work (the tick's per-pass bound counts those).
   *
   * The schedule is the state.db row, adopted from the receipt's
   * `deferred_at` (`deferredSchedule`), and every attempt (1) is counted
   * durably first, (2) reads GitHub for the marker and confirms without
   * POSTing when the review is there, (3) stops if the round no longer owes
   * the posting, (4) POSTs through the gate, whose guards bind as on any
   * review (guard 5 excepted, by the intent's `postingRetry`). An attempt that
   * sends no POST (the marker read failed, the delivery's own reads could not
   * read the PR or its CI, GitHub rate-limited the POST) does not use up a
   * POST attempt and stretches the window up to its ceiling. A POST failure
   * past the budget, a due time past the window, or a permanent rejection
   * exhausts it: the job is failed, the row `exhausted`, and the verdict
   * watcher's posting proof fails the round loud. The receipt stays
   * `deferred` throughout — only a confirmation rewrites it — so the session
   * is refused any second POST.
   */
  private async deliverDeferred(path: string, job: PostingJob): Promise<boolean> {
    const d = this.deps.deferred;
    if (!d) return false;
    const receipt = deferredReceipt(this.deps.dir, job)!;
    const iso = () => this.now().toISOString();
    let row = d.ledger.adoptPostingRetry({
      posting_key: job.posting_key,
      pr: job.pr,
      round_no: job.round_no,
      head_sha: job.head_sha,
      first_failed_at: receipt.deferred_at ?? job.deferred_at ?? job.created_at,
      now: iso(),
    });
    if (row.status !== "pending") {
      // A settled row with a job still pending: a crash between the two
      // writes. The row is the authority.
      if (row.status === "confirmed") return false; // the receipt write will follow from GitHub
      job.status = "failed";
      job.last_error = row.last_error ?? `deferred posting ${row.status}`;
      writePostingFile(path, job);
      return false;
    }
    const { due } = this.deferredSchedule(d, row, job.unposted_attempts ?? 0, job.not_before);
    const dueIso = new Date(due).toISOString();
    if (job.next_attempt_at !== dueIso) {
      job.next_attempt_at = dueIso; // the board's "next retry"
      writePostingFile(path, job);
    }
    if (this.now().getTime() < due) return false;
    const lock = `${postingReceiptPath(this.deps.dir, job.pr, job.round_no)}.lock`;
    if (!this.acquire(lock)) return false;
    try {
      const fresh = readPostingJob(path);
      if (!fresh || fresh.status !== "pending" || !deferredReceipt(this.deps.dir, fresh))
        return false;
      const j = fresh;
      const unposted = j.unposted_attempts ?? 0;
      const { windowEnd } = this.deferredSchedule(d, row, unposted);
      const ceiling = Date.parse(row.first_failed_at) + d.windowMs * DEFERRED_READ_WINDOW_FACTOR;
      // Read the clock at each decision, never once up front: an await in
      // between (the marker read) can run past the window's end.
      const pastWindow = (): boolean => this.now().getTime() >= windowEnd;
      const lastChance = pastWindow();
      if (!d.ledger.beginPostingRetryAttempt(j.posting_key, row.attempts, iso())) return false;
      row = d.ledger.postingRetry(j.posting_key) ?? row;
      j.attempts = row.attempts; // every outcome below persists and logs the ledger's count
      const exhaust = (detail: string): void => {
        if (!d.ledger.settlePostingRetry(j.posting_key, "exhausted", detail, iso())) return;
        this.fail(path, j, `deferred posting exhausted: ${detail}`);
        d.onExhausted(j, detail);
      };
      const reschedule = (detail: string, what: string): void => {
        d.ledger.notePostingRetryError(j.posting_key, detail, iso());
        j.last_error = detail;
        j.next_attempt_at = new Date(
          this.deferredSchedule(d, row, j.unposted_attempts ?? 0, j.not_before).due,
        ).toISOString();
        writePostingFile(path, j);
        this.deps.log(`deferred posting attempt ${row.attempts} ${what}: ${detail}`, j);
      };
      // A POST was sent (or may have been) and failed. A wait GitHub asked
      // for with the failure (`Retry-After` on a 5xx) is kept on the job, as
      // for an attempt that sent nothing.
      const failed = async (
        detail: string,
        retryAfter: Pick<GitHubFailure, "retryAfterMs"> = {},
      ): Promise<void> => {
        const posts = row.attempts - unposted;
        if (pastWindow() || posts >= d.offsetsMs.length) {
          // The last POST's outcome is unknown (a timeout may have landed the
          // review): read GitHub for the marker once more before closing the
          // job, so a review that did land is confirmed, never exhausted.
          try {
            const landed = this.markedReviews(await this.deps.adapter.listReviewsFull(j.pr), j);
            if (landed.length === 1) {
              if (this.confirm(path, j, landed[0]!, "daemon_retry"))
                d.ledger.settlePostingRetry(j.posting_key, "confirmed", null, iso());
              else exhaust("GitHub holds a contradictory review for this posting key");
              return;
            }
          } catch {
            // Unreadable: nothing more can be proven inside the window.
          }
          exhaust(
            `${posts} POST attempt(s) inside ${Math.round((windowEnd - Date.parse(row.first_failed_at)) / 60_000)} min of the first failure; last: ${detail}`,
          );
          return;
        }
        const notBefore = notBeforeOf(retryAfter, this.now().getTime());
        if (notBefore) j.not_before = notBefore;
        reschedule(detail, "failed");
      };
      // Nothing was sent: the attempt is given back to the POST budget, and
      // a wait GitHub asked for is kept on the job across ticks and restarts.
      const unsent = (
        detail: string,
        retryAfter: Pick<GitHubFailure, "retryAfterMs"> = {},
      ): void => {
        j.unposted_attempts = unposted + 1;
        const notBefore = notBeforeOf(retryAfter, this.now().getTime());
        if (notBefore) j.not_before = notBefore;
        if (this.now().getTime() >= ceiling) {
          // Say how many POSTs were sent in all: a deferral made before any
          // attempt may exhaust without one.
          const posts = row.attempts - j.unposted_attempts;
          exhaust(
            `GitHub could not be read for ${Math.round((d.windowMs * DEFERRED_READ_WINDOW_FACTOR) / 60_000)} min after the first failure (no POST sent by this attempt; ${posts} POST attempt(s) in all); last: ${detail}`,
          );
          return;
        }
        reschedule(detail, "sent no POST");
      };
      // GitHub asked for a wait that outlasts the window: the window's end
      // exhausts the job without calling GitHub before that wait is over.
      // The verdict watcher's own marker read still finds a review that
      // landed earlier.
      if (lastChance && j.not_before && Date.parse(j.not_before) > this.now().getTime()) {
        exhaust(
          `the retry window ended while GitHub's requested wait (until ${j.not_before}) still held; no POST past the window`,
        );
        return true;
      }
      delete j.not_before;
      // (2) Never post twice: GitHub first, every attempt.
      let reviews: Awaited<ReturnType<PostingDeliveryAdapter["listReviewsFull"]>>;
      try {
        reviews = await this.deps.adapter.listReviewsFull(j.pr);
      } catch (error) {
        unsent(`marker read failed: ${String(error)}`, classifyGitHubFailure(error));
        return true;
      }
      const matches = this.markedReviews(reviews, j);
      if (matches.length > 1) {
        exhaust("multiple reviews carry this posting key");
        return true;
      }
      if (matches.length === 1) {
        // `daemon_retry` either way: an APPROVE found as a COMMENT can only
        // be an earlier attempt's withheld approval (guard 4's softening)
        // whose answer was lost.
        if (this.confirm(path, j, matches[0]!, "daemon_retry"))
          d.ledger.settlePostingRetry(j.posting_key, "confirmed", null, iso());
        else exhaust("GitHub holds a contradictory review for this posting key");
        return true;
      }
      // (3) The round must still owe it. An operator's `u` cancelled it.
      const abandon = (): void => {
        d.ledger.settlePostingRetry(
          j.posting_key,
          "abandoned",
          "round no longer owes this posting",
          iso(),
        );
        this.fail(path, j, "deferred posting abandoned: round no longer running");
      };
      if (!d.owed(j)) {
        abandon();
        return true;
      }
      // The window's end, read again after the marker read: a read that ran
      // past it is never followed by a POST.
      if (pastWindow()) {
        exhaust(
          "the retry window passed before the next attempt could run (no POST past the window)",
        );
        return true;
      }
      // (4) Through the ONE gate.
      try {
        // The delivery's own reads (an approval's CI, the gate's guard
        // reads) come first: the round is asked again right before the POST,
        // and the window's end goes to the gate as the POST's deadline.
        const result = await this.postFolding(j, (payload) =>
          d.deliver(j.pr, payload, j.posting_key, () => d.owed(j), windowEnd),
        );
        if (result.blocked) {
          // `pr-unreadable`: the gate's PR read, or the approval's CI
          // pre-check, could not read GitHub. No POST was sent.
          if (result.blocked === "pr-unreadable")
            unsent(`posting guard: ${result.blocked}`, { retryAfterMs: requestedWaitMs(result) });
          else if (result.blocked === DEADLINE_PASSED)
            exhaust(
              "the retry window passed during the delivery's own reads (no POST past the window)",
            );
          else if (result.blocked === NOT_OWED) abandon();
          else exhaust(`posting guard refused at retry time: ${result.blocked}`);
          return true;
        }
        if (!result.executed) {
          exhaust("the gate did not execute the delivery (dry-run)");
          return true;
        }
        const response = reviewIdentityOf(result.response);
        if (!response) {
          // Executed but unreadable: the next attempt's marker read decides.
          await failed("POST response lacks a review identity");
          return true;
        }
        if (this.confirm(path, j, response, "daemon_retry"))
          d.ledger.settlePostingRetry(j.posting_key, "confirmed", null, iso());
        else exhaust("GitHub returned a contradictory review identity");
      } catch (error) {
        const f = classifyGitHubFailure(error);
        if (f.kind === "rate_limited") unsent(`rate limited: ${String(error)}`, f);
        else if (f.kind === "rejected") exhaust(`GitHub rejected the review: ${String(error)}`);
        else await failed(String(error), f);
      }
      return true;
    } finally {
      rmSync(lock, { recursive: true, force: true });
    }
  }
  private acquire(lock: string): boolean {
    return acquirePostingLock(lock, { now: () => this.now() });
  }
  private async deliver(path: string, j: PostingJob): Promise<void> {
    const lock = `${postingReceiptPath(this.deps.dir, j.pr, j.round_no)}.lock`;
    if (!this.acquire(lock)) return;
    try {
      // Another worker may have advanced the schedule before we acquired.
      const fresh = readPostingJob(path);
      if (!fresh || fresh.status !== "pending") return;
      const now = this.now().getTime();
      if (Date.parse(fresh.next_attempt_at) > now) {
        // Not due yet, but the window may be over. While a wait GitHub asked
        // for still holds, the bound holds without calling GitHub; a wait that
        // is only our own backoff falls through to the marker read, so a
        // review the last POST landed confirms rather than expires.
        if (!this.windowPassed(fresh)) return;
        if (fresh.not_before !== undefined && Date.parse(fresh.not_before) > now) {
          this.deliveryExpired(path, fresh, fresh.last_error ?? "no attempt succeeded");
          return;
        }
      }
      j = fresh;
      // Reread after lock: a concurrent shell may have completed meanwhile.
      const receipt = readPostingReceipt(this.deps.dir, j.pr, j.round_no);
      if (
        (existsSync(postingReceiptPath(this.deps.dir, j.pr, j.round_no)) && !receipt) ||
        (receipt && receipt.posting_key !== j.posting_key)
      ) {
        this.fail(path, j, "unreadable or mismatched posting receipt");
        return;
      }
      if (receipt?.posting_key === j.posting_key && receipt.status === "confirmed") {
        j.status = "done";
        writePostingFile(path, j);
        // A deferred delivery interrupted between its receipt and its ledger
        // write still has a pending retry row; the receipt is the authority.
        this.deps.deferred?.ledger.settlePostingRetry(
          j.posting_key,
          "confirmed",
          null,
          this.now().toISOString(),
        );
        return;
      }
      if (receipt?.status === "skipped" || receipt?.status === "dryrun") {
        this.fail(path, j, "posting receipt forbids live replay");
        return;
      }
      let reviews: Awaited<ReturnType<PostingDeliveryAdapter["listReviewsFull"]>>;
      try {
        reviews = await this.deps.adapter.listReviewsFull(j.pr);
      } catch (error) {
        if (this.deliveryExpired(path, j, `marker read failed: ${String(error)}`)) return;
        this.schedule(path, j, String(error), 0, classifyGitHubFailure(error));
        return;
      }
      const matches = this.markedReviews(reviews, j);
      if (matches.length > 1) {
        this.fail(path, j, "multiple reviews carry this posting key");
        return;
      }
      if (matches.length === 1) {
        this.confirm(path, j, matches[0]!);
        return;
      }
      if (this.deliveryExpired(path, j, j.last_error ?? "no attempt succeeded")) return;
      if (!this.deps.current(j)) {
        this.fail(path, j, "round superseded, head moved, or PR closed");
        return;
      }
      // A prepared shell receipt or our persisted attempt is ambiguous, not
      // proof of failure. Require a quiet transport window and TWO complete,
      // separated negative reads before retry. GitHub offers no idempotency
      // token: markers are reconciliation, not a server exactly-once promise.
      const attemptedAt =
        j.attempted_at ?? (receipt?.status === "prepared" ? receipt.prepared_at : undefined);
      if (attemptedAt) {
        const step = uncertainPostStep(attemptedAt, j.negative_at, this.now().getTime()).step;
        if (step === "quiet") {
          this.schedule(path, j, "waiting for prior transport to settle", QUIET_WINDOW_MS);
          return;
        }
        if (step === "first-negative") {
          j.negative_at = this.now().toISOString();
          this.schedule(path, j, "first complete negative marker reconcile", NEGATIVE_GAP_MS);
          return;
        }
        if (step === "gap") return;
      }
      j.attempts++;
      j.attempted_at = this.now().toISOString();
      delete j.negative_at;
      writePostingFile(path, j); // BEFORE the mutation, including crash window
      // The shell's replay guard must see this transport window too: a job
      // field alone would let a late session retry POST over our attempt.
      writePostingFile(postingReceiptPath(this.deps.dir, j.pr, j.round_no), {
        version: 1,
        posting_key: j.posting_key,
        marker: postingMarker(j.posting_key),
        pr: j.pr,
        round_no: j.round_no,
        head_sha: j.head_sha,
        intended_event: j.intended_event,
        actual_event: j.payload.event,
        status: "prepared",
        payload_sha256: j.payload_sha256,
        prepared_at: j.attempted_at,
        ...(this.deps.personMode ? { person_mode: true as const } : {}),
      } satisfies PostingReceipt);
      try {
        // The delivery's own reads (an approval's CI, the gate's guard
        // reads) come first: the round is asked again right before the POST,
        // and the window's end goes to the gate as the POST's deadline.
        const deadline = this.windowEnd(j);
        const result = await this.postFolding(j, (payload) =>
          this.deps.adapter.createReview(j.pr, payload, () => this.deps.current(j), deadline),
        );
        if (result.blocked) {
          delete j.attempted_at;
          rmSync(postingReceiptPath(this.deps.dir, j.pr, j.round_no)); // gate proved no POST executed
          j.unposted_attempts = (j.unposted_attempts ?? 0) + 1;
          // A read the delivery depends on (the PR, an approval's CI) could
          // not be read: retried, inside the delivery window.
          if (result.blocked === "pr-unreadable")
            this.schedule(path, j, result.blocked, 0, { retryAfterMs: requestedWaitMs(result) });
          else if (result.blocked === DEADLINE_PASSED) {
            const last = "the delivery window passed during the delivery's own reads; no POST sent";
            if (!this.deliveryExpired(path, j, last)) this.schedule(path, j, last);
          } else if (result.blocked === NOT_OWED)
            this.fail(path, j, "round superseded, head moved, or PR closed");
          else this.fail(path, j, `posting guard: ${result.blocked}`);
          return;
        }
        if (!result.executed) {
          this.fail(path, j, "live delivery was not executed");
          return;
        }
        const response = reviewIdentityOf(result.response);
        if (!response) {
          this.schedule(path, j, "POST response lacks a review identity");
          return;
        }
        this.confirm(path, j, response);
      } catch (error) {
        const f = classifyGitHubFailure(error);
        // Explicit client rejection is not ambiguous acceptance. Rate-limit
        // responses retain delivery debt; permission/validation errors are loud.
        // Any other failure retains it too, after the wait GitHub asked for
        // with it (`Retry-After` on a 5xx), as for a rate limit.
        if (f.kind === "rate_limited") {
          delete j.attempted_at;
          rmSync(postingReceiptPath(this.deps.dir, j.pr, j.round_no)); // explicit rate-limit rejection
          this.schedule(path, j, String(error), f.retryAfterMs === undefined ? 60_000 : 0, f);
        } else if (f.kind === "rejected") {
          this.fail(path, j, String(error));
        } else this.schedule(path, j, String(error), 0, f);
      }
    } finally {
      rmSync(lock, { recursive: true, force: true });
    }
  }
}

/** Take a round's posting lock (`<receipt>.lock`), the one rule the outbox and
 * the posting journal share: a held lock is only taken over from a dead owner
 * (pid + start time + boot id) after the quiet window, and the takeover is
 * itself serialised by a `.reclaim` mutex. */
export function acquirePostingLock(
  lock: string,
  o: { now: () => Date; probe?: OwnerProbe },
): boolean {
  const probe = o.probe ?? PROC_PROBE;
  const mine = probe.record(process.pid) ?? String(process.pid);
  try {
    mkdirSync(lock);
  } catch {
    // Serialize stale-lock inspection/removal. PID + start time + boot id
    // distinguishes a dead owner from a reused PID after container restart.
    const reclaim = `${lock}.reclaim`;
    try {
      mkdirSync(reclaim);
    } catch {
      // A restart may interrupt even the very short reclamation critical
      // section. Only the singleton daemon reclaims these old mutexes.
      try {
        if (o.now().getTime() - statSync(reclaim).mtimeMs < 600_000) return false;
        const recorded = existsSync(join(reclaim, "pid"))
          ? readFileSync(join(reclaim, "pid"), "utf8").trim()
          : "";
        // A pid-only reclaimer is never taken over; a full record only
        // once its owner's death is established (lockOwnerAlive).
        if (recorded && (!recorded.includes(" ") || lockOwnerAlive(recorded, probe))) return false;
        rmSync(reclaim, { recursive: true });
        mkdirSync(reclaim);
      } catch {
        return false;
      }
    }
    writeFileSync(join(reclaim, "pid"), mine);
    try {
      const age = o.now().getTime() - statSync(lock).mtimeMs;
      const recorded = existsSync(join(lock, "pid"))
        ? readFileSync(join(lock, "pid"), "utf8").trim()
        : "";
      if (!recorded) {
        // Owner metadata is written before any network access. An aged,
        // ownerless directory can only be interrupted initialization.
        if (age < 600_000) return false;
        rmSync(lock, { recursive: true });
        mkdirSync(lock);
        writeFileSync(join(lock, "pid"), mine);
        return true;
      }
      const pid = Number(recorded.split(" ")[0]);
      if (!Number.isInteger(pid) || pid <= 0 || age < QUIET_WINDOW_MS) return false;
      if (lockOwnerAlive(recorded, probe)) return false;
      rmSync(lock, { recursive: true });
      mkdirSync(lock);
    } catch {
      return false;
    } finally {
      rmSync(reclaim, { recursive: true, force: true });
    }
  }
  writeFileSync(join(lock, "pid"), mine);
  return true;
}
