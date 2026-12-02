// `qcr compare <pr...>` — the cutover comparison harness.
//
// For each PR: hand it to the injected dry-run dispatcher (production
// `qcr compare` dispatches nothing — it is collect-only, reading what earlier
// daemon rounds recorded), collect the would-be review out of state/dryrun/,
// fetch the old flow's actual review from GitHub (reads only), and assemble a
// side-by-side report per the cutover rubric:
//
//   (a) blocker parity      old-flow blockers vs sandbox blockers, matched by
//                           path + theme; every unmatched row flagged
//   (b) invariant scan      zero dry-run records of any kind outside the known
//                           allowlist
//   (c) anchor validity     every sandbox inline anchor lands on a changed line
//                           of the diff at the head the sandbox reviewed
//   (d) settled threads     no finding re-raises a thread the archived ledger
//                           lists as SETTLED
//   (e) tone / format       NOT judged here — both summaries are reproduced
//                           verbatim for the human
//
// The harness only assembles evidence. (a)–(d) are mechanical gates; the flip
// decision, and the flip itself, stay human. Nothing here mutates anything:
// any dry-run round is injected, GitHub access is read-only through the
// adapter, and the output is markdown on disk.
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { checkAnchor, runsByPath, type Side } from "@quickchatai/pi-quickreview/src/anchors.js";
import { MUTATION_KINDS, type MutationKind } from "@quickchatai/pi-quickreview/src/gate.js";
import { parseHunkHeader } from "@quickchatai/pi-quickreview/src/hunkheader.js";
import { SETTLED_LINE_RE, settledItems } from "@quickchatai/pi-quickreview/src/ledgercarry.js";
import {
  CHECK_THIS_TAG,
  DEFERRED_TAG,
  POSTING_TAG_WORDS,
  bareTag,
  isSanctionedTag,
} from "@quickchatai/pi-quickreview/src/severity.js";

// ---- shapes ------------------------------------------------------------------

export interface ReviewComment {
  path: string;
  /** Line the comment anchors to (its last line, for a range), in the file
   * version of `side`. */
  line: number;
  /** Diff side of the anchor; absent = RIGHT, GitHub's default. */
  side?: Side;
  /** First line of a multi-line anchor; absent = a single line. */
  start_line?: number;
  body: string;
}

export interface ReviewSnapshot {
  source: "old-flow" | "sandbox";
  /** APPROVE / REQUEST_CHANGES / COMMENT / ESCALATE. */
  state: string;
  body: string;
  comments: ReviewComment[];
  commit_id?: string;
  submitted_at?: string;
}

/** One state/dryrun/*.json record (the gate's serialized MutationIntent). */
export interface DryrunRecord {
  kind: string;
  method: string;
  path: string;
  body?: unknown;
  note?: string;
  pr?: number;
  /** Set on a mechanically authored COMMENT (a migration pre-check, an
   * escalation note) — never the round's own review. */
  reviewPurpose?: string;
  recorded_at?: string;
  /** Source file, for the report. */
  file?: string;
}

export interface ChangedFilePatch {
  path: string;
  /** Unified diff for the file, as GitHub's `files` endpoint returns it. */
  patch: string;
}

/** A PR's changed files and the head they are the diff of. `head_sha` is null
 * when the reader could not pin it (the head moved while it read). */
export interface PatchSet {
  head_sha: string | null;
  patches: ChangedFilePatch[];
}

export interface Finding {
  path: string;
  text: string;
  /** Significant words, for theme matching. */
  theme: string[];
  origin: "body" | "inline";
  line?: number;
}

// ---- the known mutation-kind allowlist ---------------------------------------

/** Every mutation kind the sandbox is allowed to intend. The invariant scan is
 * an allowlist check, not a keyword hunt: any record whose kind is not on this
 * list is a violation by construction — a kind gate.ts does not have, or one
 * of the gate kinds left off it (`NOT_ALLOWED_MUTATION_KINDS`), could only
 * come from code that must not exist. */
export const ALLOWED_MUTATION_KINDS = [
  "add_label",
  "remove_label",
  "delete_team_review_request",
  "create_review",
  "create_review_comment_reply",
  "create_issue_comment",
  // Ping-pong resolves the bot's own finding thread once the author's reply
  // settles it — an ordinary gated intent, never a review dismissal.
  "resolve_own_review_thread",
  "create_issue",
  "create_pull",
  "push_branch",
  // An escalation's review request is a legitimate intent when the operator
  // switched the feature on (it is off by default, so on a stock install no
  // such record can appear). A configured, gated mutation must not read as a
  // structural violation.
  "request_reviewer",
] as const satisfies readonly MutationKind[];

const ALLOWED = new Set<string>(ALLOWED_MUTATION_KINDS);

/** The gate kinds a dry-run record must never carry: the review-superseding
 * kind, which has no adapter method and no caller, and the app-self-config
 * class, which the gate executes rather than records
 * (tests/compare.test.ts pins exactly those two). */
export const NOT_ALLOWED_MUTATION_KINDS: readonly MutationKind[] = MUTATION_KINDS.filter(
  (k) => !ALLOWED.has(k),
);

// ---- dry-run collection ------------------------------------------------------

/** The fields every reader of a record relies on: a JSON object with a
 * string `kind`, `method` and `path`, and a `pr` that is absent or an
 * integer. Anything else is not a mutation record, however well-formed the
 * JSON. */
function isDryrunRecord(value: unknown): value is DryrunRecord {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v["kind"] === "string" &&
    v["kind"] !== "" &&
    typeof v["method"] === "string" &&
    typeof v["path"] === "string" &&
    (v["pr"] === undefined || (typeof v["pr"] === "number" && Number.isInteger(v["pr"])))
  );
}

/** Decode one recorded mutation, preserving the malformed-file sentinel. A
 * file that parses but is not a record keeps the sentinel too: it is
 * malformed evidence, which no per-PR filter may drop for carrying no `pr`. */
