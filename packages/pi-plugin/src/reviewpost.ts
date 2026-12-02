// `qcr review` posting to a PR: one review whose event is always COMMENT.
//
// The body and inline comments come from the production renderer
// (`renderPostedReview`, with the hidden `qcr:f=` finding markers the live
// route adds), and every comment also carries a visible line saying it came
// from qcr. A re-post is deduplicated against the comments already on the PR.
//
// This is the LOCAL route's write, made as the person with the credential
// they already have (the App-only credential rule carve-out). The write is a MutationIntent
// through the one MutationGate, with the install's `dry_run`: in dry-run the
// review is recorded under state/dryrun/ and nothing is sent (AGENTS.md
// invariant 6). The reads stay direct, as every read does. The daemon never imports this
// module; its writes go through its own gate.

import { existsSync, readFileSync } from "node:fs";
import { MutationGate, type MutationExecutor, type MutationIntent } from "./gate.js";
import { settingsPath } from "./localreview.js";
import { FINDING_MARKER_RE, stripFindingMarkers } from "./findingkey.js";
import {
  postedRenderOptions,
  renderPostedReview,
  type PostedRenderConfig,
  type RenderedComment,
} from "./reviewrender.js";
import { lensToken, SECURITY_FAMILY } from "./passes.js";
import { missingSecurityIncompleteLines, SECURITY_PASSES_UNKNOWN_LINE } from "./templates.js";
import type { PassPlanEntry } from "./types.js";

/** The line every posted comment (and the review body) shows to a reader. */
export const QCR_VISIBLE_MARKER = "_Posted by qcr (local review)._";

/** The same line when a profile replaced a shipped agent or prompt for the
 * run (packages/pi-plugin/src/profileoverrides.ts): the reader sees the review is not stock. */
export const QCR_CUSTOMISED_MARKER = "_Posted by qcr (local review, customised profile)._";

/** The only review event this route ever sends. */
export const POST_EVENT = "COMMENT" as const;

export interface PostReview {
  event: typeof POST_EVENT;
  body: string;
  comments: RenderedComment[];
  /** What the body carries that no inline comment does: posted findings that
   * did not fit inline, and the security-incomplete notes the assembler added.
   * A review with such a body is not a repeat of the comments already there. */
  bodyFindings?: number;
}

/** Add the visible marker above the hidden finding marker (or at the end). */
function mark(body: string, visible: string): string {
  const hidden = body.match(new RegExp(`\\n*(${FINDING_MARKER_RE.source})\\s*$`));
  if (!hidden) return `${body.trimEnd()}\n\n${visible}`;
  return `${body.slice(0, hidden.index).trimEnd()}\n\n${visible}\n\n${hidden[1]}`;
}

/** What a one-shot run's evidence says of its security-family rows: `known`
 * with the rows that did not complete (empty when every one did, or the plan
 * has none), or `unknown` when there are family rows and no record of the
 * passes that returned — never an empty `known`. */
export type SecurityRowEvidence =
  { state: "known"; failed: Array<{ lens: string; strategy?: string }> } | { state: "unknown" };

/**
 * The one-shot route's security rows that did not complete, from the facts
 * the run already has: the planned family rows (`pass_plan`) against the
 * outcome's `passes` — one entry per pass that was launched AND returned
 * (the round template's rule), so a row with no entry failed, was cut short
 * or never ran. A returned entry answers for the row of its strategy when it
 * names one (`strategy`, or `<lens>:<strategy>` as its name); one that names
 * none answers for any row of its lens. When the rows a lens is short of
 * cannot be told apart, the lens is named once, with no strategy. The
 * post-discovery rows (`post_plan`, the chain's `compose`) are not counted:
 * the round skips `compose` when it has no security leads, and nothing here
 * tells a skip from a failure. No outcome, or no `passes` array, is unknown.
 */
