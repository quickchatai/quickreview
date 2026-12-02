// The daemon-templated announcer.
//
// Everything the daemon says in Slack on its own initiative is assembled HERE,
// in deterministic TypeScript, from state the daemon already holds: no model
// call, no overseer turn, nothing a prompt can reword. src/slack/messages.ts
// owns the wording; this module owns *whether*, *where* and *exactly once*.
//
// Three rules shape the whole file:
//
//  1. **Root-on-first-event.** Whichever event reaches a PR
//     first — the pickup at dispatch, or a `pr.not_picked_up` notice while it
//     still waits — posts the top-level message and writes `slack_threads`.
//     Every later post targets that recorded `root_ts`, never a reply's own ts.
//     A reply for a PR with no root is PROMOTED to a root rather than dropped
//     into the channel unthreaded.
//  2. **Never block the daemon.** Slack is a side channel: every failure is
//     swallowed and logged; a definite refusal is recorded (`ok = 0`), an
//     ambiguous one keeps its claim as delivery-unknown. No path here throws into dispatch or
//     the verdict watcher, and none of them can delay a label, a verdict or a
//     round.
//  3. **Caps are daemon code.** Announcements bypass the model-turn caps (they
//     cost nothing) but still pass `decideAnnouncement` — per-cause switch,
//     cooldown with fold, one escalation bypass a day, rolling-hour ceiling —
//     and the `slack_posts` idem_key ledger, claimed BEFORE the API call so a
//     restart mid-post cannot double-post.
//
// Thread-lifecycle posts (pickup / verdict / re-round /
// superseded) are deliberately NOT cooldown-gated: they answer a real event on
// one PR and folding them would silently drop a verdict. They honour their
// cause's `enabled` switch (never hardcoded) and the idem ledger, nothing else.
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import type { Config } from "../config.js";
import { opsDay } from "../eod.js";
import { snapshotHeartbeat } from "../heartbeat.js";
import type {
  PrStateRow,
  ReviewFailureRow,
  SlackCooldownRow,
  SlackReopeningRow,
  SlackPostKind,
  StateStore,
} from "../state.js";
import type { RoundType } from "@quickchatai/pi-quickreview/src/types.js";
import {
  causeMessage,
  formatGap,
  heartbeatMessage,
  isoSeconds,
  pickupMessage,
  reRoundMessage,
  supersededMessage,
  verdictMessage,
  type CauseMessageInput,
  type ReRoundReason,
  type VerdictName,
} from "./messages.js";
import { announcementKey, causePolicy, decideAnnouncement, hourlyCeiling } from "./policy.js";
import type { SlackWebApi } from "./types.js";

/** Cause keys for the thread-lifecycle posts. They live in the same namespace
 * as the unprompted causes so `[slack.policy.causes]` can silence any of them
 * without a code change (none of them is hardcoded-on). */
export const LIFECYCLE_CAUSES = {
  pickup: "pr.pickup",
  verdict: "pr.verdict",
  reRound: "round.restarted",
  superseded: "review.superseded",
} as const;

/** Fixed ledger key for the pinned heartbeat: one message, updated forever. */
export const HEARTBEAT_IDEM_KEY = "daemon.heartbeat";
/** How long after a recovery the pinned heartbeat still names it. */
const RECOVERY_BANNER_WINDOW_MS = 10 * 60_000;
/** How long a recovered incident's message correction is retried for. */
const RECOVERY_CORRECTION_WINDOW_MS = 24 * 60 * 60_000;

export interface RoundAnnouncement {
  pr: number;
  title: string;
  author: string;
  head_sha: string;
  round_no: number;
  round_type: RoundType;
  lenses: string[];
  /** The PR's size; null when unknown (GitHub cut the file list short). */
  additions: number | null;
  deletions: number | null;
  changed_files: number | null;
  /** Why this later round started; defaults from `round_type`. Ignored when
   * the announcement opens the thread (the root carries the round type). */
  reason?: ReRoundReason;
}

export interface VerdictAnnouncement {
  pr: number;
  round_no: number;
  verdict: VerdictName;
  /** `rounds.summary` verbatim; null drops the line. */
  summary: string | null;
  /** Measured round duration; null ⇒ rendered as 0 min rather than invented. */
  duration_s: number | null;
  /** An APPROVE whose approval CI withheld (the review posted as a COMMENT). */
  approval_withheld?: boolean;
  /** Falls back to the PR row when omitted. */
  author?: string;
}

export interface AnomalyAnnouncement {
  pr: number;
  round_no: number | null;
  kind: "malformed" | "overdue" | "failed_loud";
  deadline_min: number;
  incident_id?: string;
}

export interface SupersededAnnouncement {
  pr: number;
  old_round_no: number;
  new_round_no: number;
  head_sha: string;
}

/** The slice src/dispatch.ts depends on — optional there, so the stub-wired
 * daemon core and tests work with no Slack at all. */
export interface DispatchAnnouncer {
  roundStarted(a: RoundAnnouncement): Promise<void>;
}

/** The slice src/verdicts.ts depends on. Same optionality. */
export interface VerdictAnnouncer {
  verdict(a: VerdictAnnouncement): Promise<void>;
  anomaly(a: AnomalyAnnouncement): Promise<void>;
  superseded(a: SupersededAnnouncement): Promise<void>;
}