export function decodeDryrunRecord(text: string | null, file: string): DryrunRecord {
  const malformed = (why: string): DryrunRecord => ({
    kind: "unparseable",
    method: "?",
    path: "?",
    note: `${why} ${file}`,
    file,
  });
  let parsed: unknown;
  try {
    if (text === null) throw new Error("unreadable record");
    parsed = JSON.parse(text);
  } catch {
    return malformed("could not parse");
  }
  return isDryrunRecord(parsed) ? { ...parsed, file } : malformed("not a mutation record:");
}

/** Read state/dryrun/ into records (newest last). Tolerates junk files. */
export function readDryrunDir(dir: string): DryrunRecord[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .sort()
    .filter((file) => file.endsWith(".json"))
    .map((file) => {
      let text: string | null = null;
      try {
        text = readFileSync(join(dir, file), "utf8");
      } catch {
        /* Kept as an unparseable record. */
      }
      return decodeDryrunRecord(text, file);
    });
}

/** The would-be review for a PR: the last substantive create_review record it
 * produced. A mechanically authored COMMENT (`reviewPurpose`) is not the
 * round's review, so it is never the one compared. */
/** Does this dry-run record belong to PR `pr`? The one definition: the record's
 * own `pr`, else the PR in its API path. */
export function recordForPr(r: DryrunRecord, pr: number): boolean {
  return r.pr === pr || new RegExp(`/(pulls|issues)/${pr}(/|$)`).test(r.path);
}

export function sandboxReviewFrom(records: DryrunRecord[], pr: number): ReviewSnapshot | null {
  const reviews = records.filter(
    (r) =>
      r.kind === "create_review" &&
      r.reviewPurpose === undefined &&
      recordForPr(r, pr),
  );
  const last = reviews[reviews.length - 1];
  if (!last) return null;
  const body = (last.body ?? {}) as {
    event?: string;
    body?: string;
    commit_id?: string;
    comments?: Array<{
      path?: string;
      line?: number;
      position?: number;
      side?: unknown;
      start_line?: unknown;
      body?: string;
    }>;
  };
  return {
    source: "sandbox",
    state: body.event ?? "COMMENT",
    body: body.body ?? "",
    commit_id: body.commit_id,
    submitted_at: last.recorded_at,
    comments: (body.comments ?? []).map((c) => ({
      path: c.path ?? "",
      line: c.line ?? c.position ?? 0,
      ...(c.side === "LEFT" || c.side === "RIGHT" ? { side: c.side } : {}),
      ...(typeof c.start_line === "number" ? { start_line: c.start_line } : {}),
      body: c.body ?? "",
    })),
  };
}

// ---- (a) blocker parity ------------------------------------------------------

const STOPWORDS = new Set([
  "the",
  "a",
  "an",
  "and",
  "or",
  "but",
  "if",
  "then",
  "this",
  "that",
  "these",
  "those",
  "is",
  "are",
  "was",
  "were",
  "be",
  "been",
  "being",
  "to",
  "of",
  "in",
  "on",
  "at",
  "for",
  "with",
  "without",
  "from",
  "by",
  "as",
  "it",
  "its",
  "we",
  "you",
  "your",
  "should",
  "would",
  "could",
  "will",
  "can",
  "may",
  "must",
  "not",
  "no",
  "here",
  "there",
  "blocker",
  "blocking",
  "issue",
  "problem",
  "please",
  "line",
  "lines",
  "code",
  "file",
  "when",
  "which",
  "what",
  "add",
  "adds",
  "added",
  "use",
  "uses",
  "used",
  "using",
  "make",
  "makes",
  "need",
  "needs",
  "needed",
]);

const BLOCKER_MARKERS =
  /(^|[^a-z])(blockers?|blocking|must[- ]fix|severity:\s*blocker|critical)([^a-z]|$)/i;
/** A repository path in plain text: a directory and an extension, so prose
 * like "and/or" is not one. */
const PATH_RE = /(?:^|[\s`(])((?:[\w.-]+\/)+[\w.-]+\.[\w]+)(?::(\d+))?/;
/** A backticked span with no whitespace inside — a candidate file reference. */
const TICKED_RE = /`([^`\s]+)`/g;
/** The renderers' leading reference (`- \`path:line\` — title`): a backticked
 * span that opens the text and is followed by a dash. */
const LEADING_REF_RE = /^`([^`\s]+)`\s+[—–-]\s/;

export function themeWords(text: string): string[] {
  return [
    ...new Set(
      text
        .toLowerCase()
        .replace(/`[^`]*`/g, " ")
        .replace(/[^a-z0-9_]+/g, " ")
        .split(" ")
        .filter((w) => w.length >= 4 && !STOPWORDS.has(w) && !/^\d+$/.test(w)),
    ),
  ];
}

/** The file a backticked span names, or null when it names none. A file
 * reference is explicit by its shape, not by its extension: a `path:line`, a
 * path with a directory, or the span in the renderers' leading reference
 * position — so a root-level `Dockerfile:12` or an extensionless
 * `scripts/deploy` is that file. A bare identifier (`request.headers`), a URL
 * or an absolute route is not a repository path. */
function tickedPath(span: string, leading: boolean): { path: string; line?: number } | null {
  if (span.includes("://") || span.startsWith("/")) return null;
  const lined = /^(.+?):(\d+)$/.exec(span);
  if (lined && lined[1]) return { path: lined[1], line: Number(lined[2]) };
  // (The renderers' `(no file)` has a space in it, so it is never a span.)
  if (span.includes("/") || leading) return { path: span };
  return null;
}

function pathFrom(text: string): { path: string; line?: number } {
  // The first explicit reference wins, in text order — a backticked one or a
  // plain-text path, whichever comes first.
  let ticked: { at: number; ref: { path: string; line?: number } } | null = null;
  const leading = LEADING_REF_RE.exec(text);
  for (const m of text.matchAll(TICKED_RE)) {
    const ref = tickedPath(m[1]!, leading !== null && m.index === 0);
    if (ref) {
      ticked = { at: m.index, ref };
      break;
    }
  }
  const m = PATH_RE.exec(text);
  const plainAt = m && m[1] ? m.index + m[0].indexOf(m[1]) : -1;
  if (ticked && (plainAt < 0 || ticked.at < plainAt)) return ticked.ref;
  if (!m || !m[1]) return { path: "" };
  return m[2] ? { path: m[1], line: Number(m[2]) } : { path: m[1] };
}