export function securityRowsNotReturned(
  plan: readonly PassPlanEntry[],
  outcome: Record<string, unknown> | undefined,
): SecurityRowEvidence {
  const rows = plan.filter((row) => SECURITY_FAMILY.includes(row.lens));
  if (rows.length === 0) return { state: "known", failed: [] };
  const passes = outcome?.["passes"];
  if (!Array.isArray(passes)) return { state: "unknown" };
  const returned = passes.flatMap((p) => {
    if (typeof p !== "object" || p === null) return [];
    const name = (p as Record<string, unknown>)["name"];
    if (typeof name !== "string") return [];
    const own = (p as Record<string, unknown>)["strategy"];
    const at = name.indexOf(":");
    const strategy =
      typeof own === "string" && own.trim() !== ""
        ? own.trim()
        : at >= 0
          ? name.slice(at + 1).trim() || undefined
          : undefined;
    return [{ lens: lensToken(name.toLowerCase()), strategy }];
  });
  const failed: Array<{ lens: string; strategy?: string }> = [];
  for (const lens of [...new Set(rows.map((row) => row.lens))]) {
    const ofLens = returned.filter((r) => r.lens === lens);
    const named = new Set(ofLens.flatMap((r) => (r.strategy !== undefined ? [r.strategy] : [])));
    const open = rows.filter(
      (row) => row.lens === lens && (row.strategy === undefined || !named.has(row.strategy)),
    );
    const short = open.length - ofLens.filter((r) => r.strategy === undefined).length;
    if (short <= 0) continue;
    if (short < open.length) failed.push({ lens });
    else
      for (const row of open)
        failed.push({ lens, ...(row.strategy !== undefined ? { strategy: row.strategy } : {}) });
  }
  return { state: "known", failed };
}

/** The review to post from a findings record: rendered by the production
 * renderer, hidden markers on, every comment marked as qcr's. The verdict in
 * the record never reaches the event. With `security` (the run's
 * `securityRowsNotReturned`), the body carries the fail-closed line for each
 * security row that did not complete, or the one line saying completion is
 * unknown — as the daemon's route does (src/postops.ts) — never repeating a
 * line the session already wrote. */
export function assemblePostReview(
  record: unknown,
  o: {
    cfg: PostedRenderConfig;
    roundNo: number;
    lenses: readonly string[];
    verdict?: string | null;
    summary?: string | null;
    /** A profile replaced a shipped file for this run: say so in the marker. */
    customised?: boolean;
    security?: SecurityRowEvidence;
  },
): PostReview {
  const { rendered } = renderPostedReview(record, {
    ...postedRenderOptions(o.cfg, {
      verdict: o.verdict ?? null,
      summary: o.summary ?? null,
      lensesApplied: o.lenses.length ? o.lenses.join(", ") : null,
    }),
    findingMarkers: { roundNo: o.roundNo },
  });
  const visible = o.customised ? QCR_CUSTOMISED_MARKER : QCR_VISIBLE_MARKER;
  const securityLines =
    o.security === undefined
      ? []
      : o.security.state === "unknown"
        ? rendered.body.includes(SECURITY_PASSES_UNKNOWN_LINE)
          ? []
          : [SECURITY_PASSES_UNKNOWN_LINE]
        : missingSecurityIncompleteLines(rendered.body, o.security.failed);
  const body = securityLines.length ? mark(rendered.body, securityLines.join("\n")) : rendered.body;
  return {
    event: POST_EVENT,
    body: mark(body, visible),
    comments: rendered.comments.map((c) => ({ ...c, body: mark(c.body, visible) })),
    bodyFindings: rendered.in_body + securityLines.length,
  };
}

export interface PostRequest {
  repo: string;
  number: number;
  headSha: string;
  /** Reads the PR's existing comments; the write goes through `gate`. */
  token: string;
  review: PostReview;
  /** The gate the review is posted through (see `localPostGate`). */
  gate: MutationGate;
  fetchFn?: typeof fetch;
  apiBase?: string;
}

