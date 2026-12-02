// The daemon's post ops on the worker socket: `post.review`,
// `post.approval` and `post.reply`.
//
// A host (a round worker, an answer worker, a debug pi) and the post shims it
// runs hold no GitHub credential. A shim sends the daemon the PATH of the
// result file the host wrote inside the PR's own directory; the daemon
// validates the path, reads the file and assembles the review ITSELF. It then
// posts through the one `MutationGate` with the App minter (the adapter), under
// the round's receipt and outbox job (`PostingJournal`), exactly as the shell
// route does for a session. A host can only point at a file: it cannot hand the
// daemon a payload, so there is nothing for the daemon to detect as "not
// assembled by the shim".
//
// The checks the socket server already made (live capability, active command,
// current generation, the PR it names) are not repeated here. What this adds:
//   - a PR under a TAKEOVER lease can post nothing;
//   - an ANSWER worker posts only when the operator's message carried `may_post`
//    ; a debug-round lease may post;
//   - the body names the command's own PR (`requirePr`) and, for a keyed round,
//     the command's own round and head;
//   - a result file must be a plain file inside one of that PR's directories.
//
// The posting guards (merged/closed, head drift, no new evidence, the human
// approval downgrade) are installed on the gate and bind here as on any route.
// Two are enforced BEFORE the gate: a required pass that failed and never
// completed, and an APPROVE over red CI, which this route REFUSES where the
// gate would soften it (the session then posts its COMMENT itself).
//
// A GitHub read this route depends on can fail. Its cause is classified once
// (`classifyGitHubFailure`) and the answer follows from it: a transient or
// rate-limited read on a keyed round hands the queued post to the daemon's
// deferred retry (`deferUnattempted`, nothing sent, nothing that may have
// landed), a permanent refusal blocks with a next step. A wait GitHub asked
// for, with a failed read or a failed POST, goes with the handoff, and
// nothing more is read from GitHub during it. Every read here has
// its own deadline (`POSTING_READ_DEADLINE_MS`), so a post op cannot sit on
// one read for the adapter's whole retry budget.
import { createHash } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  readSync,
  realpathSync,
} from "node:fs";
import { isAbsolute, join, sep } from "node:path";
import { ciBlocksApproval, classifyCi } from "@quickchatai/pi-quickreview/src/cigate.js";
import {
  classifyGitHubFailure,
  type GitHubFailure,
} from "@quickchatai/pi-quickreview/src/githubcore.js";
import type { Config, GuardsConfig } from "./config.js";
import type { GateResult } from "@quickchatai/pi-quickreview/src/gate.js";
import { isPersonMode, OWN_POST_MARKER } from "@quickchatai/pi-quickreview/src/identity.js";
import {
  NOT_ON_DIFF_NOTE,
  anchorRejectionOf,
  bodyOnlyPayload,
  foldPayload,
  splitByDiff,
  validationText,
} from "./diffplacement.js";
import { GitHubRequestError, type GitHubAdapter } from "./github.js";
import { IpcError } from "./ipc/protocol.js";
import type { OpHandler, RequestContext } from "./ipc/server.js";
import type { IpcServer } from "./ipc/server.js";
import {
  JournalError,
  type JobPayload,
  type PostingJournal,
  type ReviewEvent,
} from "./posting-journal.js";
import { postedEventOf, postingMarker, roundPostingKey } from "./posting-receipt.js";
import {
  approvalActions,
  submitReview,
  type AssembledReview,
  inlineCommentFault,
  type InlineComment,
  type ReviewPayload,
} from "./posting.js";
import { markedReviewsOf, uncertainPostStep } from "./posting-outbox.js";
import {
  describeGap,
  failedSecurityRows,
  parsePlan,
  readRoundProgress,
  requiredPassGap,
} from "./requiredpasses.js";
import {
  SECURITY_PASSES_UNKNOWN_LINE,
  withSecurityIncompleteLines,
} from "@quickchatai/pi-quickreview/src/templates.js";
import { snapshotMark } from "@quickchatai/pi-quickreview/src/standing-review.js";
import type { StateStore } from "./state.js";

/** The most a result file may hold. A review body is far below this. */
export const MAX_RESULT_FILE_BYTES = 1024 * 1024;

/** The slice of the daemon's adapter the ops use. `gate` is the one gate the
 * adapter posts through; its dry-run state decides the receipt's mode. */
export type PostAdapter = Pick<
  GitHubAdapter,
  | "getPr"
  | "listChecks"
  | "listReviewsFull"
  | "createReview"
  | "removeLabel"
  | "deleteTeamReviewRequest"
  | "createReviewCommentReply"
  | "listRecentReviewComments"
  | "listPrFiles"
> & { readonly gate: Pick<GitHubAdapter["gate"], "isDryRun"> };

/** The longest a post op waits on one GitHub read of its own (the PR's
 * head, the approval's CI, a marker read). Past it the read counts as
 * transient: a keyed post is deferred to the daemon, never left hanging. */
export const POSTING_READ_DEADLINE_MS = 20_000;

export type PostStore = Pick<
  StateStore,
  "registerGatedBotComment" | "logEvent" | "reviewedHead" | "roundsFor"
>;

/** A directory a PR's result files may live in. With `prefix`, only files whose
 * name starts with it (`pr-<n>-`): a shared dir holds every PR's files. */
export interface ResultDir {
  dir: string;
  prefix?: string;
}

/** The round a command is posting for, when it has one. */
export interface PostRound {
  round_no: number;
  /** The head the round reviewed: what its posting key names. */
  head_sha: string;
}

export interface PostOpsDeps {
  /** The sandbox root: `state/`, `verdict/` and the round-progress dir live under it. */
  root: string;
  adapter: PostAdapter;
  store: PostStore;
  journal: PostingJournal;
  cfg: {
    github: Pick<Config["github"], "repo" | "trigger_label" | "auth">;
    guards: GuardsConfig;
  };
  /** The bot's review identities, to find a review by its marker. */
  botLogins: readonly string[];
  /** The round this command posts for, or null for a command with no round (an
   * answer worker). A null round posts without a receipt, as an unkeyed shell
   * round does. */
  roundOf(commandId: string, pr: number): PostRound | null;
  /** Where this PR's result files may live. Default: `<root>/state` and
   * `<root>/verdict` (only `pr-<n>-*` files) and the command's own dir
   * `<root>/state/commands/<command id>/` (the worker's). */
  resultDirs?(pr: number, commandId: string): ResultDir[];
  log?: (msg: string, extra?: unknown) => void;
  /** Override POSTING_READ_DEADLINE_MS (tests). */
  readDeadlineMs?: number;
  /** The clock a reply's reconciliation windows run on (tests). */
  now?: () => Date;
}

/** What a post op answers with. The shim prints `lines` and exits 0. */
export interface PostOutcome {
  /** `in_flight`: another attempt for this round (the daemon's own) holds
   * the round's posting now; it records the outcome. */
  status: "posted" | "dryrun" | "deferred" | "already_confirmed" | "in_flight";
  lines: string[];
  review_url?: string;
  review_id?: number;
  dryrun_file?: string;
}

/** The `roundOf` of a daemon that hosts workers: the round a command
 * posts for is its own session_commands row's. Only a `round` command has one;
 * an answer worker, a takeover or a debug command posts unkeyed. `headOf` is the
 * head the round reviewed (the order's `head_sha`, which its posting key names).
 * A round whose head is unknown is refused, never posted unkeyed: a keyed round
 * that lost its receipt would post twice. */
