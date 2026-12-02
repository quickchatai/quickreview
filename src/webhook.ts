// GitHub App webhook receiver.
//
// Contract: verify `X-Hub-Signature-256` in constant time over the RAW body,
// dedupe on `X-GitHub-Delivery`, persist the event, answer 200 within GitHub's
// 10s budget, then interpret asynchronously. GitHub never retries a failed
// delivery — the reconcile poll (reconcile.ts) is the correctness backbone;
// this path is only the fast one.
import { createHmac, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { captureFromEvent, recordCapturedComment } from "./capture.js";
import { reviewTeamSlug, type Config } from "./config.js";
import { botAccountLogin } from "@quickchatai/pi-quickreview/src/identity.js";
import { interpretReviewEvent, isFeedbackBody, ledgerFeedbackSignal } from "./feedback.js";
import { applyEvent as applyEventFor, mergedOverBlock } from "./statemachine.js";
import { WORKER_FAILURES_DRAIN_REASON, type StateStore, type StatusSnapshot } from "./state.js";
import { blockedPrAuthor } from "./pr-conversation.js";
import {
  SECURITY_DEFAULTS,
  STATE_MACHINES_DEFAULTS,
} from "@quickchatai/pi-quickreview/src/reviewconfig.js";
import {
  applySecurityRequest,
  SECURITY_REQUEST_KIND,
  securityCommandDecision,
  withdrawLabelSecurityRequest,
} from "./securityrequest.js";
import { STATE_REQUEST, STATE_REQUEST_KIND } from "./staterequest.js";

// ---- signature -----------------------------------------------------------

/** Constant-time `sha256=<hex>` check over the raw bytes. False on a missing
 * header, a wrong prefix, or a length mismatch (timingSafeEqual throws on
 * unequal lengths — we must not let that leak as a 500). */
export function verifySignature(raw: Buffer, header: string | undefined, secret: string): boolean {
  // An empty secret signs nothing: anyone can compute that HMAC.
  if (secret === "") return false;
  if (!header || !header.startsWith("sha256=")) return false;
  const expected = Buffer.from(signBody(raw, secret), "utf8");
  const given = Buffer.from(header, "utf8");
  if (given.length !== expected.length) return false;
  return timingSafeEqual(given, expected);
}

export function signBody(raw: Buffer | string, secret: string): string {
  return `sha256=${createHmac("sha256", secret).update(raw).digest("hex")}`;
}

// ---- interpretation ------------------------------------------------------

export interface EventPrMeta {
  number: number;
  title: string;
  author: string;
  head_sha: string;
}

export type Interpretation =
  | { kind: "trigger"; pr: number; source: "label" | "team_request"; meta: EventPrMeta }
  | { kind: "synchronize"; pr: number; meta: EventPrMeta }
  | {
      kind: "closed";
      pr: number;
      merged: boolean;
      /** GitHub's `merged_at`, when the payload carries one. */
      merged_at?: string;
      meta: EventPrMeta;
    }
  | {
      kind: "author_reply";
      pr: number;
      comment_id: number;
      in_reply_to_id: number | null;
      body: string;
      author: string;
      /** The file the replied thread sits on (the review comment's `path`),
       * when GitHub sent one — the repo facts' touched path.
       * Never part of the wake's own text. */
      path?: string;
    }
  | {
      kind: "author_pr_comment";
      pr: number;
      comment_id: number;
      body: string;
      author: string;
      created_at: string | null;
    }
  | {
      kind: "bot_comment";
      pr: number;
      comment_id: number;
      scope: "review_comment" | "issue_comment";
      /** The comment an inline reply of the bot's answered (the thread's
       * root); absent for a root and for a top-level comment. */
      in_reply_to?: number;
    }
  /** The [feedback] tuning loop — meta-signal about the review itself,
   * deliberately diverted before author_reply so it never reaches
   * ping-pong, never wakes the PR session, and never stamps the new-evidence
   * mark (`noteAuthorReply`) that would unlock a re-review. */
  | {
      kind: "feedback_comment";
      pr: number;
      comment_id: number;
      in_reply_to_id: number | null;
      author: string;
      body: string;
      scope: "review_comment" | "issue_comment" | "review";
    }
  /** A human set the bot's review aside on GitHub — it blocked them enough
   * to remove (behavioral signal; interpreted in feedback.ts). */
  | { kind: "review_set_aside"; pr: number; review_id: number; by: string }
  /** A human deleted one of the bot's comments — the bluntest noise verdict. */
  | {
      kind: "bot_comment_deleted";
      pr: number;
      comment_id: number;
      scope?: "review_comment" | "issue_comment";
    }
  /** A human took the bot off the PR (trigger label removed / team review
   * request withdrawn) before the review completed. */
  | { kind: "trigger_withdrawn"; pr: number; by: string }
  /** A maintainer asked for a security review (src/securityrequest.ts): the
   * `[security] label` set on the PR, or `@<bot> security` from an owner,
   * member or collaborator. `by` is who asked; `meta` rides a label event,
   * whose payload carries the PR (a comment's does not). */
  | {
      kind: "security_requested";
      pr: number;
      by: string;
      source: "label" | "comment";
      comment_id?: number;
      meta?: EventPrMeta;
      /** Which review was asked for; absent ⇒ a security review. A
       * state-machine request (src/staterequest.ts) rides the same
       * interpretation, with its own label and command. */
      review?: "state-machines";
      /** The payload itself says the PR is open now. A request on a PR this
       * store still holds closed (a reopen the poll has not observed) is then
       * heard as a reopen, not dropped with the delivery. */
      open?: true;
    }
  /** The `[security] label` came off the PR: a request standing on the label
   * alone is withdrawn, so putting it back asks again (src/securityrequest.ts
   * `withdrawLabelSecurityRequest`). */
  | { kind: "security_withdrawn"; pr: number; by: string; review?: "state-machines" }
  /** CI finished at a head (check_suite / workflow_run). Never a transition
   * here; its consumers are the post-approval delta recheck and the
   * withheld-approval retry, which re-queues a PR whose approval red CI held
   * back once CI at its head is green (`cigate.ts`). A suite can
   * hang off more than one PR (shared head), so `prs` is the honest list and
   * `pr` is its first entry, for the event log. */
  | { kind: "ci_completed"; pr: number; prs: number[]; head_sha: string; conclusion: string | null }
  /** A branch moved (`push`). Fanned out to the PRs that target it, again only
   * for the recheck — nothing here queues a review. */
  | { kind: "base_advanced"; branch: string; before: string; after: string }
  | { kind: "ignored"; reason: string; pr?: number };

export interface InterpretDeps {
  botLogin: string;
  triggerLabel: string;
  /** `org/team` as configured. */
  reviewTeam: string;
  /** Bot-comment registry lookup. Returning the PR number prevents a comment
   * id from ever waking a different PR session. */
  botCommentPr: (id: number) => number | undefined;
  /** Known PR author, only while a substantive bot blocking review stands. */
  blockedPrAuthor?: (pr: number) => string | undefined;
  /** `[security] label`: the PR label that asks for a security review.
   * Absent or "" ⇒ no label requests. */
  securityLabel?: string;
  /** `[security] command`: whether `@<bot> security` asks for one. Absent ⇒
   * off. */
  securityCommand?: boolean;
  /** `[state_machines] label`: the PR label that asks for a state-machine
   * review. Absent or "" ⇒ no label requests. */
  stateLabel?: string;
  /** `[state_machines] command`: whether `@<bot> state-machines` asks for
   * one. Absent ⇒ off. */
  stateCommand?: boolean;
}

function prMeta(pr: any): EventPrMeta {
  return {
    number: pr?.number ?? 0,
    title: pr?.title ?? "",
    author: pr?.user?.login ?? "",
    head_sha: pr?.head?.sha ?? "",
  };
}

function isBotUser(user: any, botLogin: string): boolean {
  return user?.type === "Bot" || user?.login === botLogin;
}

/** A deleted comment on either comment route: a human deleting one of the
 * bot's comments is the bluntest noise verdict (the bot never deletes its own —
 * it has no deletion path at all); another bot tidying up is mechanics. */
function commentDeletion(
  comment: any,
  payload: any,
  pr: number,
  botLogin: string,
  scope: "review_comment" | "issue_comment",
): Interpretation {
  if (comment?.user?.login === botLogin && !isBotUser(payload?.sender, botLogin))
    return { kind: "bot_comment_deleted", pr, comment_id: comment.id, scope };
  return { kind: "ignored", reason: "non-signal comment deletion", pr };
}

/** What both comment routes decide before their own routing: the bot's own
 * comment echoing back (registry backfill, never a reply — loop risk),
 * another bot's comment, a bot sender. Null when a human wrote it. */
function nonHumanComment(
  comment: any,
  payload: any,
  pr: number,
  scope: "review_comment" | "issue_comment",
  botLogin: string,
): Interpretation | null {
  if (comment.user?.login === botLogin) {
    const root = comment.in_reply_to_id;
    return {
      kind: "bot_comment",
      pr,
      comment_id: comment.id,
      scope,
      ...(scope === "review_comment" && Number.isSafeInteger(root) && root > 0
        ? { in_reply_to: root as number }
        : {}),
    };
  }
  if (comment.user?.type === "Bot") return { kind: "ignored", reason: "other-bot comment", pr };
  if (payload?.sender?.login === botLogin)
    return { kind: "ignored", reason: "sender is the bot", pr };
  return null;
}

/** Pure event interpreter — the whole receiver's decision logic, testable
 * without HTTP. */
export function interpretEvent(
  event: string,
  action: string | null,
  payload: any,
  deps: InterpretDeps,
): Interpretation {
  switch (event) {
    case "pull_request":
      return interpretPullRequest(action, payload, deps);
    case "pull_request_review_comment":
      return interpretReviewComment(action, payload, deps);
    case "issue_comment":
      return interpretIssueComment(action, payload, deps);
    case "pull_request_review":
      // Interpreted in feedback.ts — the vocabulary GitHub uses for
      // this event is exactly what the no-review-retraction structural guard
      // greps this module for, and feedback.ts can hold no mutation path.
      return interpretReviewEvent(action, payload, { botLogin: deps.botLogin });
    case "check_suite":
      return interpretCiCompletion(action, payload?.check_suite);
    case "workflow_run":
      return interpretCiCompletion(action, payload?.workflow_run);
    case "push":
      return interpretPush(payload);
    default:
      return { kind: "ignored", reason: `unhandled event: ${event}` };
  }
}

function interpretPullRequest(
  action: string | null,
  payload: any,
  deps: InterpretDeps,
): Interpretation {
  const pr = payload?.pull_request;
  if (!pr) return { kind: "ignored", reason: "pull_request payload without pull_request" };
  const meta = prMeta(pr);
  // Bot-authored PRs never enter the queue: the app cannot review
  // its own improvement PRs.
  if (isBotUser(pr.user, deps.botLogin))
    return { kind: "ignored", reason: "bot-authored PR", pr: meta.number };

  // A request on a PR the payload itself says is closed asks for no review: for
  // a PR not tracked here nothing would hold it back (the lifecycle's closed
  // state exists only on a tracked row), so it would be queued as new work.
  if ((action === "labeled" || action === "review_requested") && pr.state === "closed")
    return { kind: "ignored", reason: "review request on a closed PR", pr: meta.number };

  switch (action) {
    case "labeled": {
      const name = payload?.label?.name;
      if (name === deps.triggerLabel)
        return { kind: "trigger", pr: meta.number, source: "label", meta };
      if (deps.securityLabel && name === deps.securityLabel) {
        // Whoever set it counts, an auto-labeler too: the reconcile poll,
        // which never learns who set a label, honours the same label
        // (src/securityrequest.ts).
        return {
          kind: "security_requested",
          pr: meta.number,
          by: payload?.sender?.login ?? "",
          source: "label",
          meta,
          ...(pr.state === "open" ? { open: true as const } : {}),
        };
      }
      if (deps.stateLabel && name === deps.stateLabel)
        return {
          kind: "security_requested",
          review: "state-machines",
          pr: meta.number,
          by: payload?.sender?.login ?? "",
          source: "label",
          meta,
          ...(pr.state === "open" ? { open: true as const } : {}),
        };
      return { kind: "ignored", reason: `non-trigger label: ${name}`, pr: meta.number };
    }
    case "review_requested": {
      const team = payload?.requested_team;
      if (!team) return { kind: "ignored", reason: "individual review request", pr: meta.number };
      const slug: string = team.slug ?? "";
      if (slug !== reviewTeamSlug(deps.reviewTeam))
        return { kind: "ignored", reason: `other team requested: ${slug}`, pr: meta.number };
      return { kind: "trigger", pr: meta.number, source: "team_request", meta };
    }
    case "synchronize":
      return { kind: "synchronize", pr: meta.number, meta };
    case "closed":
      return {
        kind: "closed",
        pr: meta.number,
        merged: Boolean(pr.merged),
        ...(typeof pr.merged_at === "string" ? { merged_at: pr.merged_at } : {}),
        meta,
      };
    // A human removing the trigger is "take the bot off this PR" —
    // a behavioral feedback signal. The daemon consumes triggers itself
    // (label removal / team-request deletion through the gate), so a bot
    // sender is mechanics, never feedback.
    case "unlabeled": {
      const name = payload?.label?.name;
      // Whoever took it off, as whoever set it counts: the label's edge is
      // the request's (src/securityrequest.ts). Not feedback — a security
      // review asked for and then not wanted says nothing of the reviews.
      if (deps.securityLabel && name === deps.securityLabel && name !== deps.triggerLabel)
        return { kind: "security_withdrawn", pr: meta.number, by: payload?.sender?.login ?? "" };
      if (deps.stateLabel && name === deps.stateLabel && name !== deps.triggerLabel)
        return {
          kind: "security_withdrawn",
          review: "state-machines",
          pr: meta.number,
          by: payload?.sender?.login ?? "",
        };
      if (name !== deps.triggerLabel)
        return { kind: "ignored", reason: `non-trigger label removed: ${name}`, pr: meta.number };
      if (isBotUser(payload?.sender, deps.botLogin))
        return { kind: "ignored", reason: "trigger consumed by the bot", pr: meta.number };
      return { kind: "trigger_withdrawn", pr: meta.number, by: payload?.sender?.login ?? "" };
    }
    case "review_request_removed": {
      const team = payload?.requested_team;
      if (!team)
        return { kind: "ignored", reason: "individual review request removed", pr: meta.number };
      const slug: string = team.slug ?? "";
      if (slug !== reviewTeamSlug(deps.reviewTeam))
        return { kind: "ignored", reason: `other team request removed: ${slug}`, pr: meta.number };
      if (isBotUser(payload?.sender, deps.botLogin))
        return { kind: "ignored", reason: "trigger consumed by the bot", pr: meta.number };
      return { kind: "trigger_withdrawn", pr: meta.number, by: payload?.sender?.login ?? "" };
    }
    default:
      return {
        kind: "ignored",
        reason: `unhandled pull_request action: ${action}`,
        pr: meta.number,
      };
  }
}

function interpretReviewComment(
  action: string | null,
  payload: any,
  deps: InterpretDeps,
): Interpretation {
  const comment = payload?.comment;
  const pr: number = payload?.pull_request?.number ?? 0;
  if (action === "deleted")
    return commentDeletion(comment, payload, pr, deps.botLogin, "review_comment");
  if (action !== "created")
    return { kind: "ignored", reason: `unhandled review-comment action: ${action}` };
  if (!comment) return { kind: "ignored", reason: "review comment payload without comment" };

  const nonHuman = nonHumanComment(comment, payload, pr, "review_comment", deps.botLogin);
  if (nonHuman) return nonHuman;

  const inReplyTo: number | null =
    typeof comment.in_reply_to_id === "number" ? comment.in_reply_to_id : null;
  // [feedback]-prefixed comments divert here, before the
  // author_reply interpretation — they are meta-signal about the review
  // itself and must never enter ping-pong or count as new author evidence.
  if (isFeedbackBody(comment.body))
    return {
      kind: "feedback_comment",
      pr,
      comment_id: comment.id,
      in_reply_to_id: inReplyTo,
      author: comment.user?.login ?? "",
      body: comment.body ?? "",
      scope: "review_comment",
    };
  if (inReplyTo !== null && deps.botCommentPr(inReplyTo) === pr)
    return {
      kind: "author_reply",
      pr,
      comment_id: comment.id,
      in_reply_to_id: inReplyTo,
      body: comment.body ?? "",
      author: comment.user?.login ?? "",
      ...(typeof comment.path === "string" && comment.path !== "" ? { path: comment.path } : {}),
    };
  return { kind: "ignored", reason: "not a reply in this PR's bot thread", pr };
}

/** check_suite/workflow_run `completed` — the two events that carry both a head
 * sha and the PRs it belongs to. Everything else about CI is ignored. */
function interpretCiCompletion(action: string | null, run: any): Interpretation {
  if (action !== "completed") return { kind: "ignored", reason: `unhandled CI action: ${action}` };
  if (!run) return { kind: "ignored", reason: "CI payload without a run" };
  const prs: number[] = (run.pull_requests ?? [])
    .map((p: any) => Number(p?.number ?? 0))
    .filter((n: number) => Number.isInteger(n) && n > 0);
  if (prs.length === 0) return { kind: "ignored", reason: "CI completion not attached to a PR" };
  return {
    kind: "ci_completed",
    pr: prs[0] as number,
    prs,
    head_sha: typeof run.head_sha === "string" ? run.head_sha : "",
    conclusion: typeof run.conclusion === "string" ? run.conclusion : null,
  };
}

const ZERO_SHA = "0000000000000000000000000000000000000000";

/** A branch push. Only branch tips matter (tags and branch deletions do not),
 * and the daemon decides which PRs — if any — target this branch. */
function interpretPush(payload: any): Interpretation {
  const ref: string = typeof payload?.ref === "string" ? payload.ref : "";
  if (!ref.startsWith("refs/heads/"))
    return { kind: "ignored", reason: `push to a non-branch ref: ${ref}` };
  const before: string = typeof payload?.before === "string" ? payload.before : "";
  const after: string = typeof payload?.after === "string" ? payload.after : "";
  if (!before || !after || after === ZERO_SHA || before === ZERO_SHA)
    return { kind: "ignored", reason: "branch created or deleted" };
  if (payload?.deleted === true) return { kind: "ignored", reason: "branch deleted" };
  return { kind: "base_advanced", branch: ref.slice("refs/heads/".length), before, after };
}

function interpretIssueComment(
  action: string | null,
  payload: any,
  deps: InterpretDeps,
): Interpretation {
  const issue = payload?.issue;
  // The discriminator: an "issue" is a PR iff it carries `pull_request`.
  if (!issue?.pull_request) return { kind: "ignored", reason: "issue comment on a non-PR issue" };
  const comment = payload?.comment;
  const pr: number = issue.number ?? 0;
  if (!comment) return { kind: "ignored", reason: "issue comment payload without comment", pr };
  if (action === "deleted")
    return commentDeletion(comment, payload, pr, deps.botLogin, "issue_comment");
  if (action !== "created")
    return { kind: "ignored", reason: `unhandled issue-comment action: ${action}`, pr };

  const nonHuman = nonHumanComment(comment, payload, pr, "issue_comment", deps.botLogin);
  if (nonHuman) return nonHuman;

  // The one exception to the rule below — a [feedback]-prefixed
  // top-level comment is captured for the tuning loop (and still never
  // routed anywhere near the round).
  if (isFeedbackBody(comment.body))
    return {
      kind: "feedback_comment",
      pr,
      comment_id: comment.id,
      in_reply_to_id: null,
      author: comment.user?.login ?? "",
      body: comment.body ?? "",
      scope: "issue_comment",
    };

  // `@<bot> security`: a maintainer's request for a security review. Only
  // an owner, member or collaborator is heard; anyone else is ignored with
  // the reason logged and no reply — the command is never a conversation
  // reply either.
  const command = securityCommandDecision(comment, {
    botLogin: deps.botLogin,
    command: deps.securityCommand ?? false,
  });
  if (command !== null) {
    if (!command.ok) return { kind: "ignored", reason: command.reason, pr };
    if (!Number.isSafeInteger(comment.id) || comment.id <= 0)
      return { kind: "ignored", reason: "security command without a comment id", pr };
    // A bot-authored PR is never reviewed (the pull_request route drops it
    // too): refused here, before anything is recorded or acknowledged, since
    // a PR this daemon does not track would otherwise be promised a round
    // the reconcile pass then withdraws.
    if (isBotUser(issue.user, deps.botLogin))
      return { kind: "ignored", reason: "security request on a bot-authored PR", pr };
    return {
      kind: "security_requested",
      pr,
      by: comment.user?.login ?? "",
      source: "comment",
      comment_id: comment.id,
      ...(issue.state === "open" ? { open: true as const } : {}),
    };
  }

  // `@<bot> state-machines`: the same request for the state-machine family,
  // heard from the same people (src/staterequest.ts).
  const stateCommand = securityCommandDecision(
    comment,
    { botLogin: deps.botLogin, command: deps.stateCommand ?? false },
    STATE_REQUEST,
  );
  if (stateCommand !== null) {
    if (!stateCommand.ok) return { kind: "ignored", reason: stateCommand.reason, pr };
    if (!Number.isSafeInteger(comment.id) || comment.id <= 0)
      return { kind: "ignored", reason: "state-machines command without a comment id", pr };
    if (isBotUser(issue.user, deps.botLogin))
      return { kind: "ignored", reason: "state-machine request on a bot-authored PR", pr };
    return {
      kind: "security_requested",
      review: "state-machines",
      pr,
      by: comment.user?.login ?? "",
      source: "comment",
      comment_id: comment.id,
      ...(issue.state === "open" ? { open: true as const } : {}),
    };
  }

  const author = deps.blockedPrAuthor?.(pr);
  if (
    author &&
    comment.user?.login?.toLowerCase() === author.toLowerCase() &&
    typeof comment.body === "string" &&
    comment.body.trim() &&
    Number.isSafeInteger(comment.id) &&
    comment.id > 0
  )
    return {
      kind: "author_pr_comment",
      pr,
      comment_id: comment.id,
      body: comment.body,
      author,
      created_at: typeof comment.created_at === "string" ? comment.created_at : null,
    };

  // Ordinary chatter remains silent. A blocked author's PR-level response is
  // a separate conversation obligation, never an automatic review trigger.
  return { kind: "ignored", reason: "top-level PR comment is outside bot review threads", pr };
}

// ---- server --------------------------------------------------------------

export interface WebhookDeps {
  cfg: Config;
  store: StateStore;
  secret: string;
  /** Called after the 200 is sent. Must never throw into the socket. */
  onInterpretation: (
    i: Interpretation,
    ctx: { event: string; action: string | null; guid: string },
  ) => void | Promise<void>;
  log?: (msg: string, extra?: unknown) => void;
  path?: string;
  /** Process liveness stays HTTP-200; the body separately exposes a failed
   * review pipeline so orchestrators do not restart a live reconciler. */
  pipelineHealth?: () => StatusSnapshot["pipeline"];
  /** Clock for the rejection-row throttle; tests inject one. */
  now?: () => number;
  /** PR-scoped readback for an inline reply whose root registration lagged. */
  listReviewCommentsFull?: (pr: number) => Promise<ReadonlyArray<{ id: number; user: string }>>;
}

export interface WebhookHandleResult {
  status: number;
  reason: string;
  interpretation?: Interpretation;
  /** The delivery's `action`, as parsed — handed to `onInterpretation`. */
  action?: string | null;
}

const MAX_BODY = 10 * 1024 * 1024;

// Bad-signature rejections are logged before any dedupe on a public endpoint,
// so an unauthenticated sender controls their rate and (via the headers)
// their size. Each row's header values are capped, and at most
// REJECTION_ROWS_PER_WINDOW rows are written per window; the rest are counted
// and the next window's first row carries that count as `suppressed_before`,
// so the audit trail stays honest without growing with the flood.
const REJECTION_WINDOW_MS = 60_000;
const REJECTION_ROWS_PER_WINDOW = 10;
const REJECTION_HEADER_CAP = 128;
const rejectionThrottle = new WeakMap<
  StateStore,
  { windowStart: number; written: number; suppressed: number }
>();

function capHeader(v: string | undefined): string | null {
  if (v === undefined) return null;
  return v.length > REJECTION_HEADER_CAP ? `${v.slice(0, REJECTION_HEADER_CAP)}…` : v;
}

function logRejection(
  deps: WebhookDeps,
  log: (msg: string, extra?: unknown) => void,
  headers: { guid?: string; event?: string },
): void {
  const now = (deps.now ?? Date.now)();
  let t = rejectionThrottle.get(deps.store);
  if (!t) {
    t = { windowStart: now, written: 0, suppressed: 0 };
    rejectionThrottle.set(deps.store, t);
  }
  if (now - t.windowStart >= REJECTION_WINDOW_MS) {
    t.windowStart = now;
    t.written = 0;
  }
  if (t.written >= REJECTION_ROWS_PER_WINDOW) {
    t.suppressed++;
    return;
  }
  t.written++;
  const guid = capHeader(headers.guid);
  const event = capHeader(headers.event);
  const suppressed = t.suppressed;
  t.suppressed = 0;
  log("webhook: signature rejected", { guid, event, suppressed_before: suppressed });
  deps.store.logEvent("webhook_rejected", null, {
    guid,
    event,
    reason: "bad-signature",
    ...(suppressed > 0 ? { suppressed_before: suppressed } : {}),
  });
}

async function readBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = chunk as Buffer;
    size += buf.length;
    if (size > MAX_BODY) throw new Error("payload too large");
    chunks.push(buf);
  }
  return Buffer.concat(chunks);
}