export type PostResult =
  | {
      ok: true;
      posted: number;
      skipped: number;
      url: string | null;
      /** True when nothing was sent: everything was already on the PR. */
      nothing?: true;
      recorded?: undefined;
    }
  // Dry run: the gate recorded the review to `recorded` and sent nothing.
  | { ok: true; posted: 0; skipped: number; url: null; recorded: string; wouldPost: number }
  | { ok: false; error: string };

/** GitHub answered the gated write with a non-2xx. */
class GitHubRefusal extends Error {
  constructor(
    readonly status: number,
    readonly detail: string,
  ) {
    super(`GitHub answered ${status}`);
  }
}

/**
 * The gate for a local or Action review: the install's `dry_run`, its
 * `state/dryrun/` directory, and a REST executor that sends an admitted
 * intent as `token`. The executor is reachable only through `gate.execute`,
 * so nothing here writes around dry-run.
 */
export function localPostGate(o: {
  dryRun: boolean;
  dryrunDir: string;
  token: string;
  fetchFn?: typeof fetch;
  apiBase?: string;
  /** Hears the gate's loud line. Absent: the gate says nothing. */
  log?: (msg: string, extra?: unknown) => void;
}): MutationGate {
  const fetchFn = o.fetchFn ?? fetch;
  const api = o.apiBase ?? "https://api.github.com";
  const executor: MutationExecutor = async (intent) => {
    const res = await fetchFn(`${api}${intent.path}`, {
      method: intent.method,
      headers: { ...githubHeaders(o.token), "content-type": "application/json" },
      signal: AbortSignal.timeout(60_000),
      body: JSON.stringify(intent.body),
    });
    if (!res.ok) {
      const text = (await res.text().catch(() => "")).replaceAll(o.token, "***").slice(0, 200);
      throw new GitHubRefusal(res.status, text);
    }
    return res.json().catch(() => ({}));
  };
  const gate = new MutationGate(o.dryRun, o.dryrunDir, executor);
  // The gate's loud line (app-self-config executions), where the host says.
  if (o.log) gate.setLog(o.log);
  return gate;
}

const githubHeaders = (token: string) => ({
  authorization: `Bearer ${token}`,
  accept: "application/vnd.github+json",
  "x-github-api-version": "2022-11-28",
});

interface ExistingComment {
  path?: string;
  line?: number | null;
  original_line?: number | null;
  body?: string;
}

/** What identifies a comment's finding for a re-post: the text without our
 * markers, whitespace collapsed. */
const textOf = (body: string): string =>
  stripFindingMarkers(body)
    .replace(QCR_VISIBLE_MARKER, "")
    .replace(QCR_CUSTOMISED_MARKER, "")
    .replace(/\s+/g, " ")
    .trim();

const sameFinding = (c: RenderedComment, e: ExistingComment): boolean =>
  // A finding key is only unique within its round, and a round number repeats
  // (a review whose state was not kept starts at round 1 again), so a matching
  // marker proves nothing: the finding is the same when its text is.
  e.path === c.path && typeof e.body === "string" && textOf(c.body) === textOf(e.body);

/** Whether a review with this body is already on the PR. Best-effort: a read
 * that fails answers no. */
async function bodyAlreadyPosted(
  fetchFn: typeof fetch,
  api: string,
  headers: Record<string, string>,
  req: PostRequest,
): Promise<boolean> {
  const mine = textOf(req.review.body);
  try {
    for (let page = 1; page <= 20; page++) {
      const res = await fetchFn(
        `${api}/repos/${req.repo}/pulls/${req.number}/reviews?per_page=100&page=${page}`,
        { headers, signal: AbortSignal.timeout(60_000) },
      );
      if (!res.ok) return false;
      const list = (await res.json()) as Array<{ body?: unknown }>;
      if (!Array.isArray(list)) return false;
      if (list.some((r) => typeof r.body === "string" && textOf(r.body) === mine)) return true;
      if (list.length < 100) break;
    }
  } catch {
    return false;
  }
  return false;
}

