// The Slack message templates. The wording is fixed, not model-written.
//
// Pure functions, zero I/O: every announcement the daemon can make is rendered
// here from data the daemon already has, so the wording is testable byte for
// byte and can never drift into a model's hands. House style, non-negotiable:
// one line of status, one short paragraph at most, one link. Plain mrkdwn in
// `text` — NO Block Kit anywhere.
//
// Two invariants live in this file:
//   * every interpolated user-derived string (titles, summaries, reasons,
//     author replies) goes through `escapeMrkdwn` — Slack's `&`/`<`/`>` are the
//     only three characters that can turn text into markup;
//   * `{author_ref}` is a real `<@U…>` mention ONLY when [slack.users] maps the
//     GitHub login. Otherwise it is the bare login as PLAIN TEXT — a fabricated
//     mention pings a stranger, so it is never constructed.
//
// AGENTS.md invariant 2 shows up here as a WORDING rule: nothing the daemon
// says may claim a review was dismissed. Superseding is "read the newest one".
import type { Config } from "../config.js";
import type { RoundType, Verdict } from "@quickchatai/pi-quickreview/src/types.js";

/** Slack mrkdwn escaping — `&` first, or the other two double-escape. */
export function escapeMrkdwn(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/** Hard character budget, with an ellipsis when it bites. */
export function truncate(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, Math.max(0, max - 1))}…`;
}

/** The 7-char sha every GitHub UI shows. */
export function shortSha(sha: string): string {
  return (sha ?? "").slice(0, 7);
}

/** `<@U…>` for a known Slack id. Never call this with an unmapped login. */
export function mention(slackUserId: string): string {
  return `<@${slackUserId}>`;
}

/**
 * A GitHub login rendered for Slack: a mention when [slack.users] maps it,
 * otherwise the escaped bare login. NEVER a guessed id.
 */
export function userRef(cfg: Config, githubLogin: string): string {
  const login = (githubLogin ?? "").trim();
  if (!login) return "the author";
  for (const [slackId, gh] of Object.entries(cfg.slack.users)) {
    if (gh.toLowerCase() === login.toLowerCase()) return mention(slackId);
  }
  return escapeMrkdwn(login);
}

/** The owner — by mention when their Slack id is configured, by configured
 * name otherwise, and by the neutral role when neither is set. */
export function ownerRef(cfg: Config): string {
  const id = cfg.owner.slack_id.trim();
  if (id) return mention(id);
  const name = cfg.owner.name.trim();
  return name ? escapeMrkdwn(name) : "the owner";
}

export function prUrl(cfg: Config, pr: number): string {
  return `https://github.com/${cfg.github.repo}/pull/${pr}`;
}

/** Round type as a human says it. */
export const ROUND_TYPE_LABEL: Record<RoundType, string> = {
  first: "first review",
  "re-review": "re-review",
  staleness: "staleness recheck",
};

/** A downtime gap, honestly: minutes under an hour, `h`+`min` above it. */
export function formatGap(ms: number): string {
  const totalMin = Math.max(0, Math.round(ms / 60_000));
  if (totalMin < 60) return `${totalMin} min`;
  const h = Math.floor(totalMin / 60);
  const m = totalMin % 60;
  return m === 0 ? `${h} h` : `${h} h ${m} min`;
}

/** ISO instant trimmed to seconds — timestamps we quote, not decorate. */
export function isoSeconds(iso: string): string {
  return iso.replace(/\.\d{3}(Z|[+-]\d\d:\d\d)$/, "$1");
}

// ---- thread lifecycle -----------------------------------------------------

export interface PickupMessageInput {
  pr: number;
  title: string;
  author: string;
  round_no: number;
  round_type: RoundType;
  /** The PR's size; null when unknown (GitHub cut the file list short). */
  changed_files: number | null;
  additions: number | null;
  deletions: number | null;
  lenses: string[];
}

/** The thread ROOT: one line of status, one italic line of facts. A size
 * that is unknown says so, never a partial count. */
export function pickupMessage(cfg: Config, m: PickupMessageInput): string {
  const size =
    m.changed_files === null || m.additions === null || m.deletions === null
      ? "size unknown"
      : `${m.changed_files} files, +${m.additions}/−${m.deletions}`;
  return (
    `👀 *<${prUrl(cfg, m.pr)}|#${m.pr} ${escapeMrkdwn(m.title)}>* — review started for ${userRef(cfg, m.author)}\n` +
    `_round ${m.round_no} · ${ROUND_TYPE_LABEL[m.round_type]} · ${size} · lenses: ${m.lenses.join(", ")}_`
  );
}

export type VerdictName = Verdict;