/** Verify and durably accept before answering. Preparation may be retried from
 * the inbox; callbacks run through the recovery pump after the response. */
export function handleDelivery(
  deps: WebhookDeps,
  headers: { signature?: string; guid?: string; event?: string },
  raw: Buffer,
): WebhookHandleResult {
  const log = deps.log ?? (() => {});
  // The polling shape (and so `[github] auth = "user"`) takes no webhooks:
  // the daemon hands no secret, and every delivery is refused unread. The
  // reconcile poll is that install's only trigger.
  if (deps.secret === "") return { status: 404, reason: "webhooks-disabled" };
  if (!verifySignature(raw, headers.signature, deps.secret)) {
    logRejection(deps, log, headers);
    return { status: 403, reason: "bad-signature" };
  }
  const guid = headers.guid;
  const event = headers.event;
  if (!guid || !event) return { status: 400, reason: "missing-headers" };

  // Deploy-window drain: while draining, every authentic delivery is
  // answered 200 and dropped — not interpreted, not recorded. GitHub never
  // auto-retries either way, and the reconcile poll is the recovery path once
  // the drain lifts for what it re-derives: triggers, heads, closes and the
  // comment record. It does not answer: an inline reply in a bot thread that
  // arrived during the drain is captured but never routed to ping-pong — only
  // a redelivery from GitHub serves it. Counted so the lift log line can say
  // how many deliveries were dropped. GET /health is untouched (it never
  // reaches this function).
  //
  // The worker-failure breaker's drain (`WORKER_FAILURES_DRAIN_REASON`) is
  // not a deploy: the same process keeps running and lifts it itself, so
  // nothing argues for losing what arrives meanwhile. Its deliveries are
  // accepted into the durable inbox (below) and left unprepared;
  // `resumeWebhookDeliveries` does no work while any drain is on and
  // fulfils them once it lifts. A deploy drain keeps dropping: the process
  // that would fulfil them is about to be replaced.
  const drain = deps.store.drainState();
  const holdInInbox = drain.draining && drain.reason === WORKER_FAILURES_DRAIN_REASON;
  if (drain.draining && !holdInInbox) {
    const dropped = deps.store.countDrainedDelivery();
    log("webhook: draining — delivery dropped", { guid, event, dropped });
    return { status: 200, reason: "draining" };
  }

  let payload: any;
  try {
    payload = JSON.parse(raw.toString("utf8"));
  } catch {
    return { status: 400, reason: "bad-json" };
  }
  const action: string | null = typeof payload?.action === "string" ? payload.action : null;

  // Foreign repositories remain deduplicated, but never enter our work inbox.
  if (foreignRepository(deps, payload)) {
    if (!deps.store.recordDelivery(guid, event, action))
      return { status: 200, reason: "duplicate" };
    deps.store.logEvent("webhook_event", null, {
      guid,
      event,
      action,
      interpretation: "ignored",
      reason: "foreign-repository",
      repository: payload.repository.full_name,
    });
    return { status: 200, reason: "foreign-repository" };
  }
  if (!deps.store.acceptWebhookDelivery(guid, event, action, JSON.stringify(payload))) {
    log("webhook: duplicate delivery", { guid, event, action });
    return { status: 200, reason: "duplicate" };
  }
  if (holdInInbox) {
    log("webhook: breaker drain — delivery held in the inbox", { guid, event, action });
    return { status: 200, reason: "draining-held" };
  }
  const interpretation = prepareAcceptedWebhook(deps, guid);
  return { status: 200, reason: interpretation.kind, interpretation, action };
}