export function commandRoundOf(
  store: Pick<StateStore, "getSessionCommand">,
  headOf: (pr: number, roundNo: number) => string | undefined,
): PostOpsDeps["roundOf"] {
  return (commandId, pr) => {
    const row = store.getSessionCommand(commandId);
    if (!row || row.pr !== pr || row.kind !== "round" || row.round_no === null) return null;
    const head = headOf(pr, row.round_no);
    if (!head)
      throw new IpcError(
        "blocked",
        `the head round ${row.round_no} reviewed is unknown: nothing was posted`,
      );
    return { round_no: row.round_no, head_sha: head };
  };
}

export function defaultResultDirs(root: string, pr: number, commandId: string): ResultDir[] {
  const prefix = `pr-${pr}-`;
  const dirs: ResultDir[] = [
    { dir: join(root, "state"), prefix },
    { dir: join(root, "verdict"), prefix },
  ];
  // Command ids allow dots; a dot-only id would name `..`.
  if (!/^\.+$/.test(commandId)) dirs.push({ dir: join(root, "state", "commands", commandId) });
  return dirs;
}

/** A review body as post-review.sh reads it: Python text mode turns CRLF and a lone CR into LF. */
export const reviewBodyText = (text: string): string => text.replace(/\r\n?/g, "\n");

/** An approval body as approve-pr.sh reads it: `$(cat file)` strips every trailing newline. */
export const approvalBodyText = (text: string): string => text.replace(/\n+$/, "");

const isRecord = (x: unknown): x is Record<string, unknown> =>
  typeof x === "object" && x !== null && !Array.isArray(x);

function bodyOf(body: unknown): Record<string, unknown> {
  if (!isRecord(body)) throw new IpcError("bad_request", "the request body must be an object");
  return body;
}

/** The checks every post op runs first, in this order. */
function authorize(ctx: RequestContext, body: unknown): Record<string, unknown> {
  const b = bodyOf(body);
  ctx.requirePr(b.pr);
  if (ctx.lease === "takeover")
    throw new IpcError("lease_takeover", "the PR is under a takeover lease: nothing may be posted");
  if (ctx.answer && !ctx.mayPost)
    throw new IpcError(
      "may_post_required",
      "this answer worker's message did not carry may_post: nothing may be posted",
    );
  return b;
}

/** Read a result file the host named. It must be a plain (not symlinked) file,
 * inside one of the PR's directories, and small. */
export function readResultFile(deps: PostOpsDeps, ctx: RequestContext, raw: unknown): string {
  if (typeof raw !== "string" || raw === "" || raw.length > 4096 || raw.includes("\0"))
    throw new IpcError("bad_request", "a result file path must be a non-empty string");
  if (!isAbsolute(raw)) throw new IpcError("bad_path", "a result file path must be absolute");
  const dirs = (deps.resultDirs ?? ((pr, id) => defaultResultDirs(deps.root, pr, id)))(
    ctx.pr,
    ctx.commandId,
  );
  let real: string;
  try {
    if (lstatSync(raw).isSymbolicLink())
      throw new IpcError("bad_path", "a result file may not be a symbolic link");
    real = realpathSync(raw);
  } catch (e) {
    if (e instanceof IpcError) throw e;
    throw new IpcError("bad_path", "the result file cannot be read");
  }
  const base = real.slice(real.lastIndexOf(sep) + 1);
  const inside = dirs.some((d) => {
    let dir: string;
    try {
      dir = realpathSync(d.dir);
    } catch {
      return false; // that dir does not exist here
    }
    return real.startsWith(dir + sep) && (d.prefix === undefined || base.startsWith(d.prefix));
  });
  if (!inside)
    throw new IpcError("bad_path", "the result file is outside this PR's own directories");
  let fd = -1;
  try {
    fd = openSync(real, constants.O_RDONLY | constants.O_NOFOLLOW);
    const st = fstatSync(fd);
    if (!st.isFile()) throw new IpcError("bad_path", "the result file is not a plain file");
    if (st.size > MAX_RESULT_FILE_BYTES)
      throw new IpcError("bad_path", `the result file is over ${MAX_RESULT_FILE_BYTES} bytes`);
    const buf = Buffer.alloc(st.size);
    let off = 0;
    while (off < buf.length) {
      const n = readSync(fd, buf, off, buf.length - off, off);
      if (n === 0) break;
      off += n;
    }
    return buf.subarray(0, off).toString("utf8");
  } catch (e) {
    if (e instanceof IpcError) throw e;
    throw new IpcError("bad_path", "the result file cannot be read");
  } finally {
    if (fd >= 0) closeSync(fd);
  }
}

/** The inline comments file, validated as the shell route's payload builder does. */
export function parseComments(text: string): InlineComment[] {
  let list: unknown;
  try {
    list = JSON.parse(text);
  } catch {
    throw new IpcError("bad_request", "comments file must be a JSON array");
  }
  if (!Array.isArray(list)) throw new IpcError("bad_request", "comments file must be a JSON array");
  const sides = ["RIGHT", "LEFT"];
  return list.map((c: unknown, i): InlineComment => {
    const x = c as Record<string, unknown> | null;
    const fault = inlineCommentFault(x);
    if (!isRecord(x) || fault === "fields")
      throw new IpcError("bad_request", `comment ${i}: need path(str), line(int>0), body(str)`);
    if (fault === "side")
      throw new IpcError("bad_request", `comment ${i}: side must be RIGHT or LEFT`);
    if (
      "start_line" in x &&
      (!Number.isInteger(x.start_line) ||
        (x.start_line as number) < 1 ||
        (x.start_line as number) > (x.line as number))
    )
      throw new IpcError("bad_request", "invalid multiline anchor");
    if ("start_side" in x && (!("start_line" in x) || !sides.includes(x.start_side as string)))
      throw new IpcError("bad_request", "invalid multiline side");
    // An absent side stays absent (GitHub reads it as RIGHT), so the payload
    // is byte-identical to the retired shell route's (post-payload-parity).
    const keep: Record<string, unknown> = {};
    for (const k of ["path", "line", "side", "start_line", "start_side", "body"])
      if (k in x) keep[k] = x[k];
    return keep as unknown as InlineComment;
  });
}

interface Keyed {
  round: number;
  head: string;
  key: string;
}

/** One review post as the session asked for it. */
interface ReviewPost {
  keyed: Keyed | null;
  head: string;
  event: ReviewEvent;
  text: string;
  comments: InlineComment[] | undefined;
}

/** The round's posting identity, or null for a command with no round. A request
 * may restate the round, head and key (the shim passes its env); each must be
 * the command's own. A command with no round keys nothing, so it may claim no
 * round and no key — but it may pin the head it examined (`pinnedHead`). */
function keyedRound(
  deps: PostOpsDeps,
  ctx: RequestContext,
  b: Record<string, unknown>,
): Keyed | null {
  const rd = deps.roundOf(ctx.commandId, ctx.pr);
  if (rd === null) {
    if (b.round_no !== undefined || b.posting_key !== undefined)
      throw new IpcError("bad_request", "this command has no posting round to key a post by");
    return null;
  }
  const head = rd.head_sha.toLowerCase();
  const key = roundPostingKey(ctx.pr, rd.round_no, head);
  if (b.round_no !== undefined && b.round_no !== rd.round_no)
    throw new IpcError("bad_request", "round_no is not this command's round");
  if (
    b.expected_head !== undefined &&
    (typeof b.expected_head !== "string" || b.expected_head.toLowerCase() !== head)
  )
    throw new IpcError("bad_request", "expected_head is not the head this round reviewed");
  if (b.posting_key !== undefined && b.posting_key !== key)
    throw new IpcError("bad_request", `posting_key mismatch (expected ${key})`);
  return { round: rd.round_no, head, key };
}