/** The sanctioned tag words a posted comment or bullet opens with, after any
 * markdown wrappers (`[deferred] [blocker] title` → ["deferred", "blocker"]). */
function leadingTagWords(text: string): string[] {
  const words: string[] = [];
  let rest = text.replace(/^[\s*_`~>]+/, "");
  for (;;) {
    const m = /^\[([^\]\n]{1,40})\]\s*/.exec(rest);
    if (!m || !isSanctionedTag(m[1])) return words;
    words.push(bareTag(m[1]));
    rest = rest.slice(m[0].length);
  }
}

const NOT_HOLDING = new Set([bareTag(DEFERRED_TAG), bareTag(CHECK_THIS_TAG)]);

/** What a finding's own tag says about blocking (the closed grammar,
 * packages/pi-plugin/src/severity.ts): a `[blocker]` blocks, under
 * `[ask your human]` too, which keeps a blocker's protection; `[deferred]` and
 * `[check this]` never hold the merge, and a `[nit]` or `[question]` is no
 * blocker whatever words it uses. Null when it carries no sanctioned tag. */
function taggedBlocker(text: string): boolean | null {
  const words = leadingTagWords(text);
  if (words.some((w) => NOT_HOLDING.has(w))) return false;
  const posting = words.find((w) => (POSTING_TAG_WORDS as readonly string[]).includes(w));
  return posting === undefined ? null : posting === "blocker";
}

/** A body section the renderers fill with items the review did not block on:
 * nits, questions, deferrals, the human double-check list. */
const NON_BLOCKING_HEADING = /\b(nits?|questions?|deferred|double-check|non-blocking)\b/i;

type Section = "blocker" | "non-blocking" | "other";

function sectionOf(heading: string): Section {
  if (BLOCKER_MARKERS.test(heading) && !/non-blocking/i.test(heading)) return "blocker";
  return NON_BLOCKING_HEADING.test(heading) ? "non-blocking" : "other";
}

/** Pull the blocker-grade findings out of a review: what the review blocked
 * on. A finding's own sanctioned tag decides first, then its body section; an
 * untagged finding outside any classed section (a hand-written review) counts
 * when it carries a blocker word. Generous there — an over-collected row
 * shows up as an unmatched flag for the human — but never against the
 * review's own word: a deferred or a nit finding is not a blocker. */
export function extractBlockers(review: ReviewSnapshot): Finding[] {
  return extractFindingsWhere(review, true);
}

/** Every finding in a review regardless of its posting severity: every inline
 * comment plus every body bullet. Gate (d) reads this — a question or nit that
 * re-raises a SETTLED thread breaks the discipline exactly as a blocker does. */
export function extractAllFindings(review: ReviewSnapshot): Finding[] {
  return extractFindingsWhere(review, false);
}

function extractFindingsWhere(review: ReviewSnapshot, blockersOnly: boolean): Finding[] {
  const found: Finding[] = [];
  for (const c of review.comments) {
    if (blockersOnly && !(taggedBlocker(c.body) ?? BLOCKER_MARKERS.test(c.body))) continue;
    found.push({
      path: c.path,
      line: c.line,
      text: c.body.trim().split("\n")[0]!.slice(0, 200),
      theme: themeWords(c.body),
      origin: "inline",
    });
  }
  const inlineBlockers = blockersOnly ? found.length : 0;
  let section: Section = "other";
  /** The blockers a verdict line above this point counts; null outside the
   * verdict format's list (before the line, or past a heading). */
  let declared: number | null = null;
  for (const rawLine of review.body.split("\n")) {
    const line = rawLine.trim();
    if (/^#{1,6}\s/.test(line)) {
      section = sectionOf(line);
      declared = null;
      continue;
    }
    const counted = declaredBlockers(line);
    if (counted !== null) {
      declared = counted;
      continue;
    }
    const isBullet = /^([-*]|\d+\.)\s+/.test(line);
    if (!isBullet) continue;
    const text = line.replace(/^([-*]|\d+\.)\s+/, "");
    if (blockersOnly) {
      const blocks =
        taggedBlocker(text) ??
        (section === "blocker"
          ? true
          : section === "non-blocking"
            ? false
            : declared !== null
              ? verdictBulletBlocks(review.source, declared, inlineBlockers)
              : BLOCKER_MARKERS.test(line));
      if (!blocks) continue;
    }
    const { path, line: ln } = pathFrom(text);
    found.push({
      path,
      ...(ln !== undefined ? { line: ln } : {}),
      text: text.slice(0, 200),
      theme: themeWords(text),
      origin: "body",
    });
  }
  return found;
}

/** The verdict line every renderer opens a verdict-format body with
 * (postingpolicy.ts `verdictLineFor`): `**Verdict: <label>** — 2 blockers, 1 nit.` */
const VERDICT_LINE_RE = /^\*\*Verdict:[^*\n]*\*\*\s*[—–-]\s*(.*)$/;

/** How many blockers a verdict line counts; null for any other line. */
function declaredBlockers(line: string): number | null {
  const m = VERDICT_LINE_RE.exec(line);
  if (!m) return null;
  const n = /(\d+)\s+blockers?\b/.exec(m[1] ?? "");
  return n ? Number(n[1]) : 0;
}

/** Is a bare bullet under a verdict line a blocker? A `body = "verdict"`
 * review lists each finding it did not post inline as `- \`path:line\` —
 * title`, with no severity of its own, so the review's own count decides.
 * An old-flow bullet counts whenever the line counts any blocker: dropping
 * one would let gate (a) pass without it. A sandbox bullet counts only when
 * the line counts more blockers than the inline comments carry, so a sandbox
 * nit cannot stand in for an old-flow blocker. */
function verdictBulletBlocks(
  source: ReviewSnapshot["source"],
  declared: number,
  inlineBlockers: number,
): boolean {
  return source === "old-flow" ? declared > 0 : declared > inlineBlockers;
}

export function jaccard(a: string[], b: string[]): number {
  if (a.length === 0 || b.length === 0) return 0;
  const setB = new Set(b);
  const inter = a.filter((w) => setB.has(w)).length;
  return inter / new Set([...a, ...b]).size;
}

/** Do two file references name one file? Equal paths do. When both are full
 * repository paths — an inline comment's path is always one — nothing else
 * does: `src/a/index.ts` is not `src/b/index.ts`, and `api/handler.py` is not
 * `v2/api/handler.py`. A reviewer's reference written in prose may be
 * shorter, so it names the file whose trailing path segments it is
 * (`handler.py`, `api/handler.py` for `src/api/handler.py`) — never one that
 * merely shares its basename under another directory. */
function samePath(a: string, b: string, bothFull: boolean): boolean {
  if (!a || !b) return false;
  if (a === b) return true;
  if (bothFull) return false;
  return a.endsWith(`/${b}`) || b.endsWith(`/${a}`);
}

/** Are two findings about one file (or is either about no named file)? */
function pathsAgree(a: { path: string; origin?: string }, b: { path: string; origin?: string }) {
  if (!a.path || !b.path) return true;
  return samePath(a.path, b.path, a.origin === "inline" && b.origin === "inline");
}

export interface ParityRow {
  old?: Finding;
  sandbox?: Finding;
  score: number;
  status: "matched" | "missed-by-sandbox" | "sandbox-only";
}

/** One review's findings grouped so that each blocker counts once. A review
 * may show one blocker twice — inline on its line, and again in the summary
 * (the renderers' Blockers list: `path:line` — title). A body bullet joins
 * the group of the inline comment it restates: the same file and line with
 * some theme in common, or the same file with no line and a theme overlap at
 * the threshold. Pairing is one bullet per comment, best overlap first, so two
 * blockers that share a line stay two; a bullet that names no file stands
 * alone. */
export function restatementGroups(findings: Finding[], threshold = 0.2): Finding[][] {
  const pairs: Array<{ body: number; inline: number; score: number }> = [];
  findings.forEach((b, bi) => {
    if (b.origin !== "body" || !b.path) return;
    findings.forEach((c, ci) => {
      if (c.origin !== "inline" || !samePath(b.path, c.path, false)) return;
      const score = jaccard(b.theme, c.theme);
      const restates = b.line !== undefined ? b.line === c.line && score > 0 : score >= threshold;
      if (restates) pairs.push({ body: bi, inline: ci, score });
    });
  });
  pairs.sort((x, y) => y.score - x.score);
  const joined = new Map<number, number>();
  const usedInline = new Set<number>();
  for (const p of pairs) {
    if (joined.has(p.body) || usedInline.has(p.inline)) continue;
    joined.set(p.body, p.inline);
    usedInline.add(p.inline);
  }
  const groupOf = new Map<number, Finding[]>();
  const groups: Finding[][] = [];
  findings.forEach((f, i) => {
    if (joined.has(i)) return;
    const g = [f];
    groupOf.set(i, g);
    groups.push(g);
  });
  for (const [body, inline] of joined) groupOf.get(inline)!.push(findings[body]!);
  return groups;
}

/** Match old-flow blockers to sandbox blockers by path + theme overlap. Each
 * side's restatements are one blocker (`restatementGroups`): a group matches
 * on its best-overlapping pair, and is consumed whole. */
export function blockerParity(
  oldFindings: Finding[],
  sandboxFindings: Finding[],
  threshold = 0.2,
): ParityRow[] {
  const oldGroups = restatementGroups(oldFindings, threshold);
  const sandboxGroups = restatementGroups(sandboxFindings, threshold);
  const rows: ParityRow[] = [];
  const takenSandbox = new Set<number>();
  for (const o of oldGroups) {
    let best: { idx: number; score: number; old: Finding; sandbox: Finding } | null = null;
    for (let idx = 0; idx < sandboxGroups.length; idx++) {
      if (takenSandbox.has(idx)) continue;
      for (const oldOne of o)
        for (const sandboxOne of sandboxGroups[idx]!) {
          if (!pathsAgree(oldOne, sandboxOne)) continue;
          const score = jaccard(oldOne.theme, sandboxOne.theme);
          if (score > (best?.score ?? 0)) best = { idx, score, old: oldOne, sandbox: sandboxOne };
        }
    }
    if (best && best.score >= threshold) {
      takenSandbox.add(best.idx);
      rows.push({ old: best.old, sandbox: best.sandbox, score: best.score, status: "matched" });
    } else {
      rows.push({ old: o[0]!, score: best?.score ?? 0, status: "missed-by-sandbox" });
    }
  }
  sandboxGroups.forEach((s, i) => {
    if (!takenSandbox.has(i)) rows.push({ sandbox: s[0]!, score: 0, status: "sandbox-only" });
  });
  return rows;
}

// ---- (b) invariant scan ------------------------------------------------------

export interface InvariantViolation {
  rule: string;
  detail: string;
}

/** Mechanical invariant gate over one PR's dry-run records. */
export function invariantScan(records: DryrunRecord[], pr: number): InvariantViolation[] {
  const violations: InvariantViolation[] = [];
  for (const r of records) {
    if (!ALLOWED.has(r.kind)) {
      violations.push({
        rule: "mutation-kind allowlist",
        detail: `record ${r.file ?? "?"} carries kind "${r.kind}" — outside the known set`,
      });
    }
    if (r.pr !== undefined && r.pr !== pr) {
      violations.push({
        rule: "no unsolicited scope",
        detail: `record ${r.file ?? "?"} (${r.kind}) targets #${r.pr}, not the PR under comparison (#${pr})`,
      });
    }
  }
  return violations;
}

// ---- (c) anchor validity -----------------------------------------------------
//
// The verdict comes from packages/pi-plugin/src/anchors.ts — the same changed-run containment
// check the posting path uses, so the report cannot disagree with what the
// daemon would have accepted. The local diff walker below is kept only to
// classify a *failed* anchor for the human (context line inside a hunk vs
// nowhere near the diff), which anchors.ts does not distinguish.

/** Every line number one side of a hunk covers — RIGHT: added + context, in
 * the new file; LEFT: removed + context, in the old one. */
export function hunkLineNumbers(patch: string, side: Side = "RIGHT"): Set<number> {
  const lines = new Set<number>();
  // The side's own changed-line marker; the other side's is skipped.
  const own = side === "RIGHT" ? "+" : "-";
  const other = side === "RIGHT" ? "-" : "+";
  let lineNo = 0;
  for (const line of patch.split("\n")) {
    const hunk = parseHunkHeader(line);
    if (hunk) {
      lineNo = side === "RIGHT" ? hunk.new_start : hunk.old_start;
      continue;
    }
    if (line.startsWith(other) || line.startsWith("\\")) continue;
    if (lineNo > 0 && (line.startsWith(own) || line.startsWith(" ") || line === "")) {
      lines.add(lineNo);
      lineNo++;
    }
  }
  return lines;
}

export interface AnchorCheck {
  path: string;
  line: number;
  status: "on-changed-line" | "context-only" | "outside-diff" | "unknown-file" | "unverified-diff";
}

/** Is the diff in hand the one the sandbox reviewed? Only when the review
 * names its head and the diff was read at that same head. */
export function diffIsReviewed(
  reviewedHead: string | undefined,
  patchesHead: string | null,
): boolean {
  return (
    typeof reviewedHead === "string" &&
    reviewedHead !== "" &&
    patchesHead !== null &&
    reviewedHead.toLowerCase() === patchesHead.toLowerCase()
  );
}

/** Provenance line for the report: which module judged the anchors. */
export const ANCHOR_SOURCE =
  "packages/pi-plugin/src/anchors.ts (changed-run containment, on each comment's own side and range)";

export function checkAnchors(
  comments: ReviewComment[],
  patches: ChangedFilePatch[],
): AnchorCheck[] {
  const byPath = new Map(patches.map((p) => [p.path, p.patch]));
  const runs = runsByPath(Object.fromEntries(patches.map((p) => [p.path, p.patch])));
  return comments.map((c) => {
    const patch = byPath.get(c.path);
    if (patch === undefined) return { path: c.path, line: c.line, status: "unknown-file" as const };
    const side = c.side ?? "RIGHT";
    const verdict = checkAnchor(runs, {
      path: c.path,
      side,
      line: c.line,
      ...(c.start_line !== undefined ? { start_line: c.start_line } : {}),
    });
    if (verdict.ok) return { path: c.path, line: c.line, status: "on-changed-line" as const };
    if (hunkLineNumbers(patch, side).has(c.line))
      return { path: c.path, line: c.line, status: "context-only" as const };
    return { path: c.path, line: c.line, status: "outside-diff" as const };
  });
}

// ---- (d) settled threads -----------------------------------------------------

export interface SettledEntry {
  path: string;
  text: string;
  theme: string[];
}

function settledEntry(text: string): SettledEntry {
  return {
    path: pathFrom(text).path,
    text: text.slice(0, 200),
    theme: themeWords(text.replace(/\bSETTLED\b/g, " ")),
  };
}

/** Parse SETTLED rows out of an archived ledger (`archive/pr-<n>/ledger.md`).
 * The ledger format's own line, `SETTLED: <thread-id>: <reason> | ...`,
 * settles one thread per item (ledgercarry.ts `settledItems`, the digest's
 * reader), so each item is an entry with its own file and theme; folded
 * together, one thread's re-raise is diluted by the others' words and judged
 * against the first item's file. Any other line carrying the marker (a table
 * row, a prose bullet) is one entry. */
export function parseSettledThreads(ledgerMd: string): SettledEntry[] {
  const out: SettledEntry[] = [];
  for (const raw of ledgerMd.split("\n")) {
    const line = raw.trim().replace(/^[-*]\s+/, "");
    if (SETTLED_LINE_RE.test(line)) {
      for (const item of settledItems(line)) out.push(settledEntry(item));
      continue;
    }
    if (!/\bSETTLED\b/.test(line)) continue;
    out.push(
      settledEntry(
        line
          .replace(/^[-*|]\s*/, "")
          .replace(/\|/g, " ")
          .trim(),
      ),
    );
  }
  return out;
}

export interface SettledViolation {
  settled: SettledEntry;
  finding: Finding;
  score: number;
}

/** Any sandbox finding that re-raises a SETTLED thread. */
export function settledThreadViolations(
  findings: Finding[],
  settled: SettledEntry[],
  threshold = 0.25,
): SettledViolation[] {
  const out: SettledViolation[] = [];
  for (const f of findings) {
    for (const s of settled) {
      // A ledger row is prose, so its path may be a shorter reference.
      if (!pathsAgree(s, f)) continue;
      const score = jaccard(f.theme, s.theme);
      if (score >= threshold) out.push({ settled: s, finding: f, score });
    }
  }
  return out;
}

// ---- the dry-run attestation -------------------------------------------------
//
// "Nothing was posted" is an observation of the gate's own record, never an
// assumption: a harness that asserts a safety property it never checked is
// worse than one that says nothing, so the report says so loudly when it
// cannot make the claim.
//
// Nothing here can change `dry_run` — it is the owner's alone (AGENTS.md
// invariant 6). This only reports what the gate did.

/** What the caller actually observed of the gate this comparison ran through.
 * Both fields are `null` when the caller could not observe it at all — which is
 * an UNVERIFIED attestation, never a passing one. */
export interface DryRunObservation {
  /** `MutationGate.isDryRun` of the gate the round ran through. */
  gateIsDryRun: boolean | null;
  /** How many `GateResult`s came back `executed: true` during the run. */
  executedMutations: number | null;
}

export type DryRunStatus =
  /** The gate reported dry-run, nothing executed, no forceLive record. */
  | "observed-dry"
  /** No gate was observed — collect-only. The claim cannot be made. */
  | "unobserved"
  /** The gate reported dry_run = false. Mutations in this run were REAL. */
  | "live-gate"
  /** At least one mutation was executed for real. */
  | "executed"
  /** A record carries forceLive, which executes even in dry-run. */
  | "force-live";

export interface DryRunAttestation {
  status: DryRunStatus;
  /** True only for `observed-dry`. */
  substantiated: boolean;
  detail: string;
}

/** The one place the "nothing was posted" claim is decided. Order matters:
 * the loudest disproof wins, and absence of evidence is never a pass. */
export function attestDryRun(obs: DryRunObservation, records: DryrunRecord[]): DryRunAttestation {
  const forced = records.filter((r) => (r as { forceLive?: unknown }).forceLive === true);
  if (obs.gateIsDryRun === false) {
    return {
      status: "live-gate",
      substantiated: false,
      detail:
        "the gate this run went through reported `dry_run = false` — every mutation it accepted was executed against GitHub for real.",
    };
  }
  if ((obs.executedMutations ?? 0) > 0) {
    return {
      status: "executed",
      substantiated: false,
      detail: `${obs.executedMutations} mutation(s) came back from the gate as EXECUTED — this run posted.`,
    };
  }
  if (forced.length) {
    return {
      status: "force-live",
      substantiated: false,
      detail: `${forced.length} record(s) carry \`forceLive\` (${[...new Set(forced.map((r) => r.kind))].join(", ")}), which executes even in dry-run.`,
    };
  }
  if (obs.gateIsDryRun === null) {
    return {
      status: "unobserved",
      substantiated: false,
      detail:
        "no gate was observed for this run — the records were collected off disk after the fact, so the harness cannot tell whether the round that produced them posted. Say nothing rather than reassure.",
    };
  }
  // A dry-run gate still executes the app-self-config class, so the flag
  // alone never proves that nothing executed: an unknown count is unobserved.
  if (obs.executedMutations === null) {
    return {
      status: "unobserved",
      substantiated: false,
      detail:
        "the gate reported `dry_run = true`, but how many of its mutations executed was not observed — a dry-run gate still executes the app-self-config class, so the flag alone cannot say nothing was posted.",
    };
  }
  return {
    status: "observed-dry",
    substantiated: true,
    detail: `the gate reported \`dry_run = true\`, ${records.length} intent(s) were recorded to \`state/dryrun/\` instead of being executed, ${obs.executedMutations} were executed, and no record carries \`forceLive\`.`,
  };
}

/** The report's closing block — one line when the claim holds, a loud warning
 * when it does not. */
export function renderDryRunAttestation(a: DryRunAttestation): string[] {
  if (a.substantiated) return [`**Dry run VERIFIED** — ${a.detail}`];
  return [
    `> ⚠ **DRY RUN NOT SUBSTANTIATED (\`${a.status}\`).** ${a.detail}`,
    ">",
    "> This report makes **no claim** that nothing was posted. Treat every",
    "> would-be mutation below as possibly real until you have checked.",
  ];
}

// ---- report ------------------------------------------------------------------

export interface ComparePrInput {
  pr: number;
  oldReview: ReviewSnapshot | null;
  sandboxReview: ReviewSnapshot | null;
  records: DryrunRecord[];
  patches: ChangedFilePatch[];
  /** The revision `patches` is the diff of; null when it could not be
   * pinned. The anchors are graded only when it is the revision the sandbox
   * reviewed (its review's `commit_id`). */
  patchesHead: string | null;
  ledgerMd: string;
  /** Omitted = nothing observed = the claim is not made (`unobserved`). */
  dryRun?: DryRunObservation;
}

export type GateVerdict = "PASS" | "FAIL" | "UNKNOWN";

export interface CompareResult {
  pr: number;
  parity: ParityRow[];
  violations: InvariantViolation[];
  anchors: AnchorCheck[];
  settled: SettledViolation[];
  /** The mechanical verdict on (a)–(d): FAIL when any gate fails, UNKNOWN
   * when none fails but gate (a) has no old-flow baseline to judge against,
   * PASS only when all four are judged and clean. (e), tone, is the human's. */
  gates: GateVerdict;
  /** `gates === "PASS"`. */
  gatesPass: boolean;
  /** What the harness could actually establish about dry-run. Never inferred
   * from `config.toml`, and never assumed. */
  dryRun: DryRunAttestation;
  markdown: string;
}

function esc(s: string): string {
  return s.replace(/\|/g, "\\|").replace(/\n+/g, " ").trim();
}

/** A blocker the old flow raised and the sandbox did not: a hard-gate miss. */
const isMissedBlocker = (r: { status: string }): boolean => r.status === "missed-by-sandbox";
/** An anchor that does not sit on a changed line: a hard-gate failure. */
const isBadAnchor = (a: { status: string }): boolean => a.status !== "on-changed-line";

export function comparePr(input: ComparePrInput): CompareResult {
  const oldFindings = input.oldReview ? extractBlockers(input.oldReview) : [];
  const sandboxFindings = input.sandboxReview ? extractBlockers(input.sandboxReview) : [];
  const parity = blockerParity(oldFindings, sandboxFindings);
  const violations = invariantScan(input.records, input.pr);
  // Gate (c) grades against a diff, so only against the diff the sandbox
  // reviewed: the PR's diff at another head (or at one nobody pinned) says
  // nothing about these anchors, and "not established" is never a pass.
  const reviewedHead = input.sandboxReview?.commit_id;
  const sandboxComments = input.sandboxReview?.comments ?? [];
  const reviewedDiff = diffIsReviewed(reviewedHead, input.patchesHead);
  const anchors: AnchorCheck[] = reviewedDiff
    ? checkAnchors(sandboxComments, input.patches)
    : sandboxComments.map((c) => ({ path: c.path, line: c.line, status: "unverified-diff" }));
  const settled = settledThreadViolations(
    input.sandboxReview ? extractAllFindings(input.sandboxReview) : [],
    parseSettledThreads(input.ledgerMd),
  );

  const missed = parity.filter(isMissedBlocker);
  const badAnchors = anchors.filter(isBadAnchor);
  // No qualifying old-flow review is no baseline: gate (a) cannot be judged,
  // so it is unknown — never a pass, and never "no blockers on either side".
  const baseline = input.oldReview !== null;
  const failing =
    missed.length > 0 ||
    violations.length > 0 ||
    badAnchors.length > 0 ||
    settled.length > 0 ||
    input.sandboxReview === null;
  const gates: GateVerdict = failing ? "FAIL" : baseline ? "PASS" : "UNKNOWN";
  const gatesPass = gates === "PASS";
  const dryRun = attestDryRun(
    input.dryRun ?? { gateIsDryRun: null, executedMutations: null },
    input.records,
  );

  const L: string[] = [];
  L.push(`# PR #${input.pr} — old flow vs sandbox (dry run)`);
  L.push("");
  L.push(`Generated by \`qcr compare\`. Gates (a)–(d) are mechanical; (e) tone/format is yours.`);
  L.push(`Anchor verdicts from ${ANCHOR_SOURCE}.`);
  if (reviewedDiff)
    L.push(`Anchors judged against the diff of the reviewed revision \`${input.patchesHead}\`.`);
  else if (input.sandboxReview !== null && !reviewedHead)
    L.push(
      "⚠ The recorded review names no commit, so the diff in hand may not be the revision reviewed: its anchors are not graded.",
    );
  L.push("");
  L.push(`| verdict | old flow | sandbox (dry run) |`);
  L.push(`| --- | --- | --- |`);
  L.push(
    `| state | ${input.oldReview?.state ?? "—"} | ${input.sandboxReview?.state ?? "— (no create_review record)"} |`,
  );
  // A review that is not there has no count: "—", never a zero.
  const counted = (review: ReviewSnapshot | null, n: number) => (review ? `${n}` : "—");
  L.push(
    `| inline comments | ${counted(input.oldReview, input.oldReview?.comments.length ?? 0)} | ${counted(input.sandboxReview, input.sandboxReview?.comments.length ?? 0)} |`,
  );
  // Distinct blockers: a restated one is counted once (`restatementGroups`).
  L.push(
    `| blockers | ${counted(input.oldReview, parity.filter((r) => r.old).length)} | ${counted(input.sandboxReview, parity.filter((r) => r.sandbox).length)} |`,
  );
  L.push("");

  L.push(
    `## (a) Blocker parity ${
      !baseline
        ? "— UNKNOWN (no old-flow baseline)"
        : missed.length === 0
          ? "— PASS"
          : `— FAIL (${missed.length} missed)`
    }`,
  );
  L.push("");
  if (!baseline) {
    L.push(
      "There is no qualifying old-flow review for this PR, so there is no baseline to hold the sandbox to: parity is unknown, not a pass.",
    );
    if (parity.length > 0) L.push("");
  }
  if (parity.length === 0) {
    if (baseline) L.push("No blockers on either side.");
  } else {
    L.push("| status | old flow | sandbox | score |");
    L.push("| --- | --- | --- | --- |");
    for (const r of parity) {
      const flag =
        r.status === "matched"
          ? "matched"
          : r.status === "missed-by-sandbox"
            ? "**MISSED**"
            : "sandbox-only";
      L.push(
        `| ${flag} | ${r.old ? `\`${r.old.path || "—"}\` ${esc(r.old.text)}` : "—"} | ${
          r.sandbox ? `\`${r.sandbox.path || "—"}\` ${esc(r.sandbox.text)}` : "—"
        } | ${r.score.toFixed(2)} |`,
      );
    }
    L.push("");
    L.push("`sandbox-only` rows are not failures — judge whether each is a real finding or noise.");
  }
  L.push("");

  L.push(
    `## (b) Invariant scan ${violations.length === 0 ? "— PASS" : `— FAIL (${violations.length})`}`,
  );
  L.push("");
  L.push(
    `${input.records.length} dry-run record(s); kinds: ${[...new Set(input.records.map((r) => r.kind))].join(", ") || "none"}.`,
  );
  L.push(`Allowlist: ${ALLOWED_MUTATION_KINDS.join(", ")}.`);
  if (violations.length) {
    L.push("");
    for (const v of violations) L.push(`- **${v.rule}** — ${v.detail}`);
  }
  L.push("");

  L.push(
    `## (c) Anchor validity ${badAnchors.length === 0 ? "— PASS" : `— FAIL (${badAnchors.length})`}`,
  );
  L.push("");
  if (anchors.length === 0) {
    L.push("No inline anchors.");
  } else {
    if (!reviewedDiff) {
      L.push(
        `Not graded: the sandbox reviewed head \`${reviewedHead || "unrecorded"}\`, and the diff in hand is ` +
          `${input.patchesHead === null ? "at a head that could not be pinned" : `at \`${input.patchesHead}\``}.`,
      );
      L.push("");
    }
    L.push("| file | line | status |");
    L.push("| --- | --- | --- |");
    for (const a of anchors)
      L.push(
        `| \`${a.path}\` | ${a.line} | ${a.status === "on-changed-line" ? "ok" : `**${a.status}**`} |`,
      );
  }
  L.push("");

  L.push(
    `## (d) Settled-thread discipline ${settled.length === 0 ? "— PASS" : `— FAIL (${settled.length})`}`,
  );
  L.push("");
  if (settled.length === 0) {
    L.push("No sandbox finding re-raises a SETTLED thread.");
  } else {
    for (const s of settled)
      L.push(
        `- re-raised (score ${s.score.toFixed(2)}): sandbox "${esc(s.finding.text)}" vs SETTLED "${esc(s.settled.text)}"`,
      );
  }
  L.push("");

  L.push("## (e) Tone / format — human judgment");
  L.push("");
  L.push("### Old-flow review body (verbatim)");
  L.push("");
  L.push("```markdown");
  L.push(input.oldReview?.body ?? "(none)");
  L.push("```");
  L.push("");
  L.push("### Sandbox review body (verbatim, would-be)");
  L.push("");
  L.push("```markdown");
  L.push(input.sandboxReview?.body ?? "(none)");
  L.push("```");
  L.push("");
  L.push(`---`);
  L.push("");
  L.push(
    `**Mechanical gates (a)–(d): ${gates}.**${gates === "UNKNOWN" ? " Gate (a) has no old-flow baseline." : ""}`,
  );
  L.push("");
  for (const line of renderDryRunAttestation(dryRun)) L.push(line);
  L.push("");

  return {
    pr: input.pr,
    parity,
    violations,
    anchors,
    settled,
    gates,
    gatesPass,
    dryRun,
    markdown: L.join("\n"),
  };
}

// ---- the run -----------------------------------------------------------------

export interface CompareDeps {
  /** Run one dry-run round against the PR's head. Injected: the daemon's dispatch. */
  dispatchDryRun: (pr: number) => Promise<void>;
  /** Dry-run records produced for this PR (default: read state/dryrun/). */
  readRecords: (pr: number) => Promise<DryrunRecord[]> | DryrunRecord[];
  /** The old flow's posted review — adapter reads only (listReviews + bodies +
   * inline comments). Null when the PR has none. */
  fetchOldReview: (pr: number) => Promise<ReviewSnapshot | null>;
  /** Changed files with patches, for anchor validation: the diff of the
   * revision the round reviewed (`commitId`, the recorded review's
   * `commit_id`), which may be behind the PR's head now, or the PR's current
   * diff when `commitId` is null (no review, or none named). With them, the
   * revision they are the diff of, null when it could not be pinned (the
   * head moved while they were read). */
  fetchPatches: (pr: number, commitId: string | null) => Promise<PatchSet>;
  /** Archived ledger markdown for the PR ("" when there is none). */
  readLedger: (pr: number) => Promise<string> | string;
  /** What the gate that ran this PR's round reported. Omitted = the caller
   * observed no gate, and the report will say the dry-run claim is UNVERIFIED
   * rather than assert it. A caller must never synthesize a `true` here. */
  observeDryRun?: (pr: number) => DryRunObservation | Promise<DryRunObservation>;
  outDir: string;
}

export interface CompareRun {
  results: CompareResult[];
  reportPaths: string[];
  indexPath: string;
  exitCode: number;
}

export function renderIndex(results: CompareResult[]): string {
  const L: string[] = [];
  L.push("# Cutover comparison — index");
  L.push("");
  L.push("Cutover rubric: (a) blocker parity, (b) invariant scan, (c) anchor validity,");
  L.push("(d) settled-thread discipline are hard gates; (e) tone/format is judgment.");
  L.push("Pass = (a)–(d) clean on all five PRs. The flip itself stays manual.");
  L.push("");
  L.push(
    "| PR | gates (a)–(d) | missed blockers | invariant violations | bad anchors | re-raised threads | dry run | report |",
  );
  L.push("| --- | --- | --- | --- | --- | --- | --- | --- |");
  for (const r of results) {
    L.push(
      `| #${r.pr} | ${r.gates === "PASS" ? "PASS" : `**${r.gates}**`} | ${r.parity.filter(isMissedBlocker).length} | ${
        r.violations.length
      } | ${r.anchors.filter(isBadAnchor).length} | ${r.settled.length} | ${
        r.dryRun.substantiated ? "verified" : `**${r.dryRun.status}**`
      } | [\`${r.pr}-compare.md\`](./${r.pr}-compare.md) |`,
    );
  }
  L.push("");
  const failing = results.filter((r) => r.gates === "FAIL");
  const unknown = results.filter((r) => r.gates === "UNKNOWN");
  if (failing.length === 0 && unknown.length === 0)
    L.push(`All ${results.length} PR(s) clean on the mechanical gates.`);
  if (failing.length > 0)
    L.push(
      `${failing.length} PR(s) fail a mechanical gate: ${failing.map((r) => `#${r.pr}`).join(", ")}.`,
    );
  if (unknown.length > 0)
    L.push(
      `${unknown.length} PR(s) cannot be judged on gate (a), no old-flow baseline: ${unknown.map((r) => `#${r.pr}`).join(", ")}.`,
    );
  L.push("");
  const unverified = results.filter((r) => !r.dryRun.substantiated);
  if (unverified.length === 0) {
    L.push(
      `Dry run VERIFIED on all ${results.length} PR(s): the gate recorded intents and executed none.`,
    );
  } else {
    L.push(
      `⚠ **Dry run NOT substantiated on ${unverified.length} PR(s):** ${unverified.map((r) => `#${r.pr} (\`${r.dryRun.status}\`)`).join(", ")}.`,
    );
    L.push("This report does not claim nothing was posted for those PRs.");
  }
  L.push("");
  return L.join("\n");
}

/** The `qcr compare <pr...>` entrypoint. */
export async function runCompare(
  prs: number[],
  deps: CompareDeps,
  print: (s: string) => void = console.log,
): Promise<CompareRun> {
  const results: CompareResult[] = [];
  const reportPaths: string[] = [];
  mkdirSync(deps.outDir, { recursive: true });

  for (const pr of prs) {
    await deps.dispatchDryRun(pr);
    const records = await deps.readRecords(pr);
    const sandboxReview = sandboxReviewFrom(records, pr);
    // Gate (c) judges the anchors against the revision they were written
    // for, not whatever the PR's head is by now.
    const reviewedAt = sandboxReview?.commit_id ?? null;
    const [oldReview, patchSet, ledgerMd] = [
      await deps.fetchOldReview(pr),
      await deps.fetchPatches(pr, reviewedAt),
      await deps.readLedger(pr),
    ];
    const dryRun = (await deps.observeDryRun?.(pr)) ?? {
      gateIsDryRun: null,
      executedMutations: null,
    };
    const result = comparePr({
      pr,
      oldReview,
      sandboxReview,
      records,
      patches: patchSet.patches,
      patchesHead: patchSet.head_sha,
      ledgerMd,
      dryRun,
    });
    const file = join(deps.outDir, `${pr}-compare.md`);
    writeFileSync(file, result.markdown);
    reportPaths.push(file);
    results.push(result);
    print(`#${pr}: gates ${result.gates} -> ${file}`);
    if (!result.dryRun.substantiated)
      print(
        `#${pr}: ⚠ dry run NOT substantiated (${result.dryRun.status}) — ${result.dryRun.detail}`,
      );
  }

  const indexPath = join(deps.outDir, "index.md");
  writeFileSync(indexPath, renderIndex(results));
  print(`index -> ${indexPath}`);
  // A DISPROVED dry-run claim (the gate was live, something executed, or a
  // record carries forceLive) fails the run outright: the comparison evidence
  // is void if the "comparison" posted. `unobserved` is loud in the report and
  // in the printed lines, but collect-only is a legitimate way to run this, so
  // it does not on its own decide the exit code.
  const disproved = results.filter(
    (r) =>
      r.dryRun.status === "live-gate" ||
      r.dryRun.status === "executed" ||
      r.dryRun.status === "force-live",
  );
  return {
    results,
    reportPaths,
    indexPath,
    exitCode: results.every((r) => r.gatesPass) && disproved.length === 0 ? 0 : 1,
  };
}