function foreignRepository(deps: WebhookDeps, payload: any): boolean {
  const repo: unknown = payload?.repository?.full_name;
  return typeof repo === "string" && repo.toLowerCase() !== deps.cfg.github.repo.toLowerCase();
}

/** What the interpreter reads off the daemon's config and store. */
function interpretDepsOf(deps: WebhookDeps): InterpretDeps {
  const security = deps.cfg.security ?? SECURITY_DEFAULTS;
  const stateMachines = deps.cfg.state_machines ?? STATE_MACHINES_DEFAULTS;
  return {
    botLogin: deps.cfg.github.bot_login,
    triggerLabel: deps.cfg.github.trigger_label,
    reviewTeam: deps.cfg.github.review_team,
    botCommentPr: (id) => deps.store.botCommentPr(id, "review_comment"),
    blockedPrAuthor: (pr) => blockedPrAuthor(deps.store, pr),
    securityLabel: security.label,
    securityCommand: security.command,
    stateLabel: stateMachines.label,
    stateCommand: stateMachines.command,
  };
}

/** Preparation is replayable from the already-durable accepted payload. */
function prepareAcceptedWebhook(deps: WebhookDeps, guid: string): Interpretation {
  return deps.store.db.transaction(() => {
    const row = deps.store.webhookInbox(guid);
    if (!row) throw new Error("accepted webhook payload unavailable");
    if (row.interpretation !== null) return JSON.parse(row.interpretation) as Interpretation;
    const payload = JSON.parse(row.payload);
    const interpretation: Interpretation = foreignRepository(deps, payload)
      ? { kind: "ignored", reason: "foreign-repository" }
      : interpretEvent(row.event, row.action, payload, interpretDepsOf(deps));
    // Capture is a side copy: its persistence must never divert routing.
    if (!foreignRepository(deps, payload)) {
      try {
        captureComment(deps, row.event, row.action, payload);
      } catch (error) {
        deps.log?.("webhook: comment capture failed", error);
        deps.store.logEvent("comment_capture_failed", null, {
          guid,
          event: row.event,
          error: String(error),
        });
      }
    }
    deps.store.logEvent("webhook_event", interpretationPr(interpretation), {
      guid,
      event: row.event,
      action: row.action,
      interpretation: interpretation.kind,
      ...(interpretation.kind === "ignored" ? { reason: interpretation.reason } : {}),
    });
    deps.store.prepareWebhookInbox(guid, JSON.stringify(interpretation));
    return interpretation;
  })();
}