export interface AnnouncerDeps {
  cfg: Config;
  store: StateStore;
  slack: SlackWebApi;
  now?: () => Date;
  log?: (msg: string, extra?: unknown) => void;
  /** Reported by `daemon.up`; defaults to package version-ish "unknown". */
  version?: string;
  /**
   * Where the previous run's liveness lives. DOWNTIME MEASUREMENT SOURCE: the
   * `heartbeat` field of `state/status.json` (falling back to `written_at`),
   * i.e. the same snapshot the status collector and `qcr status` read. It is
   * written every daemon tick, so its age at boot IS the gap — no extra table,
   * and it survives a container replacement because the state volume does.
   */
  statusPath?: string;
  /** Test seam for the above (returns the file contents, or undefined). */
  readStatus?: () => string | undefined;
  /** Duplicate-socket-consumer signal. NOT a channel post — ops signals are
   * off for the channel; wire.ts hooks this to the overseer-inject anomaly
   * path. */
  onAnomalySignal?: (message: string) => void | Promise<void>;
  /** Bound on the shutdown announcement so it can never delay an exit. */
  stopTimeoutMs?: number;
  /** Timer seam, identical in shape to the one src/slack/api.ts and
   * src/slack/socket.ts expose: tests drive the heartbeat interval and the
   * shutdown budget without real timers. Defaults to the globals. */
  setTimeoutFn?: (fn: () => void, ms: number) => unknown;
  clearTimeoutFn?: (handle: unknown) => void;
  setIntervalFn?: (fn: () => void, ms: number) => unknown;
  clearIntervalFn?: (handle: unknown) => void;
}

/** Node timers are unref-able; an injected fake usually is not. */
function unref(handle: unknown): void {
  (handle as { unref?: () => void } | undefined)?.unref?.();
}

/** What admission stamped, so a claim-time refusal can undo it. */
interface Admission {
  key: string;
  prior: SlackCooldownRow | undefined;
}

interface PostRequest {
  idemKey: string;
  kind: SlackPostKind;
  text: string;
  /** PR-scoped posts thread under the PR's root (or become it). */
  pr?: number;
  /** Set on every post admitted by `announcementAllowed` (its return value):
   * the rolling-hour ceiling is re-read just before the row is claimed
   * (admission reserves no slot), and a refusal there puts the cooldown row
   * back as admission found it — an hour-limiter refusal writes nothing
   * (policy.ts decideAnnouncement). Lifecycle posts leave it unset — they
   * count, they are never blocked (header rule 3). */
  hourCapped?: Admission;
  /** Re-read inside the lane just before the claim: false drops the post,
   * and an admitted one gets its cooldown row back as admission found it. */
  stillTrue?: () => boolean;
}

/** One `pr.not_picked_up` candidate, as the scan reports it. */
export interface NotPickedUpItem {
  pr: number;
  age_min: number;
  queue_depth: number;
  running: number;
  max_concurrent: number;
}

/**
 * Whether a PR is in the queue for a review slot: queued, not paused,
 * triggered, and not held by an open FAILED_LOUD incident (that hold waits for
 * its retry or the operator, whatever the free slots, and its own alert says
 * so). The 🐢 notice's queue count counts exactly these.
 */
function queuedForSlot(store: StateStore, p: PrStateRow): boolean {
  return p.state === "queued" && !p.paused && !!p.trigger_ts && !store.openReviewFailure(p.number);
}

/**
 * Whether a PR is waiting past `pickup_grace_min` for a review slot: queued
 * for one (`queuedForSlot`), past the grace, and with no round started since
 * its trigger.
 */
function waitingForSlot(store: StateStore, p: PrStateRow, graceMs: number, nowMs: number): boolean {
  if (!queuedForSlot(store, p)) return false;
  const triggered = Date.parse(p.trigger_ts!);
  if (!Number.isFinite(triggered)) return false;
  if (nowMs - triggered <= graceMs) return false;
  // A round already answering this trigger means the PR was picked up.
  return !store.roundsFor(p.number).some((r) => Date.parse(r.started_at) >= triggered);
}

/**
 * PRs that have waited past `pickup_grace_min` for a review slot
 * (`waitingForSlot`). Pure over the store — the caller drives it on a timer.
 */
export function scanNotPickedUp(
  store: StateStore,
  cfg: Config,
  now: Date = new Date(),
): NotPickedUpItem[] {
  const graceMs = cfg.slack.policy.pickup_grace_min * 60_000;
  const queued = store.allPrs().filter((p) => queuedForSlot(store, p));
  const running = store.runningRounds().length;
  const waiting = queued.filter((p) => waitingForSlot(store, p, graceMs, now.getTime()));
  return waiting.map((p) => ({
    pr: p.number,
    age_min: Math.round((now.getTime() - Date.parse(p.trigger_ts!)) / 60_000),
    queue_depth: queued.length,
    running,
    max_concurrent: cfg.daemon.max_concurrent_rounds,
  }));
}

/**
 * The announcement an open incident's alert is made with, chosen as
 * verdicts.ts chooses it: an incident waiting on its automatic retry is
 * FAILED_LOUD whatever its stage; otherwise the round deadline and a
 * malformed verdict open incidents of their own (recorded as `round_deadline`
 * and `malformed_verdict`), and every other stage is an exhausted recovery.
 */
export function incidentAnnouncementKind(
  failure: Pick<ReviewFailureRow, "stage" | "next_action">,
): AnomalyAnnouncement["kind"] {
  if (failure.next_action === "retry_wait") return "failed_loud";
  if (failure.stage === "round_deadline") return "overdue";
  if (failure.stage === "malformed_verdict") return "malformed";
  return "failed_loud";
}

/** An open incident's episode: what its Slack message must currently say is owed. */
function incidentEpisodeKey(failure: Pick<ReviewFailureRow, "incident_id" | "reopen_epoch">) {
  return `${failure.incident_id}@${failure.reopen_epoch ?? 0}`;
}