/**
 * The head a command with no round pinned for its post (`QCR_EXPECTED_HEAD`,
 * which a recheck's prompt sets to the head it examined): the review's commit,
 * so guard 5 refuses it when the PR has moved on, instead of the post landing
 * on a head nobody examined. A full sha only: a prefix is not a commit GitHub
 * posts at. Undefined when none was given.
 */
function pinnedHead(b: Record<string, unknown>): string | undefined {
  if (b.expected_head === undefined) return undefined;
  if (typeof b.expected_head !== "string" || !/^[0-9a-f]{40}$/i.test(b.expected_head))
    throw new IpcError("bad_request", "expected_head must be the full sha of the head examined");
  return b.expected_head.toLowerCase();
}

const gateRefusal = (err: unknown): boolean =>
  err instanceof Error && err.message.startsWith("gate:");

/** Whether `err` says GitHub never answered, answered 5xx, or rate-limited
 * the post: the post may or may not have landed (a rate limit says it did
 * not, and a marker read confirms it), and the daemon's deferred retry owns
 * it from here. A 4xx refusal, or the gate's own refusal, is not. */
function unanswered(err: unknown): boolean {
  if (gateRefusal(err)) return false;
  const kind = classifyGitHubFailure(err).kind;
  return kind === "transient" || kind === "rate_limited";
}

/** What a session is told about a failed read: the status GitHub answered,
 * or the kind of failure. Never the cause itself, which may name a local file
 * (an unreadable credential, say); that stays in the daemon's log. */
function clientCause(f: GitHubFailure): string {
  if (f.status !== undefined) return `GitHub answered ${f.status}`;
  if (f.kind === "transient") return "GitHub did not answer";
  if (f.kind === "rate_limited") return "GitHub rate-limited the read";
  return "the read failed before GitHub answered; the daemon's log has the cause";
}

/** A failure the daemon may retry by itself later. */
const retryable = (f: GitHubFailure): boolean =>
  f.kind === "transient" || f.kind === "rate_limited";

/** The reply's hidden identity: which PR, which comment it answers, and a
 * short hash of what it says. A reply carrying it is this reply. */
export function replyPostMarker(pr: number, inReplyTo: number, text: string): string {
  const sha8 = createHash("sha256").update(text).digest("hex").slice(0, 8);
  return `<!-- qcr:reply=${pr}:${inReplyTo}:${sha8} -->`;
}

/** What the session is told when a round's posting is already owned by an
 * attempt in the daemon (the lock is held, or the shim stopped waiting). */
export const IN_FLIGHT_LINE =
  "a posting for this round is in flight in the daemon; do NOT post again — finish the round normally (verdict file as decided)";

/** Never let a refusal reach the wire with a path or a token in it. */
function describeFailure(err: unknown): string {
  if (err instanceof GitHubRequestError)
    return `GitHub answered ${err.status} (${err.method} ${err.path})`;
  return err instanceof Error ? err.message.slice(0, 200) : String(err).slice(0, 200);
}

class PostOps {
  /** The reply requests running now, by the reply's identity (its marker):
   * a second request for the same reply joins the first and gets its answer,
   * so the marker read and the POST are one owner's, never two. */
  private readonly replies = new Map<string, Promise<PostOutcome>>();
  constructor(private readonly d: PostOpsDeps) {}

  private now(): Date {
    return this.d.now?.() ?? new Date();
  }

  private log(msg: string, extra?: unknown): void {
    this.d.log?.(msg, extra);
  }

  /** The wire text of a failure; GitHub's own answer stays in the daemon's log. */
  private describe(err: unknown): string {
    if (err instanceof GitHubRequestError)
      this.log(`post: GitHub refused: ${err.message.slice(0, 500)}`);
    return describeFailure(err);
  }

  /** The daemon's record of every post op. Its `posted` and `posted-from-marker`
   * outcomes are what a lost worker's posts are counted by
   * (StateStore.commandPostsLanded). A review that went out (or, in dry-run,
   * was recorded) also names the event the session asked for and the head it
   * landed at: the recheck watcher's proof that a change request reached
   * GitHub (StateStore.reviewPostLanded). */
  private audit(
    ctx: RequestContext,
    op: string,
    outcome: string,
    review?: { event: ReviewEvent; head_sha: string },
  ): void {
    this.d.store.logEvent("ipc_post", ctx.pr, {
      op,
      command_id: ctx.commandId,
      lease: ctx.lease,
      outcome,
      ...(review ? { event: review.event, head_sha: review.head_sha.toLowerCase() } : {}),
    });
  }

  /** A required pass that failed and never completed: post NOTHING (the same
   * rule scripts/required-passes.py enforces on the shell route). */
  private requireWholeRound(pr: number, round: number): void {
    const row = this.d.store.roundsFor(pr).find((r) => r.round_no === round);
    if (!row) return;
    const gap = requiredPassGap(
      parsePlan(row.pass_plan),
      readRoundProgress(this.d.root, pr),
      round,
      parsePlan(row.sweep_plan),
    );
    if (gap.state === "missing")
      throw new IpcError(
        "blocked",
        `required pass missing for #${pr} round ${round} — ${describeGap(gap.missing)}. Nothing was posted and nothing may be: do not retry or post another way; commit your verdict file as decided and stop — the daemon requeues the round.`,
      );
  }

  /**
   * The body with the fail-closed security lines (`withSecurityIncompleteLines`)
   * over the round's recorded plan and its live snapshot: one per family row
   * that did not complete. Unknown evidence — no snapshot, another round's —
   * adds the one line saying so (`SECURITY_PASSES_UNKNOWN_LINE`), never
   * silence, which a reader takes for "every security pass completed".
   * Neither ever holds the post back.
   */
  private withSecurityGaps(pr: number, round: number, text: string, event: ReviewEvent): string {
    const row = this.d.store.roundsFor(pr).find((r) => r.round_no === round);
    if (!row) return text;
    // A follow-up's family rows can sit in its owed whole-PR sweep alone:
    // they count too, every one on an approval, which rests on the sweep.
    const gaps = failedSecurityRows(
      parsePlan(row.pass_plan),
      readRoundProgress(this.d.root, pr),
      round,
      parsePlan(row.post_plan),
      { plan: parsePlan(row.sweep_plan), approval: event === "APPROVE" },
    );
    if (gaps.state === "unknown") {
      this.d.store.logEvent("security_pass_unknown", pr, { round_no: round, reason: gaps.reason });
      return text.includes(SECURITY_PASSES_UNKNOWN_LINE)
        ? text
        : `${text.trimEnd()}\n\n${SECURITY_PASSES_UNKNOWN_LINE}`;
    }
    if (gaps.failed.length === 0) return text;
    this.d.store.logEvent("security_pass_incomplete", pr, {
      round_no: round,
      failed: gaps.failed.map((f) => ({
        row: f.strategy ? `${f.lens}:${f.strategy}` : f.lens,
        why: f.why,
        ...(f.phase ? { phase: f.phase } : {}),
      })),
    });
    return withSecurityIncompleteLines(text, gaps.failed);
  }