const webhookPumps = new WeakMap<StateStore, Promise<void>>();

/** Failed fulfilment attempts of one accepted delivery that raise the one
 * `webhook_delivery_failing` anomaly. */
export const WEBHOOK_FAILING_AFTER = 5;

/** Fulfill accepted work independently of another delivery or process lifetime. */
export function resumeWebhookDeliveries(
  deps: WebhookDeps,
  stopping: () => boolean = () => false,
): Promise<void> {
  const active = webhookPumps.get(deps.store);
  if (active) return active;
  // Register before the first synchronous read, including a callback that re-enters.
  const work = Promise.resolve().then(async () => {
    if (stopping() || deps.store.drainState().draining) return;
    const clock = deps.now ?? Date.now;
    for (const row of deps.store.readyWebhookInbox(new Date(clock()).toISOString())) {
      if (stopping() || deps.store.drainState().draining) break;
      try {
        const payload = JSON.parse(row.payload);
        if (foreignRepository(deps, payload)) {
          deps.store.completeWebhookDelivery(row.guid);
          continue;
        }
        let interpretation = prepareAcceptedWebhook(deps, row.guid);
        if (
          interpretation.kind === "ignored" &&
          interpretation.reason === "not a reply in this PR's bot thread"
        ) {
          const root: unknown = payload?.comment?.in_reply_to_id;
          const pr = interpretation.pr;
          if (
            pr !== undefined &&
            typeof root === "number" &&
            Number.isSafeInteger(root) &&
            root > 0
          ) {
            const known = deps.store.botCommentPr(root, "review_comment");
            // A reply on a PR this store holds closed is ignored whoever wrote
            // the root (`author_reply`, below), so a root that is missing is
            // not worth another read: the delivery is done, not retried.
            if (known === undefined && deps.store.getPr(pr)?.state === "closed") {
              deps.store.logEvent("author_reply_ignored_closed", pr, {
                comment_id: payload?.comment?.id ?? null,
              });
              deps.store.completeWebhookDelivery(row.guid);
              continue;
            }
            if (known === undefined) {
              if (!deps.listReviewCommentsFull) throw new Error("inline root read unavailable");
              const comments = await deps.listReviewCommentsFull(pr);
              if (stopping() || deps.store.drainState().draining) return;
              const found = comments.find((comment) => comment.id === root);
              if (!found) throw new Error("inline root evidence missing");
              if (found.user.toLowerCase() !== deps.cfg.github.bot_login.toLowerCase()) {
                deps.store.completeWebhookDelivery(row.guid);
                continue;
              }
              deps.store.registerBotComment(root, pr, "review_comment");
            }
            interpretation = interpretEvent(row.event, row.action, payload, interpretDepsOf(deps));
            deps.store.prepareWebhookInbox(row.guid, JSON.stringify(interpretation));
          }
        }
        if (stopping() || deps.store.drainState().draining) break;
        await deps.onInterpretation(interpretation, {
          event: row.event,
          action: row.action,
          guid: row.guid,
        });
        if (stopping() || deps.store.drainState().draining) break;
        deps.store.completeWebhookDelivery(row.guid);
      } catch (error) {
        const attempts = deps.store.deferWebhookDelivery(row.guid, String(error), clock());
        deps.log?.("webhook: accepted work remains pending", {
          guid: row.guid,
          error: String(error),
          attempts,
        });
        // Retried forever on the capped backoff, and said once: a delivery
        // that keeps failing is owed work nobody would otherwise see.
        if (attempts === WEBHOOK_FAILING_AFTER)
          deps.store.logAnomaly(
            "webhook_delivery_failing",
            null,
            null,
            `accepted webhook ${row.guid} (${row.event}${row.action ? `.${row.action}` : ""}) failed ${attempts} times; it stays in the inbox and is retried on a backoff. Last error: ${String(error).slice(0, 300)}`,
          );
      }
    }
  });
  webhookPumps.set(deps.store, work);
  const clear = (): void => {
    if (webhookPumps.get(deps.store) === work) webhookPumps.delete(deps.store);
  };
  void work.then(clear, clear);
  return work;
}

