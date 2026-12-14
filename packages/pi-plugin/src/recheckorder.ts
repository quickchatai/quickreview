// The post-approval recheck's order: what woke it, the delta's file
// classes and the one question handed to the session. The core renders it
// (packages/pi-plugin/src/templates.ts); src/recheck.ts builds it and re-exports these.

/** What woke the recheck. `author_reply` is listed because it is a decided
 * trigger — its handling is "hand it to ping-pong and do nothing else". */
export type RecheckTrigger = "push" | "ci" | "base_advance" | "author_reply";

/** Why a file was judged not worth re-reviewing. */
export type TrivialReason =
  | "base-merge"
  | "migration-renumber"
  | "pure-rename"
  | "version-bump"
  | "formatting"
  | "no-content-change";

export interface FileClass {
  filename: string;
  class: "trivial" | "significant";
  /** The trivial rule that fired, or "content" for a real change. */
  reason: TrivialReason | "content";
}

/** Why a delta's file list is not the whole delta, and the range it was read
 * over: GitHub's file cap cut it (`truncated`), the range is not linear so
 * the list is its merge-base diff (`diverged`), or it could not be read at
 * all (`unread`). The session lists the range itself in the worktree. */
export interface DeltaGap {
  why: "truncated" | "diverged" | "unread";
  from: string;
  to: string;
}

/** The recheck's own order kind — deliberately NOT a RoundOrder: no round is
 * started, no pass plan exists, and the session is asked one question. */
export interface RecheckOrder {
  pr: number;
  title: string;
  trigger: RecheckTrigger;
  /** Always APPROVE — the only standing verdict this path can act on. */
  standing_verdict: "APPROVE";
  last_reviewed_sha: string;
  head_sha: string;
  worktree: string;
  evidence: string;
  files: FileClass[];
  /** Set when `files` is not the whole delta: what it does not show is the
   * session's to review, never ruled out by its absence. */
  delta_gap?: DeltaGap;
  /** Files hand-resolved inside merge commits of this delta — the session
   * must audit each against BOTH merge parents. */
  resolved_files: string[];
  /** Relative name of the decision file the session must write. */
  decision_file: string;
  issued_at: string;
}