  /** One read of this op's own, bounded by the read deadline. Past it the
   * read is abandoned as a `TimeoutError` (transient); the adapter's own
   * request timeout still ends the request itself. */
  private within<T>(read: Promise<T>, what: string): Promise<T> {
    const ms = this.d.readDeadlineMs ?? POSTING_READ_DEADLINE_MS;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        const e = new Error(`${what} did not answer within ${Math.round(ms / 1000)} s`);
        e.name = "TimeoutError";
        reject(e);
      }, ms);
      timer.unref?.();
    });
    return Promise.race([read, deadline]).finally(() => clearTimeout(timer));
  }

  /** Classify a failed read and log its real cause. */
  private readFailure(pr: number, what: string, err: unknown): GitHubFailure {
    const f = classifyGitHubFailure(err);
    this.log(
      `post: #${pr} ${what} failed (${f.kind}${f.status ? ` ${f.status}` : ""}): ${f.detail}`,
    );
    return f;
  }

  /** The head the review is about: the round's, else the head a command with
   * no round pinned, else the PR's live head. */
  private async commitHead(
    pr: number,
    keyed: Keyed | null,
    b: Record<string, unknown>,
  ): Promise<string> {
    if (keyed) return keyed.head;
    const pinned = pinnedHead(b);
    if (pinned) return pinned;
    try {
      return (await this.within(this.d.adapter.getPr(pr), "the PR read")).head_sha.toLowerCase();
    } catch (err) {
      const f = this.readFailure(pr, "head read", err);
      throw new IpcError(
        "blocked",
        retryable(f)
          ? `pr-unreadable: the PR's head could not be read (${clientCause(f)}). Nothing was posted: run the same script again in a few minutes.`
          : `pr-unreadable: the PR's head could not be read (${clientCause(f)}). Nothing was posted, and running it again will be refused the same way.`,
      );
    }
  }

  /**
   * The approval's CI pre-check: the checks at `head`, read before anything
   * is sent. `skip` when there is nothing to check (not an APPROVE, or the
   * install does not block approvals on red CI).
   */
  private async ciPrecheck(
    pr: number,
    head: string,
    event: ReviewEvent,
  ): Promise<
    { state: "skip" | "green" | "red" } | { state: "unreadable"; failure: GitHubFailure }
  > {
    if (event !== "APPROVE" || !this.d.cfg.guards.block_approve_on_red_ci) return { state: "skip" };
    let checks: Awaited<ReturnType<PostAdapter["listChecks"]>>;
    try {
      checks = await this.within(this.d.adapter.listChecks(head), "the checks read");
    } catch (err) {
      return {
        state: "unreadable",
        failure: this.readFailure(pr, `checks read at ${head.slice(0, 7)}`, err),
      };
    }
    return ciBlocksApproval(classifyCi(checks), {
      noChecksIsRed: this.d.cfg.guards.no_checks_is_red,
    })
      ? { state: "red" }
      : { state: "green" };
  }

  // ---- post.review ----------------------------------------------------------

  async review(ctx: RequestContext, body: unknown): Promise<PostOutcome> {
    const b = authorize(ctx, body);
    const event = b.event;
    if (event === "APPROVE")
      throw new IpcError("bad_request", "APPROVE is not allowed here — use post.approval");
    if (event !== "REQUEST_CHANGES" && event !== "COMMENT")
      throw new IpcError("bad_request", "event must be REQUEST_CHANGES or COMMENT");
    const text = reviewBodyText(readResultFile(this.d, ctx, b.body_file));
    const comments =
      b.comments_file === undefined
        ? undefined
        : parseComments(readResultFile(this.d, ctx, b.comments_file));
    const keyed = keyedRound(this.d, ctx, b);
    const head = await this.commitHead(ctx.pr, keyed, b);
    const out = await this.postReview(ctx, "post.review", { keyed, head, event, text, comments });
    return out;
  }

  // ---- post.approval --------------------------------------------------------

  async approval(ctx: RequestContext, body: unknown): Promise<PostOutcome> {
    const b = authorize(ctx, body);
    const text =
      b.body_file === undefined
        ? "Automated review: approved."
        : approvalBodyText(readResultFile(this.d, ctx, b.body_file));
    const comments =
      b.comments_file === undefined
        ? undefined
        : parseComments(readResultFile(this.d, ctx, b.comments_file));
    const keyed = keyedRound(this.d, ctx, b);
    const head = await this.commitHead(ctx.pr, keyed, b);
    const out = await this.postReview(ctx, "post.approval", {
      keyed,
      head,
      event: "APPROVE",
      text,
      comments,
    });
    // Posted, recorded, or already confirmed: now consume BOTH wake triggers, in
    // approve-pr.sh's order. A deferred approval stops here: dispatch already
    // consumed them, and the daemon delivers the approval itself.
    if (out.status === "deferred") return out;
    const steps = approvalActions({
      pr: ctx.pr,
      payload: { commit_id: head, event: "APPROVE", body: text, comments: comments ?? [] },
      trigger_label: this.d.cfg.github.trigger_label,
    }).slice(1);
    // The approval stands whatever these steps do: a step that fails is a
    // line of the answer, never a refusal (dispatch already consumed both
    // triggers when it started the round, so nothing is left re-armed).
    for (const step of steps) {
      let res: GateResult;
      try {
        res = await step.run(this.d.adapter);
      } catch (e) {
        out.lines.push(
          `the approval is posted, but "${step.describe}" failed (${this.describe(e)}) — nothing to do; do NOT post again`,
        );
        continue;
      }
      if (res.blocked) {
        out.lines.push(
          `the approval is posted, but "${step.describe}" was refused (${res.blocked}) — nothing to do; do NOT post again`,
        );
        continue;
      }
      out.lines.push(
        res.dryRunFile
          ? `dry-run: ${step.describe} -> ${res.dryRunFile} — nothing was sent`
          : `${step.describe}: done`,
      );
    }
    return out;
  }

  // ---- the shared review post ----------------------------------------------

  private async postReview(
    ctx: RequestContext,
    op: "post.review" | "post.approval",
    r: ReviewPost,
  ): Promise<PostOutcome> {
    const { keyed, head, event } = r;
    // A security pass that did not complete is named in the body, never
    // silent (fail-closed); a round with no family row is untouched.
    const text = keyed ? this.withSecurityGaps(ctx.pr, keyed.round, r.text, event) : r.text;
    const marker = this.bodyMarker(keyed);
    const jobPayload: JobPayload = {
      commit_id: head,
      event,
      body: marker !== undefined ? `${text}\n\n${marker}` : text,
      ...(r.comments ? { comments: r.comments } : {}),
    };
    const submit = (): Promise<PostOutcome> => this.submit(ctx, op, r, jobPayload);
    const ciNotGreen = (): IpcError =>
      new IpcError(
        "blocked",
        "ci-not-green: no green CI at this head, so no approval — post the COMMENT through post.review instead",
      );

    if (keyed === null) {
      // No round, no outbox: an unreadable CI blocks, with the next step.
      const ci = await this.ciPrecheck(ctx.pr, head, event);
      if (ci.state === "unreadable") throw ciUnreadable(ci.failure, head, false);
      if (ci.state === "red") throw ciNotGreen();
      return submit();
    }
    const j = this.d.journal;
    const dry = this.d.adapter.gate.isDryRun;
    return j.locked(ctx.pr, keyed.round, keyed.key, async () => {
      const slot = j.check(ctx.pr, keyed.round, keyed.key);
      // A receipt answers only a request for the review it was made for. A
      // recheck held behind the round is delivered on the round's own worker
      // after its turns and posts under the round's key; its change request is
      // a different review, which one round's key cannot carry. Refused, and
      // never answered "already confirmed" by the round's approval with
      // nothing sent.
      const owner =
        slot === "confirmed" || slot === "deferred" || (slot === "dryrun" && dry)
          ? j.intendedEvent(ctx.pr, keyed.round, keyed.key)
          : undefined;
      if (owner !== undefined && owner !== event) {
        this.audit(ctx, op, "blocked:other-review");
        throw new IpcError(
          "blocked",
          `posting for ${keyed.key} already holds this round's ${owner} review at ${head.slice(0, 7)}, and one round posts one review: this ${event} is a different one. Nothing was posted — do not report it as posted.`,
        );
      }
      switch (slot) {
        case "confirmed":
          return alreadyConfirmed(keyed.key);
        case "dryrun":
          if (dry) return alreadyConfirmed(keyed.key);
          j.archiveDryrun(ctx.pr, keyed.round);
          break;
        case "prepared":
          throw new IpcError(
            "blocked",
            `posting outcome is still unknown for ${keyed.key} — refusing a duplicate POST; let the daemon reconcile the marker`,
          );
        case "deferred":
          return {
            status: "deferred",
            lines: [
              `posting for ${keyed.key} is deferred to the daemon (an earlier attempt could not complete: GitHub did not answer it, or a read it depends on failed); it delivers this ${event === "APPROVE" ? "approval" : "review"} itself — do NOT post again, finish the round normally`,
            ],
          };
        case "skipped":
          throw new IpcError(
            "blocked",
            `posting for ${keyed.key} was already refused: #${ctx.pr} head ${head.slice(0, 7)} was already reviewed with no author reply since (guard 2). Nothing was posted for this round and nothing will be — record that in the verdict and stop.`,
          );
        case "none":
          break;
        default:
          throw new IpcError("blocked", `invalid or mismatched posting receipt for ${keyed.key}`);
      }
      this.requireWholeRound(ctx.pr, keyed.round);
      j.enqueue({
        key: keyed.key,
        pr: ctx.pr,
        round: keyed.round,
        head,
        event,
        mode: dry ? "dryrun" : "live",
        payload: jobPayload,
      });
      const ident = { key: keyed.key, pr: ctx.pr, round: keyed.round, head };
      // The approval's CI pre-check, before anything is sent.
      const ci = await this.ciPrecheck(ctx.pr, head, event);
      if (ci.state === "unreadable" && retryable(ci.failure) && !dry) {
        // A read that failed and may succeed later: nothing was sent, so the
        // queued approval stays queued and the daemon's deferred retry owns
        // it. That retry re-reads CI before every attempt.
        const reason = `ci-unreadable: ${ci.failure.detail}`;
        const handed = this.tryJournal("defer the approval", () => {
          j.deferUnattempted({
            ...ident,
            intended: event,
            payload: jobPayload,
            reason,
            // GitHub's own wait, kept for the retry's first attempt
            ...(ci.failure.retryAfterMs !== undefined
              ? { retryAfterMs: ci.failure.retryAfterMs }
              : {}),
          });
          return true;
        });
        if (handed) {
          this.d.store.logEvent("posting_deferred_unattempted", ctx.pr, {
            round_no: keyed.round,
            posting_key: keyed.key,
            reason,
          });
          this.audit(ctx, op, "deferred:ci-unreadable");
          return {
            status: "deferred",
            lines: [
              `approval deferred: the CI checks at ${head.slice(0, 7)} could not be read (${clientCause(ci.failure)}).`,
              "The daemon now owns its delivery and re-reads CI before every attempt: it posts the approval when CI is green, or a COMMENT with the approval withheld when CI is red.",
              "Do NOT post again for this round — finish the round normally (verdict file as decided).",
            ],
          };
        }
      }
      // A refusal that will not pass by itself: the queued approval must not
      // stay queued. The session answers with a COMMENT under the same key,
      // and the outbox must never deliver this.
      const withdrawApproval = (): void => {
        this.tryJournal("withdraw the queued approval", () =>
          j.withdraw(ctx.pr, keyed.round, keyed.key),
        );
      };
      if (ci.state === "red") {
        withdrawApproval();
        throw ciNotGreen();
      }
      if (ci.state === "unreadable") {
        withdrawApproval();
        throw ciUnreadable(ci.failure, head, true);
      }
      j.prepare({ ...ident, intended: event, payload: jobPayload });
      return submit();
    });
  }

  /** The snapshot with the inline comments GitHub shows no diff for moved
   * into its body, read from the PR's files as GitHub serves them. A list
   * that cannot be read leaves every comment inline: GitHub's own answer to
   * the POST then decides. */
  private async placeOnDiff(
    pr: number,
    payload: JobPayload,
    marker: string | undefined,
  ): Promise<{ payload: JobPayload; note?: string }> {
    const comments = (payload.comments ?? []) as InlineComment[];
    if (comments.length === 0) return { payload };
    let split;
    try {
      const files = await this.within(this.d.adapter.listPrFiles(pr), "the PR files read");
      split = splitByDiff(comments, files);
    } catch (e) {
      this.log(
        `post: #${pr} the PR files could not be read (${this.describe(e)}); comments posted as given`,
      );
      return { payload };
    }
    if (split.folded.length === 0) return { payload };
    const names = split.folded.map((c) => `${c.path}:${c.line}`).join(", ");
    this.log(
      `post: #${pr} ${split.folded.length} comment(s) not on GitHub's diff, moved into the body: ${names}`,
    );
    return {
      payload: foldPayload(payload, split.folded, split.placed, NOT_ON_DIFF_NOTE, marker),
      note: `${split.folded.length} inline comment(s) are on lines GitHub shows no diff for (${names}); they were posted in the review body instead`,
    };
  }

  /** The marker a review body ends with: a round's posting marker; with no
   * round, in person mode, the reviewer's own (`OWN_POST_MARKER`) — there the
   * login is the person's, and an unmarked body reads as their words
   * (identity.ts). None otherwise: in app mode the login is the identity. */
  private bodyMarker(keyed: Keyed | null): string | undefined {
    if (keyed) return postingMarker(keyed.key);
    return isPersonMode(this.d.cfg.github) ? OWN_POST_MARKER : undefined;
  }

  /** The gated POST and what follows it. Runs under the round's lock when keyed. */
  private async submit(
    ctx: RequestContext,
    op: string,
    r: ReviewPost,
    jobPayload: JobPayload,
  ): Promise<PostOutcome> {
    const { keyed, event } = r;
    const j = this.d.journal;
    const marker = this.bodyMarker(keyed);
    const reviewOf = (payload: JobPayload): AssembledReview => ({
      pr: ctx.pr,
      payload: payload as unknown as ReviewPayload,
      overflow: [],
      tags: new Map(),
      ungrammatical: [],
      withheld: [],
    });
    const post = (payload: JobPayload) =>
      submitReview(
        { adapter: this.d.adapter, store: this.d.store },
        reviewOf(payload),
        keyed?.round ?? null,
      );
    const ident = keyed ? { key: keyed.key, pr: ctx.pr, round: keyed.round, head: r.head } : null;
    // What is POSTed is worked out here from the snapshot, which stays the
    // session's exact input (src/diffplacement.ts): comments GitHub shows no
    // diff for go into the body first, and a 422 about a comment's line is
    // answered by one more POST with every comment in the body. A 422 landed
    // nothing, so the second POST cannot duplicate a review.
    const notes: string[] = [];
    const placed = await this.placeOnDiff(ctx.pr, jobPayload, marker);
    if (placed.note) notes.push(placed.note);
    let sub;
    try {
      try {
        sub = await post(placed.payload);
      } catch (err) {
        const anchor = anchorRejectionOf(err, placed.payload.comments?.length ?? 0);
        if (anchor === undefined) throw err;
        const count = jobPayload.comments?.length ?? 0;
        this.log(
          `post: #${ctx.pr} GitHub could not place the inline comments (${anchor}); posting again with all ${count} in the body`,
        );
        sub = await post(bodyOnlyPayload(jobPayload, marker));
        notes.splice(
          0,
          notes.length,
          `GitHub could not place the inline comments on its diff (${anchor}); the review was posted again with all ${count} of them in the body`,
        );
      }
    } catch (err) {
      if (ident && unanswered(err)) return this.handoff(ctx, ident, event, jobPayload, err);
      const why = this.describe(err); // logs GitHub's own answer daemon-side
      const f = classifyGitHubFailure(err);
      if (!gateRefusal(err) && f.kind === "rejected") {
        // GitHub answered with a 4xx: the review was refused, nothing landed.
        // The receipt and the queued job are taken back, so the corrected
        // review posts under the same key.
        if (ident) {
          this.tryJournal("clear the prepared receipt", () =>
            j.clearPrepared(ident.pr, ident.round, ident.key),
          );
          this.tryJournal("withdraw the rejected review", () =>
            j.withdraw(ident.pr, ident.round, ident.key),
          );
        }
        this.audit(ctx, op, `rejected:${f.status ?? "4xx"}`);
        throw new IpcError(
          "post_rejected",
          f.status === 422
            ? `GitHub rejected the review (422): ${validationText(err)}. Nothing was posted; fix the named comment (or move it into the body) and run the same script again.`
            : `GitHub refused the review (${f.status ?? "4xx"}): ${validationText(err)}. Nothing was posted, and running it again will be refused the same way: record that in the verdict and finish the round.`,
        );
      }
      this.audit(ctx, op, "failed");
      throw new IpcError("post_failed", why);
    }
    const res = sub.result;
    if (res.blocked) {
      if (ident) {
        // The gate proved nothing executed: the round may post again.
        this.tryJournal("clear the prepared receipt", () =>
          j.clearPrepared(ident.pr, ident.round, ident.key),
        );
        // The gate could not read the PR: nothing was sent, and the queued
        // job is handed to the daemon's deferred retry, which reads again —
        // not before the wait GitHub asked for with the failed read
        // (`blockedBy`).
        if (res.blocked === "pr-unreadable" && !this.d.adapter.gate.isDryRun) {
          const reason = "pr-unreadable: the posting guard could not read the PR";
          const retryAfterMs = res.blockedBy?.retryAfterMs;
          const handed = this.tryJournal("defer the post", () => {
            j.deferUnattempted({
              ...ident,
              intended: event,
              payload: jobPayload,
              reason,
              ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
            });
            return true;
          });
          if (handed) {
            this.d.store.logEvent("posting_deferred_unattempted", ctx.pr, {
              round_no: ident.round,
              posting_key: ident.key,
              reason,
            });
            this.audit(ctx, op, "deferred:pr-unreadable");
            return {
              status: "deferred",
              lines: [
                `posting deferred: the posting guard could not read #${ctx.pr} from GitHub, so nothing was sent.`,
                "The daemon now owns its delivery: it retries this exact review through the gate on its schedule and confirms it from GitHub before every attempt.",
                "Do NOT post again for this round — finish the round normally (verdict file as decided).",
              ],
            };
          }
        }
        // A refusal that ends this round's posting: no orphaned queued job
        // may keep the round's posting proof waiting.
        if (TERMINAL_REFUSALS.has(res.blocked))
          this.tryJournal("withdraw the refused post", () =>
            j.withdraw(ident.pr, ident.round, ident.key),
          );
        if (res.blocked === "no-new-evidence" && event !== "APPROVE") {
          const mark = this.d.store.reviewedHead(ctx.pr);
          const wrote =
            mark !== undefined &&
            this.tryJournal("record the guarded no-op", () =>
              j.skip({
                ...ident,
                intended: event,
                mode: this.d.adapter.gate.isDryRun ? "dryrun" : "live",
                mark: snapshotMark(mark),
              }),
            );
          if (wrote) this.log(`post: recorded guarded no-op (no-new-evidence) for ${ident.key}`);
        }
      }
      this.audit(ctx, op, `blocked:${res.blocked}`);
      throw new IpcError("blocked", `${res.blocked}: nothing was posted`);
    }
    if (res.dryRunFile !== undefined) {
      // The gate's record holds what would have been sent: guards 1 and 4
      // may have softened the event asked for.
      const recorded = actualEventOf(res.dryRunFile);
      if (ident) {
        const actual = recorded ?? event;
        j.dryrun({ ...ident, intended: event, actual, payload: jobPayload });
      }
      this.audit(ctx, op, "dryrun", { event, head_sha: r.head });
      const would = heldReview(event, recorded, "the dry-run record");
      return {
        status: "dryrun",
        dryrun_file: res.dryRunFile,
        lines: [
          `dry-run: post ${would.what} on #${ctx.pr} -> ${res.dryRunFile} — nothing was sent${would.note}`,
        ],
      };
    }
    const response = res.response as
      { id?: number; html_url?: string; state?: unknown } | undefined;
    // What GitHub holds, from its answer: a guard may have softened the
    // review on the gate. The receipt's confirmation reads the same answer.
    let held = postedEventOf(response?.state);
    if (ident) {
      try {
        held = j.confirm({ ...ident, intended: event, payload: jobPayload, response });
      } catch (e) {
        // The review IS on GitHub. Leave the receipt `prepared`: the verdict
        // watcher and the outbox reconcile it from the marker.
        this.audit(ctx, op, "posted-unconfirmed", { event, head_sha: r.head });
        throw new IpcError(
          "post_failed",
          `the review was posted but its receipt could not be confirmed (${this.describe(e)}); the daemon reconciles it`,
        );
      }
    }
    this.audit(ctx, op, "posted", { event, head_sha: r.head });
    const h = heldReview(event, held, "GitHub's answer");
    return {
      status: "posted",
      ...(response?.html_url ? { review_url: response.html_url } : {}),
      ...(typeof response?.id === "number" ? { review_id: response.id } : {}),
      lines: [`POST /pulls/${ctx.pr}/reviews -> ${h.what} posted on #${ctx.pr}${h.note}`, ...notes],
    };
  }

  /** GitHub answered 5xx, rate-limited the POST, or did not answer. Ask it
   * whether the review landed; if so confirm from it, otherwise hand the
   * exact payload to the outbox. When GitHub asked for a wait with the
   * failure, nothing is read during it: the payload goes to the outbox
   * unread, and the deferred retry reads the marker first once the wait is
   * over (the verdict watcher's own marker read still finds a review that
   * landed). */
  private async handoff(
    ctx: RequestContext,
    ident: { key: string; pr: number; round: number; head: string },
    event: ReviewEvent,
    jobPayload: JobPayload,
    cause: unknown,
  ): Promise<PostOutcome> {
    const j = this.d.journal;
    const why = this.describe(cause);
    // The longest wait GitHub asked for, the POST's or the marker read's:
    // the deferred retry's first attempt keeps it.
    let retryAfterMs = classifyGitHubFailure(cause).retryAfterMs;
    const waiting = retryAfterMs !== undefined && retryAfterMs > 0;
    let marker:
      | "none"
      | "unreadable"
      | "multiple"
      | "waiting"
      | { id: number; commit_id: string; state: string };
    if (waiting) marker = "waiting";
    else
      try {
        const found = markedReviewsOf(
          await this.within(this.d.adapter.listReviewsFull(ctx.pr), "the marker read"),
          this.d.botLogins,
          ident.head,
          ident.key,
        );
        marker = found.length > 1 ? "multiple" : (found[0] ?? "none");
      } catch (err) {
        const f = this.readFailure(ctx.pr, `marker read for ${ident.key}`, err);
        if (f.retryAfterMs !== undefined)
          retryAfterMs = Math.max(retryAfterMs ?? 0, f.retryAfterMs);
        marker = "unreadable";
      }
    if (marker === "multiple")
      throw new IpcError(
        "post_failed",
        `${why} and more than one bot review carries ${ident.key} — refusing to guess; the daemon reconciles this loud`,
      );
    if (marker === "none" || marker === "unreadable" || marker === "waiting") {
      const wait = `${Math.ceil((retryAfterMs ?? 0) / 1000)} s`;
      j.defer({
        ...ident,
        intended: event,
        payload: jobPayload,
        reason:
          marker === "waiting"
            ? `${why}; marker read: not before GitHub's requested wait ends (${wait})`
            : `${why}; marker read: ${marker}`,
        ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
      });
      this.audit(ctx, "post", "deferred");
      return {
        status: "deferred",
        lines: [
          marker === "waiting"
            ? `posting deferred: ${why}, and GitHub asked for a wait of ${wait} before anything more is sent or read; whether the review landed is read after that wait.`
            : marker === "unreadable"
              ? // A read that failed proves nothing: the POST may have landed.
                `posting deferred: ${why}, and whether the review landed is unknown: the read for its marker failed. The daemon reads for it again before any retry, so it is never posted twice.`
              : `posting deferred: ${why} and the review is not on GitHub (marker read: ${marker}).`,
          "The daemon now owns its delivery: it retries this exact review through the gate on its schedule and confirms it from GitHub before every attempt.",
          "Do NOT post again for this round — finish the round normally (verdict file, ledger).",
        ],
      };
    }
    const h = heldReview(
      event,
      j.confirm({ ...ident, intended: event, payload: jobPayload, response: marker }),
      "GitHub's answer",
    );
    this.audit(ctx, "post", "posted-from-marker", { event, head_sha: ident.head });
    return {
      status: "posted",
      review_id: marker.id,
      lines: [
        `${why}, but the review landed (marker found) — receipt confirmed from GitHub: GitHub holds a ${h.what}${h.note}`,
      ],
    };
  }

  /** The bot's reply carrying `marker` among the PR's review comments newer
   * than the one it answers; null when there is none, `unreadable` when the
   * read failed. */
  private async findReply(
    ctx: RequestContext,
    commentId: number,
    marker: string,
  ): Promise<{ id: number } | null | "unreadable"> {
    let comments: Awaited<ReturnType<PostAdapter["listRecentReviewComments"]>>;
    try {
      comments = await this.within(
        this.d.adapter.listRecentReviewComments(ctx.pr, commentId),
        "the reply check",
      );
    } catch (err) {
      this.readFailure(ctx.pr, `reply check for comment ${commentId}`, err);
      return "unreadable";
    }
    const found = comments.find(
      (c) => this.d.botLogins.includes(c.user) && c.body.includes(marker),
    );
    return found ? { id: found.id } : null;
  }

  private replyAlreadyPosted(
    ctx: RequestContext,
    commentId: number,
    found: { id: number },
  ): PostOutcome {
    this.d.store.registerGatedBotComment(found.id, ctx.pr, "review_comment", null, commentId);
    this.audit(ctx, "post.reply", "already-posted");
    return alreadyConfirmedReply(ctx.pr, commentId);
  }

  /** A journal write that must not turn a refusal into a different failure. */
  private tryJournal<T>(what: string, fn: () => T): T | false {
    try {
      return fn();
    } catch (e) {
      this.log(`post: could not ${what}: ${e instanceof Error ? e.message : String(e)}`);
      return false;
    }
  }

  // ---- post.reply -----------------------------------------------------------

  async reply(ctx: RequestContext, body: unknown): Promise<PostOutcome> {
    const b = authorize(ctx, body);
    const id =
      typeof b.comment_id === "string" && /^\d+$/.test(b.comment_id)
        ? Number(b.comment_id)
        : b.comment_id;
    if (typeof id !== "number" || !Number.isSafeInteger(id) || id < 1)
      throw new IpcError(
        "bad_request",
        "comment_id must be the numeric databaseId of a review comment",
      );
    const text = readResultFile(this.d, ctx, b.body_file);
    // The hidden marker makes the reply findable: before every POST, and
    // after a POST GitHub did not answer, the reply is looked for, so a
    // repeated script never posts a second copy.
    const marker = replyPostMarker(ctx.pr, id, text);
    const running = this.replies.get(marker);
    if (running) return running;
    const attempt = this.replyOnce(ctx, id, text, marker);
    this.replies.set(marker, attempt);
    try {
      return await attempt;
    } finally {
      if (this.replies.get(marker) === attempt) this.replies.delete(marker);
    }
  }

  /** The refusal while an earlier unanswered POST of this reply may still
   * land: nothing is posted until GitHub has had time to show it, and then
   * has shown twice, apart, that it is not there. */
  private replySettling(ctx: RequestContext, until: Date): IpcError {
    this.audit(ctx, "post.reply", "settling");
    return new IpcError(
      "post_failed",
      `an earlier attempt to post this reply got no answer from GitHub and may still land, so nothing was posted now. Run the same script again after ${until.toISOString()}: it posts only once GitHub has shown twice, apart, that the reply is not there.`,
    );
  }

  /** The time GitHub asked this reply's earlier POST to wait until, while
   * it is still ahead. A record that cannot be read answers nothing here;
   * the attempt read after the marker check refuses it. */
  private replyNotBefore(pr: number, marker: string): Date | undefined {
    let notBefore: string | undefined;
    try {
      notBefore = this.d.journal.readReplyAttempt(pr, marker)?.not_before;
    } catch {
      return undefined;
    }
    const at = notBefore === undefined ? NaN : Date.parse(notBefore);
    return at > this.now().getTime() ? new Date(at) : undefined;
  }

  private async replyOnce(
    ctx: RequestContext,
    id: number,
    text: string,
    marker: string,
  ): Promise<PostOutcome> {
    const j = this.d.journal;
    const replyBody = `${text.trimEnd()}\n\n${marker}`;
    // GitHub asked for a wait after an earlier POST of this reply: neither a
    // read nor a POST until it is over.
    const asked = this.replyNotBefore(ctx.pr, marker);
    if (asked) {
      this.audit(ctx, "post.reply", "rate-limited");
      throw new IpcError(
        "post_failed",
        `GitHub asked for no more requests for this reply until ${asked.toISOString()}, so nothing was read or posted now. Run the same script again after that time.`,
      );
    }
    const before = await this.findReply(ctx, id, marker);
    if (before === "unreadable") {
      // Nothing was sent now. The reply is still owed; the next run reads
      // for it first, so running again is safe and never posts blind.
      this.audit(ctx, "post.reply", "unknown");
      throw new IpcError(
        "post_failed",
        `could not read #${ctx.pr}'s review comments to check for an earlier copy of this reply, so nothing was posted. Run the same script again in a few minutes: it checks for an earlier copy before it posts, and never posts a second one.`,
      );
    }
    if (before !== null) {
      j.clearReplyAttempt(ctx.pr, marker);
      return this.replyAlreadyPosted(ctx, id, before);
    }
    // An earlier POST of this reply got no answer: one read that does not
    // find it proves nothing yet. Wait out the quiet window, then require
    // two negative reads apart, as the review outbox does.
    const earlier = j.readReplyAttempt(ctx.pr, marker);
    if (earlier) {
      const step = uncertainPostStep(
        earlier.attempted_at,
        earlier.negative_at,
        this.now().getTime(),
      );
      if (step.step === "first-negative")
        j.noteReplyAttempt(ctx.pr, marker, {
          ...earlier,
          negative_at: this.now().toISOString(),
        });
      if (step.step !== "post") throw this.replySettling(ctx, new Date(step.until));
    }
    // The attempt is on disk BEFORE the POST: a lost answer, or a daemon
    // that stops mid-POST, leaves the reconciliation above owed. A dry run
    // sends nothing and records nothing.
    if (!this.d.adapter.gate.isDryRun)
      j.noteReplyAttempt(ctx.pr, marker, { attempted_at: this.now().toISOString() });
    let res: GateResult;
    try {
      res = await this.d.adapter.createReviewCommentReply(ctx.pr, id, replyBody);
    } catch (err) {
      const f = classifyGitHubFailure(err);
      if (gateRefusal(err) || f.kind === "rejected") {
        // A refusal (the gate's, or a permanent 4xx): nothing landed.
        j.clearReplyAttempt(ctx.pr, marker);
        this.audit(ctx, "post.reply", "failed");
        throw new IpcError("post_failed", this.describe(err));
      }
      // Anything else — no answer, a 5xx, a timeout, a rate limit, an answer
      // that could not be read — leaves the POST uncertain: the attempt stays
      // on record. A wait GitHub asked for is kept with it, and nothing is
      // read during that wait.
      const why = this.describe(err);
      const notBefore =
        f.retryAfterMs !== undefined && f.retryAfterMs > 0
          ? new Date(this.now().getTime() + f.retryAfterMs)
          : undefined;
      if (notBefore) {
        const kept = this.tryJournal("record GitHub's requested wait", () => {
          const earlier = j.readReplyAttempt(ctx.pr, marker);
          if (earlier)
            j.noteReplyAttempt(ctx.pr, marker, {
              ...earlier,
              not_before: notBefore.toISOString(),
            });
        });
        if (kept !== false) {
          this.audit(ctx, "post.reply", "rate-limited");
          throw new IpcError(
            "post_failed",
            `${why}: GitHub asked for no more requests until ${notBefore.toISOString()}, and nothing more was sent. Run the same script again after that time: it checks for this reply first and posts it only once GitHub has shown twice, apart, that it is not there.`,
          );
        }
      }
      const after = await this.findReply(ctx, id, marker);
      if (after !== null && after !== "unreadable") {
        j.clearReplyAttempt(ctx.pr, marker);
        return this.replyAlreadyPosted(ctx, id, after);
      }
      this.audit(ctx, "post.reply", "unanswered");
      throw new IpcError(
        "post_failed",
        `${why}, and ${
          after === "unreadable"
            ? "the check for the reply could not read GitHub"
            : "the reply is not on GitHub yet"
        }: it may still land, and nothing more was sent. Run the same script again in a few minutes: it checks for this reply first and posts it only once GitHub has shown twice, apart, that it is not there.`,
      );
    }
    if (!res.executed) j.clearReplyAttempt(ctx.pr, marker); // refused or dry-run: nothing sent
    if (res.blocked) {
      this.audit(ctx, "post.reply", `blocked:${res.blocked}`);
      throw new IpcError("blocked", `${res.blocked}: nothing was posted`);
    }
    if (res.dryRunFile !== undefined) {
      this.audit(ctx, "post.reply", "dryrun");
      return {
        status: "dryrun",
        dryrun_file: res.dryRunFile,
        lines: [
          `dry-run: reply to review comment ${id} on #${ctx.pr} -> ${res.dryRunFile} — nothing was sent`,
        ],
      };
    }
    const posted = res.response as { html_url?: string; id?: number } | undefined;
    const url = posted?.html_url;
    // The reply is the daemon's own gated comment: registered, so the reconcile's
    // ungated-review audit accounts for the review GitHub files it under.
    if (res.executed && typeof posted?.id === "number")
      this.d.store.registerGatedBotComment(posted.id, ctx.pr, "review_comment", null, id);
    j.clearReplyAttempt(ctx.pr, marker);
    this.audit(ctx, "post.reply", "posted");
    return {
      status: "posted",
      ...(url ? { review_url: url } : {}),
      lines: [`replied to review comment ${id} on #${ctx.pr}`],
    };
  }
}