/** Capture every human comment on a tracked PR. Returns nothing —
 * no caller may branch on it, which is the point: the record is a copy, not a
 * routing input. */
function captureComment(
  deps: WebhookDeps,
  event: string,
  action: string | null,
  payload: any,
): void {
  const outcome = captureFromEvent(event, action, payload, {
    botLogin: deps.cfg.github.bot_login,
    isTrackedPr: (pr) => deps.store.getPr(pr) !== undefined,
  });
  if (!("captured" in outcome)) return;
  recordCapturedComment(deps.store, outcome.captured, "webhook");
}

/** The PR an interpretation is about, when it is about one. */
function interpretationPr(i: Interpretation): number | null {
  if (i.kind === "base_advanced") return null;
  if (i.kind === "ignored") return i.pr ?? null;
  return i.pr;
}

/** Ledgered after a request's acknowledgement went out, keyed by delivery guid. */
const SECURITY_ACK_EVENT = "security_ack_posted";

/** The route the receiver listens on, and the one the webhook healer reads back, unless configured. */
export const DEFAULT_WEBHOOK_PATH = "/webhook";

export function createWebhookServer(deps: WebhookDeps): Server {
  const path = deps.path ?? DEFAULT_WEBHOOK_PATH;
  const log = deps.log ?? (() => {});
  let stopped = false;
  let timer: ReturnType<typeof setInterval> | undefined;
  const kick = (): void => {
    if (stopped) return;
    void resumeWebhookDeliveries(deps, () => stopped).catch((error) =>
      log("webhook: inbox unavailable", error),
    );
  };
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    void (async () => {
      if (req.method === "GET" && req.url === "/health") {
        const pipeline = deps.pipelineHealth?.();
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(pipeline ? { ok: true, process: "alive", pipeline } : { ok: true }));
        return;
      }
      if (req.method !== "POST" || (req.url ?? "").split("?")[0] !== path) {
        res.writeHead(404).end();
        return;
      }
      // The polling shape takes no webhooks: refuse before buffering a body
      // that handleDelivery would refuse unread.
      if (deps.secret === "") {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: false, reason: "webhooks-disabled" }));
        return;
      }
      let raw: Buffer;
      try {
        raw = await readBody(req);
      } catch (err) {
        res.writeHead(413).end();
        log("webhook: body read failed", err);
        return;
      }
      const headers = {
        signature: req.headers["x-hub-signature-256"] as string | undefined,
        guid: req.headers["x-github-delivery"] as string | undefined,
        event: req.headers["x-github-event"] as string | undefined,
      };
      let result: WebhookHandleResult;
      try {
        result = handleDelivery(deps, headers, raw);
      } catch (err) {
        log("webhook: handler failed", err);
        res.writeHead(500).end();
        return;
      }
      // 200 first, interpret after — GitHub fails the delivery past 10s.
      res.writeHead(result.status, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: result.status < 400, reason: result.reason }));
      setImmediate(kick);
    })();
  });
  server.once("listening", () => {
    kick();
    timer = setInterval(kick, 5000);
    timer.unref?.();
  });
  server.once("close", () => {
    stopped = true;
    if (timer !== undefined) clearInterval(timer);
  });
  return server;
}