export class SlackAnnouncer implements DispatchAnnouncer, VerdictAnnouncer {
  private heartbeatTimer: unknown = null;
  private lastConnections = 1;
  /** Recoveries (`incident_id@recovered_at`) whose correction Slack has
   * ACCEPTED in this process. A refused edit stays out and is retried on the
   * next tick; a restart forgets the set and re-applies the (identical) edit
   * once. Keyed on the recovery, not the incident: a reopened-then-recovered
   * incident is a new recovery and owes its own correction. */
  private readonly correctedIncidents = new Set<string>();
  /** Open incidents' episodes (`incident_id@reopen_epoch`) whose message Slack
   * ACCEPTED as saying work is owed in this process: the alert posted in that
   * episode, or its reopening edit. A reopened incident missing here is
   * re-announced by the heartbeat; a restart forgets the set and re-applies
   * the (identical) edit once. */
  private readonly announcedEpisodes = new Set<string>();
  /** Ledger keys this process claimed — an unsettled claim it did not make
   * is a previous run's, interrupted mid-post. */
  /** Idem keys whose post request is awaiting Slack's answer in this process. */
  private readonly inFlight = new Set<string>();
  /** Incidents whose ambiguous alert claim this process has already logged. */
  private readonly ambiguousIncidents = new Set<string>();
  /** Tail of each posting lane (one per PR, else one per idem key). */
  private readonly lanes = new Map<string, Promise<unknown>>();
  /** Tail of each PR's announcement lane (`inPrOrder`). */
  private readonly announcements = new Map<number, Promise<unknown>>();
  /** Corrections to one incident execute in order, including recovery edits. */
  private readonly incidentEdits = new Map<string, Promise<unknown>>();
  private readonly setTimeoutFn: (fn: () => void, ms: number) => unknown;
  private readonly clearTimeoutFn: (handle: unknown) => void;
  private readonly setIntervalFn: (fn: () => void, ms: number) => unknown;
  private readonly clearIntervalFn: (handle: unknown) => void;

  constructor(private readonly deps: AnnouncerDeps) {
    this.setTimeoutFn = deps.setTimeoutFn ?? ((fn, ms) => setTimeout(fn, ms));
    this.clearTimeoutFn =
      deps.clearTimeoutFn ?? ((h) => clearTimeout(h as ReturnType<typeof setTimeout>));
    this.setIntervalFn = deps.setIntervalFn ?? ((fn, ms) => setInterval(fn, ms));
    this.clearIntervalFn =
      deps.clearIntervalFn ?? ((h) => clearInterval(h as ReturnType<typeof setInterval>));
  }

  /** Inert when `[slack] enabled = false`: zero posts, zero state writes. */
  get enabled(): boolean {
    return this.deps.cfg.slack.enabled;
  }

  private now(): Date {
    return (this.deps.now ?? (() => new Date()))();
  }

  private log(msg: string, extra?: unknown): void {
    (this.deps.log ?? (() => {}))(msg, extra);
  }

  // ---- the one posting path ---------------------------------------------

  /**
   * Claim, post, settle. Returns the message ts on success, undefined on any
   * refusal or failure. Every NEW message goes through here; the only other
   * Slack calls are edits and a pin of messages already posted: the
   * heartbeat's own, and an incident's (its recovery, and its reopening).
   */
  private async post(req: PostRequest): Promise<string | undefined> {
    if (!this.deps.cfg.slack.enabled) return undefined;
    // Posts on one lane run one at a time, so each reads the thread root and
    // the idem row only after the previous one settled: two causes racing on
    // a threadless PR cannot both open a root, and two retries of one failed
    // row (heartbeat ticks are unawaited) cannot both deliver. Every Slack call
    // is bounded (api.ts), so a lane cannot wedge.
    const lane = req.pr === undefined ? `key:${req.idemKey}` : `pr:${req.pr}`;
    const prev = this.lanes.get(lane) ?? Promise.resolve();
    const run = prev.then(() => this.postNow(req));
    const tail = run.catch(() => undefined);
    this.lanes.set(lane, tail);
    void tail.then(() => {
      if (this.lanes.get(lane) === tail) this.lanes.delete(lane);
    });
    return run;
  }

  private async postNow(req: PostRequest): Promise<string | undefined> {
    const { cfg, store, slack } = this.deps;

    const thread = req.pr === undefined ? undefined : store.slackThreadForPr(req.pr);
    // Root-on-first-event: with no recorded root, this post BECOMES the root.
    const threadTs = thread?.channel === cfg.slack.channel ? thread.root_ts : undefined;

    if (req.stillTrue && !req.stillTrue()) {
      this.log(`slack: announcement dropped at claim (${req.idemKey}) — no longer true`);
      if (req.hourCapped) store.restoreSlackCooldown(req.hourCapped.key, req.hourCapped.prior);
      return undefined;
    }

    if (req.hourCapped && store.slackPost(req.idemKey)?.ok !== 1) {
      const ceiling = hourlyCeiling(store, cfg, this.now());
      if (ceiling.reached) {
        this.log(`slack: announcement suppressed at claim (${req.idemKey}) — ${ceiling.reason}`);
        store.restoreSlackCooldown(req.hourCapped.key, req.hourCapped.prior);
        return undefined;
      }
    }

    // A previously FAILED attempt may be retried, claimed afresh like a new
    // one (so the rolling-hour ceiling counts it); a delivered one, or one
    // claimed and not yet settled, may not.
    const claimed =
      store.recordSlackPost({
        idem_key: req.idemKey,
        kind: req.kind,
        pr: req.pr ?? null,
        thread_ts: threadTs ?? null,
        chars: req.text.length,
      }) ||
      store.reclaimSlackPost(req.idemKey, { thread_ts: threadTs ?? null, chars: req.text.length });
    if (!claimed) {
      this.log(`slack: skipping duplicate post (${req.idemKey})`);
      return undefined;
    }
    this.inFlight.add(req.idemKey);

    let result: { ok: boolean; ts?: string; error?: string; ambiguous?: boolean };
    try {
      result = await slack.postMessage({
        channel: cfg.slack.channel,
        text: req.text,
        thread_ts: threadTs,
      });
    } catch (err) {
      result = { ok: false, error: String(err), ambiguous: true };
    } finally {
      this.inFlight.delete(req.idemKey);
    }
    if (!result.ok || !result.ts) {
      if (result.ambiguous || result.ok) {
        // Keep the existing reservation: Slack may have accepted this create.
        store.noteSlackPostUnknown(req.idemKey, result.error ?? "no ts returned");
        this.log(`slack: delivery unknown (${req.idemKey})`, result.error ?? "no ts returned");
        return undefined;
      }
      store.settleSlackPost(req.idemKey, { ok: false, error: result.error ?? "no ts returned" });
      this.log(`slack: post failed (${req.idemKey})`, result.error);
      return undefined;
    }
    const ts = result.ts;
    store.db.transaction(() => {
      store.settleSlackPost(req.idemKey, { ok: true, ts });
      if (req.pr !== undefined) {
        if (threadTs === undefined)
          store.upsertSlackThread({ pr: req.pr, channel: cfg.slack.channel, root_ts: ts });
        else store.touchSlackThread(req.pr);
      }
    })();
    return result.ts;
  }