const VERDICT_RENDER: Record<VerdictName, { glyph: string; label: string }> = {
  APPROVE: { glyph: "✅", label: "APPROVED" },
  REQUEST_CHANGES: { glyph: "🔧", label: "CHANGES REQUESTED" },
  // Legacy verdict: older prompts still emit it; the daemon lands it
  // as `tracked` — review posted, no approval, the AI keeps driving. The label
  // must not claim a person is needed, because nothing waits on one.
  NEEDS_HUMAN: { glyph: "🚨", label: "UNDECIDED (legacy verdict)" },
};

/** An APPROVE whose approval CI withheld: the review posted as a COMMENT,
 * and the approval follows only once CI is green at the head. */
const APPROVAL_WITHHELD_RENDER = { glyph: "⏳", label: "APPROVAL WITHHELD (CI not green)" };

/** A decided verdict GitHub holds only as a COMMENT review (person mode, a
 * softened change request): neither an approval nor a change request exists. */
const COMMENT_ONLY_RENDER: Partial<Record<VerdictName, { glyph: string; label: string }>> = {
  APPROVE: { glyph: "💬", label: "NO BLOCKERS (posted as a comment, not an approval)" },
  REQUEST_CHANGES: {
    glyph: "💬",
    label: "CHANGES NEEDED (posted as a comment, not a change request)",
  },
};

export interface VerdictMessageInput {
  pr: number;
  author: string;
  round_no: number;
  verdict: VerdictName;
  /** The verdict was APPROVE, but CI was not green at the head, so the review
   * posted as a COMMENT and no approval exists yet. */
  approval_withheld?: boolean;
  /** `rounds.summary`, VERBATIM. Null ⇒ the line is dropped, never filled in. */
  summary: string | null;
  duration_min: number;
  /** Link target; the daemon has no per-review URL, so this is the PR. */
  review_url?: string;
  /** The event GitHub holds for the round's review (`rounds.posted_event`),
   * when the posting was confirmed; absent or null when unknown. */
  posted_event?: string | null;
}

export function verdictMessage(cfg: Config, m: VerdictMessageInput): string {
  const commentOnly =
    (m.posted_event ?? "").toUpperCase() === "COMMENT" ? COMMENT_ONLY_RENDER[m.verdict] : undefined;
  const { glyph, label } =
    m.verdict === "APPROVE" && m.approval_withheld
      ? APPROVAL_WITHHELD_RENDER
      : (commentOnly ?? VERDICT_RENDER[m.verdict]);
  const lines = [
    `${userRef(cfg, m.author)} ${glyph} *${label}* — round ${m.round_no}, ${m.duration_min} min`,
  ];
  // A missing summary drops the line entirely: filler ("no summary provided")
  // is noise, and an invented one would be a lie about what the round found.
  if (m.summary !== null && m.summary.trim() !== "") lines.push(escapeMrkdwn(m.summary));
  lines.push(`<${m.review_url ?? prUrl(cfg, m.pr)}|review on GitHub>`);
  if (m.verdict === "NEEDS_HUMAN") {
    // No owner ping: there is no park and no decision waiting on a person.
    lines.push(
      "legacy undecided verdict — landed as tracked: review posted, no approval, the automated review continues",
    );
  }
  return lines.join("\n");
}

/** Why a later round started. The `re-run by` variant carries the operator.
 * `same_head`: the head the previous round reviewed (a CI-green retry of a
 * withheld approval, a reply, a recovery) — never a push. */
export type ReRoundReason =
  | { kind: "pushed" }
  | { kind: "base_moved" }
  | { kind: "same_head" }
  | { kind: "re_requested" }
  | { kind: "rerun"; requested_by: string };

export function reRoundReasonText(reason: ReRoundReason): string {
  switch (reason.kind) {
    case "pushed":
      return "you pushed new commits";
    case "base_moved":
      return "base moved, rechecking";
    case "same_head":
      return "same commit, rechecking";
    case "re_requested":
      return "re-requested review";
    case "rerun":
      return `re-run by ${escapeMrkdwn(reason.requested_by)}`;
  }
}

/** A later round, in-thread. No lens/diffstat line — the root carries those. */
export function reRoundMessage(m: {
  round_no: number;
  reason: ReRoundReason;
  head_sha: string;
}): string {
  return `🔄 round ${m.round_no} started — ${reRoundReasonText(m.reason)} (\`${shortSha(m.head_sha)}\`)`;
}

/**
 * A newer round replaced an older one. WORDING IS LOAD-BEARING: no approval and
 * no other identity's review is ever dismissed (AGENTS.md invariant 2) — the
 * older review stays exactly where it is, this line only points at the newest.
 */
export function supersededMessage(m: {
  old_round_no: number;
  new_round_no: number;
  head_sha: string;
}): string {
  return (
    `♻️ the round-${m.old_round_no} review is superseded by round ${m.new_round_no} ` +
    `(\`${shortSha(m.head_sha)}\`) — read the newest one`
  );
}