/** Apply an interpretation to the store via the state machine. The daemon
 * wires this as `onInterpretation`; kept separate so it is testable. */
export async function applyInterpretation(
  deps: {
    cfg: Config;
    store: StateStore;
    deliveryGuid?: string;
    /** Whether a [feedback] signal ledgered here is owed a memory entry:
     * memory configured on, even in a boot that cannot open it (its rows wait
     * `pending` for a later clean boot). Default `cfg.openviking.enabled`. */
    feedbackMemoryOwed?: boolean;
    /** Why memory is off when it is not owed and not the operator's off (a
     * host with no Docker): a skipped row's note. */
    feedbackMemoryOffNote?: string;
    onPrTouched?: (pr: number) => void | Promise<void>;
    onAuthorReply?: (i: Extract<Interpretation, { kind: "author_reply" }>) => void | Promise<void>;
    onAuthorPrComment?: (
      i: Extract<Interpretation, { kind: "author_pr_comment" }>,
    ) => void | Promise<void>;
    onClosed?: (pr: number) => void | Promise<void>;
    /** Acknowledge a fresh `@<bot> security` request in the PR's
     * conversation — the daemon posts it through the gate
     * (`create_issue_comment`, suppressed in dry-run). Absent ⇒ no reply. */
    onSecurityAck?: (
      i: Extract<Interpretation, { kind: "security_requested" }>,
    ) => void | Promise<void>;
    /** Post-approval recheck triggers — none touches lifecycle. */
    onSynchronize?: (i: Extract<Interpretation, { kind: "synchronize" }>) => void | Promise<void>;
    onCiCompleted?: (i: Extract<Interpretation, { kind: "ci_completed" }>) => void | Promise<void>;
    onBaseAdvanced?: (
      i: Extract<Interpretation, { kind: "base_advanced" }>,
    ) => void | Promise<void>;
    /** The [feedback] tuning loop — explicit comments and behavioral
     * signals. Never touches lifecycle. The merged-over-block signal is not
     * among them: the `closed` case below ledgers it inside the close's own
     * transaction, the one record of it (see there). */
    onFeedbackSignal?: (
      e: Extract<
        Interpretation,
        {
          kind:
            "feedback_comment" | "review_set_aside" | "bot_comment_deleted" | "trigger_withdrawn";
        }
      >,
    ) => void | Promise<void>;
  },
  i: Interpretation,
): Promise<void> {
  const { store, cfg } = deps;
  // The bot ACCOUNT for PR authorship. Person mode has none; no webhook
  // arrives there, but the state machine reads one rule everywhere.
  const opts = { botLogin: botAccountLogin(cfg.github) };
  const local = <T>(run: () => T): T => store.webhookLocalOnce(deps.deliveryGuid, run);
  switch (i.kind) {
    case "trigger":
      local(() => {
        // A closed PR's row is the close's authoritative snapshot; a trigger
        // delayed past the close must not overwrite its head and title.
        if (store.getPr(i.pr)?.state === "closed") return;
        applyEventFor(
          store,
          i.pr,
          { type: "trigger", source: i.source === "label" ? "label" : "team_request" },
          i.meta,
          opts,
        );
      });
      await deps.onPrTouched?.(i.pr);
      return;
    case "synchronize":
      // A PR nobody triggered is not tracked: a push to it adopts nothing
      // (the reconcile poll's head refresh skips unknown PRs the same way).
      if (!store.getPr(i.pr)) return;
      // The refreshed head and its author-response fact commit together.
      local(() => {
        const before = store.getPr(i.pr);
        // A closed PR's row is the close's authoritative snapshot; a push that was
        // still in flight when it closed is history, not the head.
        if (before?.state === "closed") return;
        const result = applyEventFor(store, i.pr, { type: "synchronize" }, i.meta, opts);
        if (!result.skipped && before && i.meta.head_sha && before.head_sha !== i.meta.head_sha)
          store.logEvent("head_push", i.pr, { head_sha: i.meta.head_sha, source: "webhook" });
      });
      // Still not a review trigger. It is the post-approval delta recheck's
      // core trigger, which the daemon decides on separately.
      await deps.onSynchronize?.(i);
      return;
    case "closed": {
      // A close already observed by reconcile still owes idempotent cleanup,
      // but cannot publish another lifecycle fact or erase its prior evidence.
      if (!store.getPr(i.pr)) return;
      // A merge over the bot's standing REQUEST_CHANGES is ledgered here, in
      // the close's own transaction, under the day the close was applied —
      // its one record (the backfill pump writes its memory entry). Nothing
      // after the transaction ledgers it again: a retried delivery replays
      // this transaction's cached answer, possibly on a later ops day, and a
      // second ledger call then would key the same signal under that day.
      local(() => {
        const priorState = store.getPr(i.pr)?.state;
        if (priorState === "closed") {
          // Legacy interrupted closes can still owe local cleanup. Preserve
          // authoritative metadata while replaying that idempotent work.
          applyEventFor(store, i.pr, { type: "closed" }, {}, opts);
          return;
        }
        const result = applyEventFor(store, i.pr, { type: "closed" }, i.meta, opts);
        if (result.skipped) return;
        // A merge carries GitHub's own time: the learner's post-merge window
        // starts at the merge, not when the daemon observed the close.
        store.logEvent("pr_closed", i.pr, {
          merged: i.merged,
          ...(i.merged && i.merged_at ? { merged_at: i.merged_at } : {}),
          source: "webhook",
        });
        store.clearReviewRequests(i.pr, "pr-closed");
        if (mergedOverBlock(i.merged, priorState))
          ledgerFeedbackSignal(
            store,
            { kind: "merged_over_block", pr: i.pr },
            {
              timezone: cfg.ops.timezone,
              memoryEnabled: deps.feedbackMemoryOwed ?? cfg.openviking.enabled,
              ...(deps.feedbackMemoryOffNote !== undefined
                ? { memoryOffNote: deps.feedbackMemoryOffNote }
                : {}),
            },
          );
      });
      await deps.onClosed?.(i.pr);
      return;
    }
    case "author_pr_comment":
      await deps.onAuthorPrComment?.(i);
      return;
    case "author_reply": {
      const replyOwed = local(() => {
        if (store.getPr(i.pr)?.state === "closed") {
          store.logEvent("author_reply_ignored_closed", i.pr, { comment_id: i.comment_id });
          return false;
        }
        applyEventFor(store, i.pr, { type: "author_reply" }, {}, opts);
        store.noteAuthorReply(i.pr);
        return true;
      });
      if (!replyOwed) return;
      await deps.onAuthorReply?.(i);
      return;
    }
    case "bot_comment":
      local(() => store.registerBotComment(i.comment_id, i.pr, i.scope, null, i.in_reply_to));
      return;
    case "security_requested": {
      // An explicit maintainer request is new evidence: a PR reviewed at
      // its head is reviewed again, with the security family planned
      // (src/securityrequest.ts). A request that already stands changes
      // nothing and is not acknowledged twice — except a comment taking over
      // a label request, which now stands on its word and is acknowledged.
      const outcome = local(() => {
        // The delivery says the PR is open and the row says closed: the reopen
        // reached us through this request before the poll saw it. GitHub wins,
        // as the poll's own correction would; otherwise the request is dropped
        // as "closed" and its delivery completes with the command unheard.
        if (i.open && store.getPr(i.pr)?.state === "closed") {
          store.logEvent("pr_reopened_by_request", i.pr, { by: i.by, source: i.source });
          applyEventFor(store, i.pr, { type: "reopened" }, i.meta ?? {}, opts);
        }
        return applySecurityRequest(
          store,
          {
            pr: i.pr,
            source: i.source,
            by: i.by,
            ...(i.comment_id !== undefined ? { comment_id: i.comment_id } : {}),
          },
          { botLogin: opts.botLogin, ...(i.meta ? { meta: i.meta } : {}) },
          i.review === "state-machines" ? STATE_REQUEST_KIND : SECURITY_REQUEST_KIND,
        );
      });
      // A replayed delivery re-reads the cached outcome, so the acknowledgement
      // is keyed by the delivery: one that already went out is not posted again.
      const ackOnce = async (): Promise<void> => {
        if (!deps.onSecurityAck) return;
        const guid = deps.deliveryGuid;
        if (guid && store.prEvents(i.pr, [SECURITY_ACK_EVENT]).some((e) => e.payload.guid === guid))
          return;
        await deps.onSecurityAck(i);
        if (guid) store.logEvent(SECURITY_ACK_EVENT, i.pr, { guid });
      };
      if (!outcome.fresh) {
        if (outcome.reason === "upgraded" && i.source === "comment") await ackOnce();
        return;
      }
      if (i.source === "comment") await ackOnce();
      if (outcome.served) await deps.onPrTouched?.(i.pr);
      return;
    }
    case "security_withdrawn":
      // The label's own request goes; a comment's or the operator's stays.
      // Withdrawn here, not only on the next reconcile pass: the label put
      // back before that pass would find the old row standing and ask for
      // nothing.
      local(() =>
        withdrawLabelSecurityRequest(
          store,
          i.pr,
          i.review === "state-machines" ? STATE_REQUEST_KIND : SECURITY_REQUEST_KIND,
        ),
      );
      return;
    // Pure tuning-loop signals — no state-machine event, no session
    // wake, no reviewed_heads mark. The engine (wired by the daemon) owns
    // dedupe, the memory entry, and the same-day addendum rebuild.
    case "feedback_comment":
    case "review_set_aside":
    case "bot_comment_deleted":
      await deps.onFeedbackSignal?.(i);
      return;
    case "trigger_withdrawn": {
      // Only a withdrawal with a review actually pending is "someone took
      // the bot off the PR" — a human tidying a stale label after the review
      // completed (e.g. a dry-run trigger the gate never really consumed) is
      // not a negative signal.
      const withdrawn = local(() => {
        const state = store.getPr(i.pr)?.state;
        if (state === "queued" || state === "reviewing") return true;
        store.logEvent("trigger_withdrawn_ignored", i.pr, { state: state ?? null, by: i.by });
        return false;
      });
      if (withdrawn) await deps.onFeedbackSignal?.(i);
      return;
    }
    case "ci_completed":
      // Recorded, never a transition here. CI is evidence for the recheck,
      // and the withheld-approval retry behind `onCiCompleted` may re-queue a
      // PR whose approval red CI held back (`cigate.ts`).
      local(() => {
        for (const pr of i.prs)
          store.logEvent("ci_completed", pr, { head_sha: i.head_sha, conclusion: i.conclusion });
      });
      await deps.onCiCompleted?.(i);
      return;
    case "base_advanced":
      local(() =>
        store.logEvent("base_advanced", null, {
          branch: i.branch,
          before: i.before,
          after: i.after,
        }),
      );
      await deps.onBaseAdvanced?.(i);
      return;
    case "ignored":
      return;
  }
}