/** The approval's CI could not be read and the daemon does not take it over
 * (a permanent refusal, an unkeyed post, a dry run): blocked, with what the
 * session does next. */
function ciUnreadable(f: GitHubFailure, head: string, queued: boolean): IpcError {
  const at = head.slice(0, 7);
  const taken = queued ? " and the queued approval was taken back" : "";
  return new IpcError(
    "blocked",
    retryable(f)
      ? `pr-unreadable: the checks at ${at} could not be read (${clientCause(f)}). Nothing was posted${taken}: run the same script again in a few minutes.`
      : `pr-unreadable: the checks at ${at} could not be read (${clientCause(f)}). Nothing was posted${taken}, and running it again will be refused the same way: post your review as a COMMENT through post-review.sh saying the approval is held because CI could not be read, then finish the round.`,
  );
}

/** Gate refusals that end the round's posting for good: the queued job goes. */
const TERMINAL_REFUSALS: ReadonlySet<string> = new Set(["pr-merged", "pr-closed", "head-drift"]);

function alreadyConfirmedReply(pr: number, commentId: number): PostOutcome {
  return {
    status: "already_confirmed",
    lines: [
      `this reply to review comment ${commentId} on #${pr} is already posted — not posting it again`,
    ],
  };
}

function alreadyConfirmed(key: string): PostOutcome {
  return {
    status: "already_confirmed",
    lines: [`posting receipt already recorded for ${key} — skipping duplicate`],
  };
}