// ---- unprompted causes ----------------------------------------------------

/** Every cause the announcer has a message for. The first six ship ON; the
 * rest are config-disabled and templated only — nothing in the daemon raises
 * them yet, so turning their flag on announces nothing until a producer
 * calls the announcer for them. */
export type CauseMessageInput =
  | { cause: "round.overdue"; pr: number; round_no: number; deadline_min: number }
  | {
      cause: "round.malformed_verdict";
      pr: number;
      round_no: number;
      /** The round's review GitHub confirmed (`rounds.gh_review_id`), if any. */
      gh_review_id?: number | null;
    }
  | {
      cause: "pr.not_picked_up";
      pr: number;
      age_min: number;
      queue_depth: number;
      running: number;
      max_concurrent: number;
    }
  | { cause: "daemon.up"; version: string; gap: string; last_heartbeat: string }
  | { cause: "daemon.stopping"; reason: string }
  | { cause: "slack.cap_reached"; cap: number }
  | { cause: "reconcile.storm"; corrections: number; window_min: number }
  | { cause: "digest.eod"; headline: string; url?: string }
  | { cause: "pr.awaiting_author_stale"; pr: number; hours: number };

export type Cause = CauseMessageInput["cause"];

export function causeMessage(cfg: Config, m: CauseMessageInput): string {
  switch (m.cause) {
    case "round.overdue":
      return (
        `⏱ #${m.pr} round ${m.round_no} blew its ${m.deadline_min}-min deadline — ` +
        `no verdict was posted, and no approval was implied. ${ownerRef(cfg)}`
      );
    case "round.malformed_verdict":
      return m.gh_review_id !== undefined && m.gh_review_id !== null
        ? `⚠️ #${m.pr} round ${m.round_no} ended without a usable verdict — its review was posted (GitHub review ${m.gh_review_id}), but what it decided is unknown.`
        : `⚠️ #${m.pr} round ${m.round_no} ended without a usable verdict — nothing was posted and no approval was implied.`;
    case "pr.not_picked_up":
      return (
        `🐢 #${m.pr} has been waiting ${m.age_min} min for a review slot ` +
        `(${m.queue_depth} queued, ${m.running}/${m.max_concurrent} running).`
      );
    case "daemon.up":
      return (
        `🟢 review daemon up (${escapeMrkdwn(m.version)}) — was down ${m.gap} (since ${m.last_heartbeat}); ` +
        `events in that window may have been missed, reconcile is catching up.`
      );
    case "daemon.stopping":
      return `🟡 review daemon stopping (${escapeMrkdwn(m.reason)}) — back shortly.`;
    case "slack.cap_reached":
      return (
        `🔇 I've hit today's answer budget (${m.cap} turns). Verdicts and alerts keep posting; ` +
        `questions resume at midnight (or ask ${ownerRef(cfg)}).`
      );
    // ---- OFF in v1 (config-disabled), templated only; a producer must also raise them --
    case "reconcile.storm":
      return `🌀 reconcile corrected ${m.corrections} PRs in the last ${m.window_min} min — something upstream is flapping, I'm re-deriving from GitHub.`;
    case "digest.eod":
      return m.url
        ? `📋 end of day — ${escapeMrkdwn(m.headline)}\n<${m.url}|the full digest>`
        : `📋 end of day — ${escapeMrkdwn(m.headline)}`;
    case "pr.awaiting_author_stale":
      return `😴 #${m.pr} has been waiting on its author for ${m.hours} h — no action from me until a new push lands.`;
  }
}

/** The pinned liveness message. Its staleness IS the signal, so it carries the
 * instant it was last refreshed. Open FAILED_LOUD incidents are counted in two
 * parts: `failed_loud` waits for the operator's u, `retrying` waits on its
 * scheduled automatic retry. */
export function heartbeatMessage(m: {
  refreshed_at: string;
  running: number;
  max_concurrent: number;
  queued: number;
  dry_run: boolean;
  failed_loud?: number;
  retrying?: number;
  recovered_incident?: string;
}): string {
  const reviews = (n: number) => `${n} review${n === 1 ? "" : "s"}`;
  const failed = [
    ...(m.failed_loud ? [`${reviews(m.failed_loud)} needs u`] : []),
    ...(m.retrying ? [`${reviews(m.retrying)} retrying automatically`] : []),
  ];
  return (
    `💓 review daemon alive — ${isoSeconds(m.refreshed_at)} · ${m.running}/${m.max_concurrent} rounds running · ` +
    `${m.queued} queued${failed.length > 0 ? ` · ⛔ PIPELINE FAILED · ${failed.join(" · ")}` : ""}` +
    `${m.recovered_incident ? ` · ✓ recovered ${m.recovered_incident}` : ""}${m.dry_run ? " · DRY-RUN" : ""}`
  );
}