  /**
   * The order a PR's lifecycle announcements are made in — a round's pickup,
   * its verdict, an anomaly, a supersede — is the order they were CALLED in,
   * whoever calls: dispatch and the verdict watcher both fire and forget, and
   * the lane is reserved synchronously on the call, so neither waits on
   * Slack and a later round's pickup can never overtake the verdict or
   * alert called before it. The whole announcement runs in the lane, an
   * incident's edit included, not just its post.
   */
  private inPrOrder(pr: number, fn: () => Promise<void>): Promise<void> {
    const prev = this.announcements.get(pr) ?? Promise.resolve();
    const run = prev.then(fn);
    const tail = run.catch(() => undefined);
    this.announcements.set(pr, tail);
    void tail.then(() => {
      if (this.announcements.get(pr) === tail) this.announcements.delete(pr);
    });
    return run;
  }

  /** A PR's round by its number (`round_no` is unique per PR). */
  private roundRow(pr: number, roundNo: number) {
    return this.deps.store.roundsFor(pr).find((r) => r.round_no === roundNo);
  }

  /** Lifecycle gate: the cause's own switch, nothing more (see header). */
  private lifecycleEnabled(cause: string): boolean {
    if (!this.enabled) return false;
    if (causePolicy(this.deps.cfg, cause).enabled) return true;
    this.log(`slack: lifecycle cause '${cause}' is disabled`);
    return false;
  }

  /** Unprompted-cause gate: switch + cooldown + fold + rolling-hour ceiling.
   * Mutates on decide, exactly like AlertPolicy — so a caller can never fire
   * without paying the cooldown. */
  private announcementAllowed(
    cause: string,
    pr?: number | null,
    escalated?: boolean,
  ): Admission | undefined {
    if (!this.enabled) return undefined;
    const prior = this.deps.store.slackCooldown(announcementKey(cause, pr));
    const d = decideAnnouncement(
      this.deps.store,
      this.deps.cfg,
      { cause, pr, escalated },
      this.now(),
    );
    if (!d.allow) {
      this.log(`slack: announcement '${d.key}' suppressed — ${d.reason ?? d.block}`);
      return undefined;
    }
    return { key: d.key, prior };
  }

  /** The policy-timezone day token — the shared opsDay (src/eod.ts) over
   * this section's zone; no private day-naming copy. */
  private policyDay(): string {
    return opsDay(this.deps.cfg.slack.policy.timezone, this.now());
  }

  /** Coarse buckets keep a repeatable cause idempotent across a restart while
   * still letting it speak again later (the cooldown decides when). */
  private hourBucket(): string {
    return this.now().toISOString().slice(0, 13);
  }

  /** The ledger key of a PR's not-picked-up notice this hour. */
  private notPickedUpKey(pr: number): string {
    return `pr.not_picked_up:${pr}:${this.hourBucket()}`;
  }

  private minuteBucket(): string {
    return this.now().toISOString().slice(0, 16);
  }

  // ---- thread lifecycle --------------------------------------------------

  /**
   * A round was created. Says the pickup message the first time — as the
   * thread ROOT when nothing has spoken for this PR yet, or as the first REPLY
   * when a `pr.not_picked_up` notice already opened the thread (the rule is
   * root-on-first-event, NOT pickup-only-if-first) — and the 🔄 line in-thread
   * on every genuinely later round.
   *
   * The branch is on the PICKUP POST, never on thread existence: a thread the
   * 🐢 notice opened must still receive the pickup template, and a 🔄 line
   * ("you pushed new commits") about a PR that was merely queued would be a
   * lie. `round_no` is MAX+1 per PR (StateStore.startRound), so round 1 can
   * never be a re-round — that guard keeps a replayed first round silent
   * instead of inventing a 🔄 line for it.
   */
  roundStarted(a: RoundAnnouncement): Promise<void> {
    return this.inPrOrder(a.pr, () => this.roundStartedNow(a));
  }

  private async roundStartedNow(a: RoundAnnouncement): Promise<void> {
    if (!this.enabled) return;
    const { store, cfg } = this.deps;
    // A previously FAILED pickup (ok = 0) is retried by `post`, so it does not
    // count as said.
    // With pickup switched off nothing is owed before a later round, so the
    // re-round line keeps its own switch.
    const pickupSaid = store.slackPost(`pickup:${a.pr}`)?.ok === 1;
    if (!pickupSaid && this.lifecycleEnabled(LIFECYCLE_CAUSES.pickup)) {
      await this.post({
        idemKey: `pickup:${a.pr}`,
        kind: "pickup",
        pr: a.pr,
        text: pickupMessage(cfg, {
          pr: a.pr,
          title: a.title,
          author: a.author,
          round_no: a.round_no,
          round_type: a.round_type,
          changed_files: a.changed_files,
          additions: a.additions,
          deletions: a.deletions,
          lenses: a.lenses,
        }),
      });
    } else if (a.round_no > 1 && this.lifecycleEnabled(LIFECYCLE_CAUSES.reRound)) {
      // A push is claimed only when the head moved since the previous round's.
      const previous = store
        .roundsFor(a.pr)
        .filter((r) => r.round_no < a.round_no && r.head_sha)
        .at(-1);
      const sameHead = previous?.head_sha?.toLowerCase() === a.head_sha.toLowerCase();
      const reason: ReRoundReason =
        a.reason ??
        (a.round_type === "staleness"
          ? { kind: "base_moved" }
          : sameHead
            ? { kind: "same_head" }
            : { kind: "pushed" });
      await this.post({
        idemKey: `reround:${a.pr}:${a.round_no}`,
        kind: "announce",
        pr: a.pr,
        text: reRoundMessage({ round_no: a.round_no, reason, head_sha: a.head_sha }),
      });
    }
  }