export async function postReviewToPr(req: PostRequest): Promise<PostResult> {
  // The guard the whole route hangs on: a payload that is not a plain comment
  // review is refused here, whatever built it.
  if (req.review.event !== POST_EVENT)
    return {
      ok: false,
      error: `refusing to post a ${String(req.review.event)} review: comment only`,
    };
  const fetchFn = req.fetchFn ?? fetch;
  const api = req.apiBase ?? "https://api.github.com";
  const headers = githubHeaders(req.token);
  const where = `${req.repo}#${req.number}`;
  const existing: ExistingComment[] = [];
  try {
    for (let page = 1; page <= 20; page++) {
      const res = await fetchFn(
        `${api}/repos/${req.repo}/pulls/${req.number}/comments?per_page=100&page=${page}`,
        { headers, signal: AbortSignal.timeout(60_000) },
      );
      if (!res.ok)
        return {
          ok: false,
          error: `GitHub answered ${res.status} reading the comments on ${where}`,
        };
      const list = (await res.json()) as ExistingComment[];
      existing.push(...list);
      if (list.length < 100) break;
    }
  } catch (err) {
    return {
      ok: false,
      error: `could not read the comments on ${where}: ${String(err).slice(0, 200)}`,
    };
  }
  const fresh = req.review.comments.filter((c) => !existing.some((e) => sameFinding(c, e)));
  const skipped = req.review.comments.length - fresh.length;
  // Everything was already there: a second review would only repeat the body,
  // unless the body carries findings of its own.
  if (fresh.length === 0 && req.review.comments.length > 0 && !req.review.bodyFindings)
    return { ok: true, posted: 0, skipped, url: null, nothing: true };
  // Nothing inline to post: the same body already on the PR is the same review.
  if (fresh.length === 0 && (await bodyAlreadyPosted(fetchFn, api, headers, req)))
    return { ok: true, posted: 0, skipped, url: null, nothing: true };
  const intent: MutationIntent = {
    kind: "create_review",
    method: "POST",
    path: `/repos/${req.repo}/pulls/${req.number}/reviews`,
    body: {
      commit_id: req.headSha,
      event: POST_EVENT,
      body: req.review.body,
      comments: fresh,
    },
    note: `qcr review: ${fresh.length} comment${fresh.length === 1 ? "" : "s"} on ${where}`,
    pr: req.number,
  };
  try {
    const out = await req.gate.execute(intent);
    if (out.dryRunFile !== undefined)
      return {
        ok: true,
        posted: 0,
        skipped,
        url: null,
        recorded: out.dryRunFile,
        wouldPost: fresh.length,
      };
    if (!out.executed)
      return { ok: false, error: `the gate did not post the review on ${where} (${out.blocked})` };
    const url = (out.response as { html_url?: string } | undefined)?.html_url;
    return { ok: true, posted: fresh.length, skipped, url: url ?? null };
  } catch (err) {
    if (err instanceof GitHubRefusal)
      return {
        ok: false,
        error: `GitHub refused the review on ${where} (${err.status}) ${err.detail}`.trim(),
      };
    return { ok: false, error: `could not post to ${where}: ${String(err).slice(0, 200)}` };
  }
}

/** The repo's configured posting identity (`post_as` in `.git/qcr-review.json`):
 * which credential source to post as. Null: the credential the PR was read
 * with. Any other value is returned as written; an unrecognised one is
 * rejected at posting time, so a typo never changes who posts. */
export function loadPostIdentity(cwd: string): string | null {
  const path = settingsPath(cwd);
  if (path === null || !existsSync(path)) return null;
  try {
    const v = (JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>)["post_as"];
    return typeof v === "string" && v !== "" ? v : null;
  } catch {
    return null;
  }
}