/** "<event> review" as `source` holds it, and a note when that is not the
 * event asked for, for a line the session reads as
 * what is on the PR: the event confirmed, never the one asked for when the
 * two differ (guards 1 and 4 soften to a COMMENT), and unknown when `source`
 * does not say. */
function heldReview(
  asked: ReviewEvent,
  held: ReviewEvent | undefined,
  source: string,
): { what: string; note: string } {
  if (held === asked) return { what: `${held} review`, note: "" };
  if (held === undefined)
    return {
      what: "review",
      note: ` (${asked} was asked for; ${source} does not say which event it holds)`,
    };
  return { what: `${held} review`, note: ` (${asked} was asked for)` };
}

/** The event the gate's dry-run record carries (guards 1 and 4 may have
 * softened it), or undefined when the record cannot be read. */
function actualEventOf(file: string): ReviewEvent | undefined {
  try {
    const rec = JSON.parse(readFileSync(file, "utf8")) as { body?: { event?: unknown } };
    const e = rec.body?.event;
    return e === "APPROVE" || e === "REQUEST_CHANGES" || e === "COMMENT" ? e : undefined;
  } catch {
    return undefined;
  }
}

/** Turn a journal refusal into the typed wire error, whatever else goes wrong. */
function wrap(
  fn: (ctx: RequestContext, body: unknown) => Promise<PostOutcome>,
): OpHandler["handle"] {
  return async (ctx, body) => {
    try {
      return await fn(ctx, body);
    } catch (e) {
      if (e instanceof JournalError) {
        // Another attempt (the daemon's outbox or retry, or this op still
        // running for an earlier call) owns the round's posting right now:
        // it records the outcome, so the session must not post again.
        if (e.message.startsWith("another posting attempt owns"))
          return { status: "in_flight", lines: [`${IN_FLIGHT_LINE} (${e.message})`] };
        throw new IpcError("blocked", e.message);
      }
      throw e;
    }
  };
}

/** The three ops, for a server to register. A worker and a post shim may call
 * them; the server has already authenticated the command. */
export function postOps(
  deps: PostOpsDeps,
): Record<"post.review" | "post.approval" | "post.reply", OpHandler> {
  const ops = new PostOps(deps);
  const roles = ["worker", "shim"] as const;
  return {
    "post.review": { roles, handle: wrap((c, b) => ops.review(c, b)) },
    "post.approval": { roles, handle: wrap((c, b) => ops.approval(c, b)) },
    "post.reply": { roles, handle: wrap((c, b) => ops.reply(c, b)) },
  };
}

export function registerPostOps(server: IpcServer, deps: PostOpsDeps): void {
  for (const [op, handler] of Object.entries(postOps(deps))) server.register(op, handler);
}