  /** The verdict, in-thread. Never `reply_broadcast`, whatever
   * `broadcast_verdicts` says — the seam has no broadcast parameter at all. */
  verdict(a: VerdictAnnouncement): Promise<void> {
    return this.inPrOrder(a.pr, () => this.verdictNow(a));
  }

  private async verdictNow(a: VerdictAnnouncement): Promise<void> {
    if (!this.lifecycleEnabled(LIFECYCLE_CAUSES.verdict)) return;
    const author = a.author ?? this.deps.store.getPr(a.pr)?.author ?? "";
    // The event GitHub holds for the review: a COMMENT is no approval and no
    // change request, whatever the verdict.
    const postedEvent = this.roundRow(a.pr, a.round_no)?.posted_event ?? null;
    await this.post({
      idemKey: `verdict:${a.pr}:${a.round_no}`,
      kind: "verdict",
      pr: a.pr,
      text: verdictMessage(this.deps.cfg, {
        pr: a.pr,
        author,
        round_no: a.round_no,
        verdict: a.verdict,
        ...(a.approval_withheld ? { approval_withheld: true } : {}),
        summary: a.summary,
        duration_min: Math.max(0, Math.round((a.duration_s ?? 0) / 60)),
        posted_event: postedEvent,
      }),
    });
  }

  /** A round outlived by a newer one. Wording per AGENTS.md invariant 2. */
  superseded(a: SupersededAnnouncement): Promise<void> {
    return this.inPrOrder(a.pr, () => this.supersededNow(a));
  }

  private async supersededNow(a: SupersededAnnouncement): Promise<void> {
    if (!this.lifecycleEnabled(LIFECYCLE_CAUSES.superseded)) return;
    await this.post({
      idemKey: `superseded:${a.pr}:${a.old_round_no}`,
      kind: "announce",
      pr: a.pr,
      text: supersededMessage(a),
    });
  }

  // ---- unprompted causes -------------------------------------------------

  /** Overdue / malformed: both return the PR to its standing-verdict state
   * (never a park) and neither implies an approval. A round-less anomaly has
   * nothing to say and stays silent — except a FAILED_LOUD incident of
   * conversation work (a failed wake, no round), which holds the PR's review
   * as any incident does and is announced by its incident id. */
  anomaly(a: AnomalyAnnouncement): Promise<void> {
    return this.inPrOrder(a.pr, () => this.anomalyNow(a));
  }

  private async anomalyNow(a: AnomalyAnnouncement): Promise<void> {
    if (!this.enabled) return;
    if (a.round_no === null && !(a.kind === "failed_loud" && a.incident_id)) return;
    const { cause, text } = this.anomalyMessage(a);
    if (!causePolicy(this.deps.cfg, cause).enabled) return;
    // An incident already announced is announced again when it reopens (or
    // fails again before it recovered): its one message — which a recovery
    // corrected to "recovered" — is edited to say work is owed again, where a
    // second post would be refused by the ledger and leave it claiming
    // recovery.
    const prior = a.incident_id ? this.deps.store.slackPost(a.incident_id) : undefined;
    if (a.incident_id && prior?.ok === 1 && prior.ts) {
      const failure = this.deps.store.openReviewFailure(a.pr);
      if (failure?.incident_id !== a.incident_id) return;
      const owed: SlackReopeningRow = {
        incident_id: a.incident_id,
        generation: randomUUID(),
        pr: a.pr,
        episode: String(failure.reopen_epoch ?? 0),
        cause,
        text,
        ts: prior.ts,
        channel: this.deps.cfg.slack.channel,
      };
      this.deps.store.queueSlackReopening(owed);
      await this.retryReopening(owed);
      return;
    }
    // An anomaly is a genuine escalation: it may spend the day's one bypass.
    const admitted = this.announcementAllowed(cause, a.pr, true);
    if (!admitted) return;
    const ts = await this.post({
      idemKey: a.incident_id ?? `${cause}:${a.pr}:${a.round_no}`,
      kind: "announce",
      hourCapped: admitted,
      pr: a.pr,
      text,
    });
    if (ts && a.incident_id) {
      const failure = this.deps.store.openReviewFailure(a.pr);
      if (failure?.incident_id === a.incident_id)
        this.announcedEpisodes.add(incidentEpisodeKey(failure));
    }
  }

  private async retryReopening(owed: SlackReopeningRow): Promise<void> {
    const { store, cfg } = this.deps;
    const current = (): boolean => {
      const failure = store.openReviewFailure(owed.pr);
      return (
        failure?.incident_id === owed.incident_id &&
        String(failure.reopen_epoch ?? 0) === owed.episode
      );
    };
    if (!current()) {
      store.clearSlackReopening(owed.incident_id, owed.generation);
      return;
    }
    if (!this.enabled || !causePolicy(cfg, owed.cause).enabled) return;
    const edited = await this.editIncident(
      owed.incident_id,
      owed.ts,
      owed.text,
      "reopening",
      () => current() && causePolicy(cfg, owed.cause).enabled,
      owed.channel,
    );
    if (edited) {
      store.clearSlackReopening(owed.incident_id, owed.generation);
      this.announcedEpisodes.add(`${owed.incident_id}@${owed.episode}`);
    }
  }

  /** An anomaly's policy cause and its message, chosen once by its kind. */
  private anomalyMessage(a: AnomalyAnnouncement): {
    cause: string;
    text: string;
  } {
    const { cfg } = this.deps;
    // Only a failed wake's incident reaches here without a round.
    const roundNo = a.round_no ?? 0;
    switch (a.kind) {
      case "overdue":
        return {
          cause: "round.overdue",
          text: causeMessage(cfg, {
            cause: "round.overdue",
            pr: a.pr,
            round_no: roundNo,
            deadline_min: a.deadline_min,
          }),
        };
      case "failed_loud": {
        // A transient failure with nothing posted waits on its automatic
        // retry: the message says when, and that u need not wait for it.
        const failure = this.deps.store.openReviewFailure(a.pr);
        const retryAt =
          failure &&
          (a.incident_id === undefined || failure.incident_id === a.incident_id) &&
          failure.next_action === "retry_wait" &&
          failure.next_retry_at
            ? failure.next_retry_at
            : null;
        const what =
          a.round_no === null ? "conversation work (a failed wake)" : `round ${a.round_no}`;
        return {
          cause: "review.failed_loud",
          text: retryAt
            ? `⛔ #${a.pr} ${what} exhausted its immediate recovery — review work is still owed. Automatic retry at ${retryAt.slice(11, 16)}Z; u on the board retries now.`
            : `⛔ #${a.pr} ${what} exhausted automatic recovery — review work is still owed. Use u on the board to recover.`,
        };
      }
      case "malformed":
        return {
          cause: "round.malformed_verdict",
          text: causeMessage(cfg, {
            cause: "round.malformed_verdict",
            pr: a.pr,
            round_no: roundNo,
            // A review GitHub confirmed was posted, whatever the verdict file says.
            gh_review_id:
              a.round_no === null ? null : (this.roundRow(a.pr, a.round_no)?.gh_review_id ?? null),
          }),
        };
    }
  }

  /** Edit an incident's message; true when Slack accepted the edit. A refusal
   * is logged with the incident and the message, and owed to the caller. */
  private async editIncident(
    incidentId: string,
    ts: string,
    text: string,
    what: "recovery" | "reopening",
    isCurrent: () => boolean,
    channel?: string,
  ): Promise<boolean> {
    const prior = this.incidentEdits.get(incidentId) ?? Promise.resolve();
    const run = prior.then(async () => {
      // State can change while an earlier Slack request is in flight. An
      // obsolete correction must not overwrite the current episode's message.
      if (!this.enabled || !isCurrent()) return false;
      const { cfg, slack } = this.deps;
      try {
        const res = await slack.updateMessage({ channel: channel ?? cfg.slack.channel, ts, text });
        if (!res.ok)
          this.log(`slack: failure ${what} update failed (${incidentId}, ts ${ts})`, res.error);
        return res.ok;
      } catch (err) {
        this.log(`slack: failure ${what} update threw (${incidentId}, ts ${ts})`, err);
        return false;
      }
    });
    const tail = run.catch(() => undefined);
    this.incidentEdits.set(incidentId, tail);
    void tail.then(() => {
      if (this.incidentEdits.get(incidentId) === tail) this.incidentEdits.delete(incidentId);
    });
    return run;
  }

  /** A PR still waiting for a slot. This may be the FIRST event on the PR, in
   * which case it opens the thread (root-on-first-event). The wait is read
   * again just before the claim: a round dispatch started meanwhile drops the
   * notice. True when Slack confirmed the post. */
  async notPickedUp(item: NotPickedUpItem): Promise<boolean> {
    const admitted = this.announcementAllowed("pr.not_picked_up", item.pr);
    if (!admitted) return false;
    const { store, cfg } = this.deps;
    const ts = await this.post({
      idemKey: this.notPickedUpKey(item.pr),
      kind: "announce",
      hourCapped: admitted,
      stillTrue: () => {
        const row = store.getPr(item.pr);
        return (
          row !== undefined &&
          waitingForSlot(
            store,
            row,
            cfg.slack.policy.pickup_grace_min * 60_000,
            this.now().getTime(),
          )
        );
      },
      pr: item.pr,
      text: causeMessage(cfg, { cause: "pr.not_picked_up", ...item }),
    });
    return ts !== undefined;
  }

  /** Run the scan and announce every hit. Returns the PRs whose notice Slack
   * confirmed in this sweep — a retried one included, an unknown one not. */
  async announceNotPickedUp(): Promise<number[]> {
    if (!this.enabled) return [];
    const announced: number[] = [];
    for (const item of scanNotPickedUp(this.deps.store, this.deps.cfg, this.now())) {
      if (await this.notPickedUp(item)) announced.push(item.pr);
    }
    return announced;
  }

  /** The Slack answer budget ran out — said once a day, never per refusal. */
  async capReached(cap: number): Promise<void> {
    const admitted = this.announcementAllowed("slack.cap_reached");
    if (!admitted) return;
    await this.post({
      idemKey: `slack.cap_reached:${this.policyDay()}`,
      kind: "announce",
      hourCapped: admitted,
      text: causeMessage(this.deps.cfg, { cause: "slack.cap_reached", cap }),
    });
  }

  // ---- daemon lifecycle --------------------------------------------------

  /** Previous run's liveness instant from state/status.json (see AnnouncerDeps
   * .statusPath for why that file is the source). */
  lastHeartbeatIso(): string | undefined {
    const raw = this.readStatusRaw();
    if (raw === undefined) return undefined;
    try {
      const snap = JSON.parse(raw) as { heartbeat?: unknown; written_at?: unknown };
      const value = snapshotHeartbeat(snap);
      return value !== null && Number.isFinite(Date.parse(value)) ? value : undefined;
    } catch (err) {
      this.log("slack: status.json unreadable for downtime measurement", err);
      return undefined;
    }
  }

  private readStatusRaw(): string | undefined {
    if (this.deps.readStatus) return this.deps.readStatus();
    const path = this.deps.statusPath;
    if (!path || !existsSync(path)) return undefined;
    try {
      return readFileSync(path, "utf8");
    } catch (err) {
      this.log("slack: status.json read failed", err);
      return undefined;
    }
  }

  /**
   * Announce a restart ONLY when the measured gap exceeds
   * `downtime_notice_min`. Shorter gaps are deploy noise: the socket overlaps,
   * nothing is lost, and a line about it would be pure spam. The gap that IS
   * reported is the measured one — never rounded into a reassuring shape.
   */
  async daemonUp(): Promise<boolean> {
    if (!this.enabled) return false;
    const last = this.lastHeartbeatIso();
    if (last === undefined) return false; // first ever boot: nothing was missed
    const gapMs = this.now().getTime() - Date.parse(last);
    if (gapMs <= this.deps.cfg.slack.policy.downtime_notice_min * 60_000) return false;
    const admitted = this.announcementAllowed("daemon.up");
    if (!admitted) return false;
    const ts = await this.post({
      idemKey: `daemon.up:${this.minuteBucket()}`,
      kind: "announce",
      hourCapped: admitted,
      text: causeMessage(this.deps.cfg, {
        cause: "daemon.up",
        version: this.deps.version ?? "unknown",
        gap: formatGap(gapMs),
        last_heartbeat: isoSeconds(last),
      }),
    });
    return ts !== undefined;
  }

  /** Best-effort goodbye, bounded so shutdown can never wait on Slack. */
  async daemonStopping(reason: string): Promise<void> {
    const admitted = this.announcementAllowed("daemon.stopping");
    if (!admitted) return;
    const budget = this.deps.stopTimeoutMs ?? 3000;
    const post = this.post({
      idemKey: `daemon.stopping:${this.minuteBucket()}`,
      kind: "announce",
      hourCapped: admitted,
      text: causeMessage(this.deps.cfg, { cause: "daemon.stopping", reason }),
    });
    let timer: unknown;
    try {
      await Promise.race([
        post,
        new Promise<void>((resolve) => {
          timer = this.setTimeoutFn(() => resolve(), budget);
          unref(timer);
        }),
      ]);
    } catch (err) {
      this.log("slack: stopping announcement failed", err);
    } finally {
      if (timer !== undefined) this.clearTimeoutFn(timer);
    }
  }

  // ---- owed incident alerts ----------------------------------------------

  /**
   * Every open FAILED_LOUD incident is owed its alert, and the first one can
   * be lost: a definite refusal settles the claim `ok = 0` and nothing posts
   * it again, and an announcement queued behind a slow Slack dies with the
   * process. Each heartbeat re-announces an open incident whose post is
   * missing or refused, under its own idem key (`incident_id`), through
   * `anomaly` — the cause switch and the cooldown still apply, and the
   * ledger still refuses a second delivery.
   *
   * An AMBIGUOUS claim (claimed, no ts, not in flight here) is never
   * re-posted: Slack may have accepted it, and the no-duplicate rule is the
   * ledger's whole point. It is logged once per process instead.
   *
   * The re-post says what the original would have said: the incident's
   * recorded stage and next action name its cause (`incidentAnnouncementKind`).
   *
   * A REOPENED incident whose message a recovery corrected is owed its
   * reopening too: when no edit or post in its current episode was accepted
   * in this process and none is queued, `anomaly` edits the message back to
   * owed (the same edit a reopening announcement makes).
   */
  private owedIncidentAlerts(): AnomalyAnnouncement[] {
    const { store, cfg } = this.deps;
    let open;
    let queuedReopenings;
    try {
      open = store.openReviewFailures();
      queuedReopenings = new Set(store.owedSlackReopenings().map((r) => r.incident_id));
    } catch (err) {
      this.log("slack: open incidents unreadable — owed alerts not checked", err);
      return [];
    }
    const live = new Set(open.map(incidentEpisodeKey));
    for (const key of this.announcedEpisodes)
      if (!live.has(key)) this.announcedEpisodes.delete(key);
    const owed: AnomalyAnnouncement[] = [];
    for (const failure of open) {
      const kind = incidentAnnouncementKind(failure);
      // A round-less incident (a failed wake's) is announced as FAILED_LOUD
      // and owed like any other; a round-less one of another kind stays
      // silent, as `anomaly` keeps it.
      if (failure.round_no === null && kind !== "failed_loud") continue;
      const id = failure.incident_id;
      const post = store.slackPost(id);
      if (post?.ok === 1) {
        if (!post.ts) {
          if (!this.inFlight.has(id) && !this.ambiguousIncidents.has(id)) {
            this.ambiguousIncidents.add(id);
            this.log(
              `slack: the alert for ${id} (#${failure.pr}) may or may not have posted — not re-posted (${post.error ?? "no answer"})`,
            );
          }
          continue;
        }
        // Episode 0 was never recovered, so its message was never corrected.
        // A PR announcement still running in this process may yet say the
        // episode: the next heartbeat looks again.
        if (
          (failure.reopen_epoch ?? 0) === 0 ||
          this.announcedEpisodes.has(incidentEpisodeKey(failure)) ||
          queuedReopenings.has(id) ||
          this.announcements.has(failure.pr)
        )
          continue;
      }
      owed.push({
        pr: failure.pr,
        round_no: failure.round_no,
        kind,
        deadline_min: cfg.daemon.round_deadline_min,
        incident_id: id,
      });
    }
    return owed;
  }

  // ---- pinned heartbeat --------------------------------------------------

  /**
   * One message, posted once and edited forever: its staleness is what shows
   * the current gap. The ts lives in the post ledger under a fixed idem key, so
   * a restart updates the same message instead of littering the channel.
   */
  async heartbeat(): Promise<string | undefined> {
    if (!this.enabled) return undefined;
    const { store, cfg, slack } = this.deps;
    for (const owed of store.owedSlackReopenings()) await this.retryReopening(owed);
    // Collected synchronously: a heartbeat with nothing owed adds no await.
    for (const owed of this.owedIncidentAlerts()) {
      try {
        await this.anomaly(owed);
      } catch (err) {
        this.log(`slack: owed alert for ${owed.incident_id} failed`, err);
      }
    }
    const refreshedAt = this.now();
    // The banner names only a JUST-recovered incident; the incident message's
    // correction is owed until Slack accepts it, whatever the tick cadence —
    // so it reads a day-long window and retries a refusal.
    const recoveries = store.recentReviewRecoveries(
      new Date(refreshedAt.getTime() - RECOVERY_BANNER_WINDOW_MS).toISOString(),
    );
    const owed = store.recentReviewRecoveries(
      new Date(refreshedAt.getTime() - RECOVERY_CORRECTION_WINDOW_MS).toISOString(),
    );
    const recoveryKey = (r: { incident_id: string; recovered_at: string | null }) =>
      `${r.incident_id}@${r.recovered_at ?? ""}`;
    const stillOwed = new Set(owed.map(recoveryKey));
    for (const key of this.correctedIncidents)
      if (!stillOwed.has(key)) this.correctedIncidents.delete(key);
    for (const recovered of owed) {
      if (this.correctedIncidents.has(recoveryKey(recovered))) continue;
      const incidentPost = store.slackPost(recovered.incident_id);
      if (!incidentPost?.ts) continue;
      const edited = await this.editIncident(
        recovered.incident_id,
        incidentPost.ts,
        `✓ #${recovered.pr} review failure recovered via ${recovered.recovery ?? "operator action"} — ${recovered.incident_id}`,
        "recovery",
        () =>
          store
            .recentReviewRecoveries(recovered.recovered_at!)
            .some(
              (current) =>
                current.incident_id === recovered.incident_id &&
                current.recovered_at === recovered.recovered_at,
            ),
      );
      if (edited) this.correctedIncidents.add(recoveryKey(recovered));
    }
    const recovered = recoveries[0];
    const openFailures = store.openReviewFailures();
    const retrying = openFailures.filter((f) => f.next_action === "retry_wait").length;
    const text = heartbeatMessage({
      refreshed_at: refreshedAt.toISOString(),
      running: store.runningRounds().length,
      max_concurrent: cfg.daemon.max_concurrent_rounds,
      queued: store.allPrs().filter((p) => p.state === "queued" && !p.paused).length,
      failed_loud: openFailures.length - retrying,
      retrying,
      ...(recovered ? { recovered_incident: recovered.incident_id } : {}),
      dry_run: cfg.dry_run,
    });
    let existing = store.slackPost(HEARTBEAT_IDEM_KEY);
    // A claim with no message and no outcome whose request is not awaiting
    // Slack in this process is a previous run's (killed mid-post) or this
    // run's own ambiguous attempt: settle it failed so the post is retried — a heartbeat lost for good is worse than one duplicate line.
    if (existing && existing.ok === 1 && !existing.ts && !this.inFlight.has(HEARTBEAT_IDEM_KEY)) {
      store.settleSlackPost(HEARTBEAT_IDEM_KEY, {
        ok: false,
        error: "claimed by an earlier run that never settled it",
      });
      existing = store.slackPost(HEARTBEAT_IDEM_KEY);
    }
    if (existing?.ts) {
      let missing = false;
      try {
        const res = await slack.updateMessage({
          channel: cfg.slack.channel,
          ts: existing.ts,
          text,
        });
        if (!res.ok) {
          this.log("slack: heartbeat update failed", res.error);
          missing = res.error === "message_not_found" && !res.ambiguous;
        }
      } catch (err) {
        this.log("slack: heartbeat update threw", err);
      }
      if (!missing) return existing.ts;
      if (!store.forgetMissingSlackMessage(HEARTBEAT_IDEM_KEY, existing.ts))
        return store.slackPost(HEARTBEAT_IDEM_KEY)?.ts ?? undefined;
    }
    const ts = await this.post({ idemKey: HEARTBEAT_IDEM_KEY, kind: "announce", text });
    if (ts) {
      // Pinning may be refused (`no_permission`) — the operator can pin by hand.
      try {
        const pin = await slack.pinsAdd({ channel: cfg.slack.channel, ts });
        if (!pin.ok) this.log(`slack: heartbeat pin skipped (${pin.error ?? "unknown"})`);
      } catch (err) {
        this.log("slack: heartbeat pin threw", err);
      }
    }
    return ts;
  }

  /** Drive the heartbeat on `heartbeat_interval_min`. Idempotent. */
  startHeartbeat(): void {
    if (!this.enabled || this.heartbeatTimer) return;
    const tick = () =>
      void this.heartbeat().catch((err) => this.log("slack: heartbeat tick failed", err));
    tick();
    const every = Math.max(1, this.deps.cfg.slack.policy.heartbeat_interval_min) * 60_000;
    this.heartbeatTimer = this.setIntervalFn(tick, every);
    unref(this.heartbeatTimer);
  }

  stopHeartbeat(): void {
    if (this.heartbeatTimer) this.clearIntervalFn(this.heartbeatTimer);
    this.heartbeatTimer = null;
  }

  // ---- ops signal (NOT a channel post) -----------------------------------

  /**
   * `hello.num_connections > 1` outside a deploy window means a second consumer
   * is eating our events. Ops signals are off for the channel, so this
   * surfaces as an anomaly callback (the overseer-inject path) only, and only
   * when the count changes — a duplicate consumer is one event, not a stream.
   */
  noteConnections(numConnections: number, opts: { deployWindow?: boolean } = {}): void {
    const previous = this.lastConnections;
    this.lastConnections = numConnections;
    if (opts.deployWindow) return;
    if (numConnections <= 1 || numConnections === previous) return;
    const message =
      `Slack socket reports ${numConnections} connections outside a deploy window — ` +
      `a second consumer is receiving (and acking) our events. Check for a stray daemon or a duplicate container.`;
    this.log(`slack: ${message}`);
    // A signal that never landed must not be remembered as delivered: forget
    // the count so the next hello with the same number raises it again.
    void new Promise<unknown>((resolve) => resolve(this.deps.onAnomalySignal?.(message))).catch(
      (err) => {
        this.log("slack: anomaly signal failed", err);
        if (this.lastConnections === numConnections) this.lastConnections = previous;
      },
    );
  }
}

/** Convenience for wiring: an announcer that is only built when
 * Slack is on, so callers can pass `undefined` straight through. */
export function makeAnnouncer(deps: AnnouncerDeps): SlackAnnouncer | undefined {
  return deps.cfg.slack.enabled ? new SlackAnnouncer(deps) : undefined;
}

export type { CauseMessageInput, ReRoundReason };
