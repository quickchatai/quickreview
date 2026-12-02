// The profile's posting policy — `[posting]` in profile.toml.
//
// What a review POSTS is a separate question from what it FINDS. The lenses,
// the validator, the blocker bar, the reachability gate, red-CI, NIT SCOPE and
// the validator's doubt-not-kill mark decide what is TRUE and how severe; this
// section decides only how much of the survivors reaches the PR, for a repo
// (or a benchmark) that wants a handful of comments per PR rather than every
// true one:
//
//   [posting]
//   max_comments = 4          # findings posted per round; 0 = no cap (default)
//   nits = "off"              # post (default) | off
//   questions = "blocking"    # post (default) | blocking (P0–P2 only) | off
//   repeat_sites = false      # true (default): a finding may post at each site
//   body = "verdict"          # full (default) | verdict (verdict line + one sentence)
//   comment_style = "concise" # full (default) | concise (one claim, ≤3 sentences)
//   security_max = 8          # security findings' own slots; 0 = none (default)
//   scope = "security"        # all (default) | security (only security findings post)
//                             # | state (only state-machine findings post)
//
// Inherited through `extends` like every scalar (per key, the nearest profile
// that sets it wins — packages/pi-plugin/src/profiles.ts `loadProfilePosting`) and overlaid on the
// config as `cfg.posting` by `applyProfilePosting`. Absent or all-default ⇒
// NOTHING changes: no round-order note, no addendum, no enforcement — pinned
// byte for byte by tests/posting-default-identity.test.ts.
//
// Three places carry it, and the third is what makes it a policy rather than
// a hope:
//   1. the round order — a POSTING POLICY note before step 6
//      (`renderPostingPolicyNote`, `{{posting_policy_note}}`);
//   2. the validator — a generated addendum (`postingPolicyAddenda`, composed
//      through the addendum registry like the lens-ceiling ones, rule 6) that
//      has it SELECT what posts by a senior reviewer's judgement and mark the
//      rest `withheld`;
//   3. mechanically after the session — `selectPosted`, applied by
//      packages/pi-plugin/src/reviewrender.ts `applyPostingPolicyToRecord` and the benchmark export
//      (src/bench/benchposting.ts), so a session that over-posts is still cut.
//      What it cuts is recorded `withheld` with a word, never dropped silently.
//
// Three invariants no setting moves: a `[blocker]` is NEVER withheld by a
// budget or a tag rule (the blocker bar does not move — a budget is filled
// around the blockers, never out of them; the one rule that withholds a
// blocker is `scope = "security"`, which withholds a NON-security one: out of
// scope is not over budget, and a security-only review posts nothing
// else), nothing a policy withholds is deleted from the findings record, and
// a partial exploit chain (secevidence.ts `isPartialChain`) is never posted
// from the findings record,
// under any policy or none — it is a doubt the session should not have
// posted, so every render of the record and the bench's policing of a
// hand-written case (src/bench/benchposting.ts `benchPolicyToEnforce`)
// withhold it with the word `partial-chain`. A review the session writes by
// hand in production (`[review] render_outputs = false`) is held to this by
// the round prompt alone, and a partial chain it posts is counted after the
// fact (findingsrecord.ts `security_outcome_mismatch`).
//
// `scope = "state"` is the same rule for the state-machine family: every
// finding that is not a state-machine finding (severity.ts `isStateFinding`)
// is withheld (`state-scope`), a blocker included.
//
// The security keys. `scope = "security"` withholds every non-security
// finding (`security-scope`), a blocker included. `security_max = N` (> 0) gives security
// findings (severity.ts `isSecurityFinding`) a channel of their own: they
// skip the questions rules (`questions-off`, `question-not-blocking`), fill
// up to N slots of their own — counted apart from `max_comments`, never
// against it — and over N are `over-budget`. Their own channel is filled
// without competing with anything, which is what "ranked first among the
// non-blockers" comes to; at `security_max = 0` they share the budget and
// rank exactly as before.
import { VALIDATE_PASS, type PassAddendum } from "./include.js";
import { severityRank } from "./severityrank.js";
import { stripSanctionedTags } from "./severity.js";

export type NitsPolicy = "post" | "off";
export type QuestionsPolicy = "post" | "blocking" | "off";
export type BodyPolicy = "full" | "verdict";
export type CommentStyle = "full" | "concise";
export type PostingScope = "all" | "security" | "state";

export interface PostingPolicy {
  /** Findings posted per round (inline + body together, one root cause
   * counted once); 0 = no cap. */
  max_comments: number;
  nits: NitsPolicy;
  questions: QuestionsPolicy;
  /** false ⇒ one finding posts once, at its best site. */
  repeat_sites: boolean;
  body: BodyPolicy;
  comment_style: CommentStyle;
  /** Security findings' own posting slots, outside `max_comments`; 0 = no
   * separate channel (security findings share the budget). Absent = 0
   * (`postingSecurityMax`), so a policy written before the key still reads
   * as it did. */
  security_max?: number;
  /** `security`: only security findings post, the rest are withheld (a
   * security-only profile sets it); `all`: everything may post. Absent =
   * `all` (`postingScope`). */
  scope?: PostingScope;
}

/** Today's behaviour, key for key. */
export const DEFAULT_POSTING_POLICY: Readonly<PostingPolicy> = Object.freeze({
  max_comments: 0,
  nits: "post",
  questions: "post",
  repeat_sites: true,
  body: "full",
  comment_style: "full",
});

/** The keys every resolved policy carries. */
const BASE_POSTING_KEYS = [
  "max_comments",
  "nits",
  "questions",
  "repeat_sites",
  "body",
  "comment_style",
] as const;

export const POSTING_KEYS = [...BASE_POSTING_KEYS, "security_max", "scope"] as const;

/** A policy's security slots: `security_max`, absent = 0. */
export function postingSecurityMax(p: PostingPolicy | undefined): number {
  return p?.security_max ?? 0;
}

/** A policy's scope: `scope`, absent = `all`. */
export function postingScope(p: PostingPolicy | undefined): PostingScope {
  return p?.scope ?? "all";
}

/** A budget is a handful of comments, not a second inline cap (GitHub's is 50). */
export const MAX_COMMENTS_LIMIT = 50;

/** The words a policy without security keys withholds with — what the
 * validator is told it may write (`withholdWordsFor`). */
const BASE_WITHHOLD_WORDS = [
  "over-budget",
  "nits-off",
  "questions-off",
  "question-not-blocking",
  "repeat-site",
] as const;

/** The words a withheld finding carries in the findings record: the base
 * five, `state-scope` (the same for `scope = "state"`), `security-scope` (a non-security finding under `scope =
 * "security"`) and `partial-chain` (a partial exploit chain, never posted). */
export const WITHHOLD_WORDS = [
  ...BASE_WITHHOLD_WORDS,
  "security-scope",
  "state-scope",
  "partial-chain",
] as const;
export type WithholdWord = (typeof WITHHOLD_WORDS)[number];

/** The withhold words the validator may write under a policy: the base five,
 * plus `security-scope` when the policy scopes posting to security. A
 * `partial-chain` is the validator's DOUBTED word, never a withhold it
 * chooses, so it is never listed. */
export function withholdWordsFor(p: PostingPolicy): readonly WithholdWord[] {
  const scope = postingScope(p);
  return scope === "all" ? BASE_WITHHOLD_WORDS : [...BASE_WITHHOLD_WORDS, SCOPE_WORD[scope]];
}

/** The word a finding outside a one-family scope is withheld with. */
const SCOPE_WORD: Record<Exclude<PostingScope, "all">, "security-scope" | "state-scope"> = {
  security: "security-scope",
  state: "state-scope",
};

/** Ids the compiled posting addenda take — a profile pack may not claim them. */
export const POSTING_ADDENDUM_IDS = ["posting-policy-validate"] as const;

function oneOf<T extends string>(
  at: string,
  key: string,
  value: unknown,
  allowed: readonly T[],
): T {
  if (typeof value === "string" && (allowed as readonly string[]).includes(value))
    return value as T;
  throw new Error(
    `${at} ${key} must be one of ${allowed.map((a) => `"${a}"`).join(", ")} (got ${JSON.stringify(value)})`,
  );
}

/**
 * Parse one profile's `[posting]` table. `where` names the file in every
 * error. Anything malformed throws — an unknown key, a wrong type, a value out
 * of range: a profile that asks for a policy this cannot honour fails the boot,
 * never reviews as if it had.
 */
export function parsePostingTable(where: string, raw: unknown): Partial<PostingPolicy> {
  const at = `${where} [posting]`;
  if (typeof raw !== "object" || raw === null || Array.isArray(raw))
    throw new Error(`${at} must be a table`);
  const out: Partial<PostingPolicy> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    switch (key) {
      case "max_comments":
        if (
          typeof value !== "number" ||
          !Number.isInteger(value) ||
          value < 0 ||
          value > MAX_COMMENTS_LIMIT
        )
          throw new Error(
            `${at} max_comments must be a whole number from 0 (no cap) to ${MAX_COMMENTS_LIMIT} (got ${JSON.stringify(value)})`,
          );
        out.max_comments = value;
        break;
      case "nits":
        out.nits = oneOf(at, key, value, ["post", "off"] as const);
        break;
      case "questions":
        out.questions = oneOf(at, key, value, ["post", "blocking", "off"] as const);
        break;
      case "repeat_sites":
        if (typeof value !== "boolean")
          throw new Error(
            `${at} repeat_sites must be true or false (got ${JSON.stringify(value)})`,
          );
        out.repeat_sites = value;
        break;
      case "body":
        out.body = oneOf(at, key, value, ["full", "verdict"] as const);
        break;
      case "comment_style":
        out.comment_style = oneOf(at, key, value, ["full", "concise"] as const);
        break;
      case "security_max":
        if (
          typeof value !== "number" ||
          !Number.isInteger(value) ||
          value < 0 ||
          value > MAX_COMMENTS_LIMIT
        )
          throw new Error(
            `${at} security_max must be a whole number from 0 (no separate channel) to ${MAX_COMMENTS_LIMIT} (got ${JSON.stringify(value)})`,
          );
        out.security_max = value;
        break;
      case "scope":
        out.scope = oneOf(at, key, value, ["all", "security", "state"] as const);
        break;
      default:
        throw new Error(`${at} unknown key "${key}" — allowed: ${POSTING_KEYS.join(", ")}`);
    }
  }
  return out;
}

/** The whole policy: the keys a chain set, over the shipped defaults. */
export function resolvePostingPolicy(partial: Partial<PostingPolicy>): PostingPolicy {
  return { ...DEFAULT_POSTING_POLICY, ...partial };
}

/** True when the policy changes nothing — absent counts as default. */
export function isDefaultPosting(p: PostingPolicy | undefined): boolean {
  if (p === undefined) return true;
  return (
    BASE_POSTING_KEYS.every((k) => p[k] === DEFAULT_POSTING_POLICY[k]) &&
    postingSecurityMax(p) === 0 &&
    postingScope(p) === "all"
  );
}

/** The config with the profile's posting policy overlaid. An all-default
 * policy is NOT attached, so a default build carries no `posting` key at all. */
export function applyProfilePosting<C extends { posting?: PostingPolicy }>(
  cfg: C,
  partial: Partial<PostingPolicy>,
): C {
  const policy = resolvePostingPolicy(partial);
  if (isDefaultPosting(policy)) {
    const { posting: _drop, ...rest } = cfg;
    return rest as C;
  }
  return { ...cfg, posting: policy };
}

// ---- the round order --------------------------------------------------------

function policyLines(p: PostingPolicy, who: "session" | "validator"): string[] {
  const L: string[] = [];
  if (p.max_comments > 0)
    if (p.max_comments > 0) {
      L.push(
        `- **Budget: at most ${p.max_comments} posted finding${p.max_comments === 1 ? "" : "s"} this round** — inline comments and findings posted in the body counted together. Every surviving \`[blocker]\` posts whatever the budget (the blocker bar never moves; a budget is filled around the blockers, never out of them). Fill the rest by what a senior reviewer would insist on before merge: real bugs first — wrong behaviour, crashes, data loss, security, races — then the risks most likely to bite, then everything else.${who === "session" ? " `pass-validate` makes that selection in step 4 (its SELECTED/WITHHELD blocks); post what it selected." : ""}`,
      );
      // The budget counts root causes, not sites, and ties go to the defect on
      // a changed line.
      L.push(
        '- **One root cause, one comment — merge BEFORE you count.** Survivors that are the same defect at several sites — the same wrong assumption, the same missing guard, the same mistaken call repeated across functions or files — are ONE finding: post it once, at the site where the cause is clearest (the changed line that introduces it), and name the other sites in its text ("also at `path:line`, `path:line`"). It counts once against the budget. Distinct defects that merely sit near each other stay separate.',
      );
      L.push(
        "- **Within one severity, the changed line first.** Between two survivors of the same tag and severity, rank a defect on a line this PR changed — a wrong operator, a wrong variable, a missing check in the new code — above a consequence it has in code the PR did not touch.",
      );
    }
  if (p.nits === "off")
    L.push(
      "- **Nits: off.** No `[nit]` is posted. A surviving nit is recorded `withheld` (word `nits-off`).",
    );
  if (p.questions === "off")
    L.push(
      "- **Questions: off.** No `[question]` is posted. A surviving question is recorded `withheld` (word `questions-off`).",
    );
  if (p.questions === "blocking")
    L.push(
      "- **Questions: blocking only.** A `[question]` posts only when its severity is `P0`–`P2` — a likely defect the reachability gate turned into a question. A `P3` question is recorded `withheld` (word `question-not-blocking`). The reachability gate itself is unchanged.",
    );
  if (!p.repeat_sites)
    L.push(
      '- **One site per finding.** A finding that applies at several places posts ONCE, at its single best anchor; name the other sites in its text ("also at `path:line`"). Extra sites are recorded `withheld` (word `repeat-site`).',
    );
  if (p.body === "verdict")
    L.push(
      "- **Body: verdict only.** The review body is the verdict line and ONE plain sentence — no opening paragraph, no lenses line, no Blockers/Nits/Questions sections, no `<details>`. A selected finding with no valid inline anchor is the one exception: it goes in as a single bullet line `` - `path:line` — <title> ``.",
    );
  if (p.comment_style === "concise")
    L.push(
      "- **Concise comments.** Each posted comment is ONE claim: the tag-and-title line, then at most three sentences — what goes wrong, where, and under what condition — then the metadata tail. No scenario essays, no restated mechanism, no menu of fixes. A precise sentence satisfies the blocker self-sufficiency rule.",
    );
  if (postingScope(p) === "security")
    L.push(
      `- **Security findings only.** Only a security finding posts — one raised by a \`pass-sec-*\` lens or \`pass-security\`, or whose \`kind:\` begins \`security\` or \`exploit-chain\`. Every other survivor is recorded \`withheld\` (word \`security-scope\`), a \`[blocker]\` included: this review posts nothing that is not a security finding. A survivor that is a security defect although its lens says nothing of security is recorded with a \`kind:\` of \`security\` (or \`security:<class>\`), so it posts.`,
    );
  if (postingScope(p) === "state")
    L.push(
      `- **State-machine findings only.** Only a state-machine finding posts — one raised by a \`pass-sm-*\` lens, or whose \`kind:\` begins \`state-machine\`. Every other survivor is recorded \`withheld\` (word \`state-scope\`), a \`[blocker]\` included: this review posts nothing that is not a state-machine finding. A survivor that is a state-machine defect although its lens is not a \`pass-sm-*\` lens is recorded with a \`kind:\` of \`state-machine\` (or \`state-machine:<class>\`), so it posts.`,
    );
  const securityMax = postingSecurityMax(p);
  if (securityMax > 0)
    L.push(
      `- **Security findings have their own ${securityMax} slot${securityMax === 1 ? "" : "s"}.** A security finding posts in its own budget, counted apart from any other budget above and never against it, and the questions rules above do not apply to it: a security question posts at any severity. Fill those slots blockers first, then by severity; a security finding beyond them is recorded \`withheld\` (word \`over-budget\`).`,
    );
  return L;
}

/**
 * The POSTING POLICY note, rendered into `{{posting_policy_note}}` just before
 * step 6. "" for an absent or all-default policy, so a default round order is
 * byte-identical.
 */
export function renderPostingPolicyNote(p: PostingPolicy | undefined): string {
  if (p === undefined || isDefaultPosting(p)) return "";
  return [
    "",
    "",
    "**POSTING POLICY — this repo's profile (`[posting]`).** What is true and how severe is decided above, unchanged; this policy decides only how much of it is POSTED. It binds steps 6 and 7:",
    "",
    ...policyLines(p, "session"),
    '- **Nothing is lost.** Every survivor you do not post goes in the findings record with `"disposition": "withheld"`, its word, and the reason — kept, never deleted. The policy is also applied mechanically after you, so an over-budget review is cut lowest-ranked first and the cut is recorded the same way.',
  ].join("\n");
}

// ---- the validator ------------------------------------------------------------

/**
 * The addendum the policy compiles into for `pass-validate` — composed through
 * the addendum registry after the profile's own pack and its lens-ceiling
 * addenda (rule 6: the seed stays frozen). [] for an absent or all-default
 * policy.
 */
export function postingPolicyAddenda(p: PostingPolicy | undefined): PassAddendum[] {
  if (p === undefined || isDefaultPosting(p)) return [];
  const text = [
    "",
    "## Posting policy: select what posts (this repo's profile)",
    "This repo's profile limits what one review POSTS. It changes nothing in your audit: re-derive, kill, doubt, demote and cap exactly as above, and the blocker bar, the reachability gate and every severity stay where they are. Only AFTER the audit, apply this to the SURVIVORS:",
    "",
    ...policyLines(p, "validator"),
    "",
    "Output two blocks after your survivors, in addition to KILLED (and DOUBTED):",
    "",
    "```",
    "SELECTED",
    "- <lens> <path:line> — <one line: why a senior reviewer would insist on it>",
    "WITHHELD",
    "- <lens> <path:line> — <word> — <one-line reason>",
    "```",
    "",
    `SELECTED is the survivors to post, most important first. WITHHELD is every other survivor with its word (${withholdWordsFor(
      p,
    )
      .map((w) => `\`${w}\``)
      .join(
        ", ",
      )}): the session records each one in the findings record as \`withheld\` — never posted, never deleted. Withholding is not a kill: do not move a withheld finding's severity or confidence, and never withhold a \`[blocker]\`${
      postingScope(p) === "security"
        ? " but a non-security one (word `security-scope`)"
        : postingScope(p) === "state"
          ? " but one that is not a state-machine finding (word `state-scope`)"
          : ""
    }.`,
    ...(p.comment_style === "concise"
      ? [
          "",
          "For every SELECTED survivor, write its finding text as the posted comment should read: one claim, at most three sentences — what goes wrong, where, and the condition.",
        ]
      : []),
    "",
  ].join("\n");
  return [{ id: POSTING_ADDENDUM_IDS[0], scope: [VALIDATE_PASS], text }];
}

// ---- mechanical enforcement ---------------------------------------------------

/** The posting class of one posted item. `check` is the marker-led human
 * items (`[check this]`, `[ask your human]`, `[deferred]`) and anything
 * untagged. */
export type PolicyClass = "blocker" | "question" | "nit" | "check";

/** What the enforcement needs to know about one posted item. */
export interface PolicyView {
  cls: PolicyClass;
  /** `P0`…`P3` / `nit`, or null when unknown. */
  severity: string | null;
  /** The finding's identity across sites: its title, normalised. Two items
   * with one key are the same finding at two sites. */
  key: string;
  /** Does the item sit on a line this PR changed? `undefined` when the diff
   * is not known. Within one class and severity the budget prefers a changed
   * line, then unknown, then unchanged code. */
  changedLine?: boolean;
  /** Is it a security finding (severity.ts `isSecurityFinding`)? Absent =
   * no: it posts under `scope = "all"` and shares the one budget. */
  security?: boolean;
  /** Is it a state-machine finding (severity.ts `isStateFinding`)? Absent =
   * no: under `scope = "state"` it is withheld. */
  stateMachine?: boolean;
  /** Is it a partial exploit chain (secevidence.ts `isPartialChain`)? One is
   * never posted, under any policy. */
  partialChain?: boolean;
}

const changedRank = (c: boolean | undefined): number => (c === true ? 0 : c === undefined ? 1 : 2);

const CLASS_RANK: Record<PolicyClass, number> = { blocker: 0, question: 1, check: 2, nit: 3 };
function sevRank(s: string | null): number {
  return severityRank(s) ?? 5;
}

/** Normalise a finding title into a repeat-site key: no tags, no markers, no
 * code spans' backticks, lowercase, collapsed whitespace. */
export function siteKey(title: string): string {
  return stripSanctionedTags(title).replace(/`/g, "").replace(/\s+/g, " ").trim().toLowerCase();
}

export interface Selection<T> {
  kept: T[];
  withheld: Array<{ item: T; word: WithholdWord }>;
}

/**
 * `[review] quiet` at posting time — the mechanical backstop under the quiet
 * addenda and the round's QUIET note: the word a quiet review withholds an
 * item with, or null when it posts. A `[nit]` is `nits-off`; a question whose
 * recorded severity is below `P2` is `question-not-blocking`. Never withheld:
 * a blocker, a `[check this]` (or any other marker item, class `check`), a
 * question at `P0`–`P2` or of unknown severity (it cannot be shown below the
 * bar), and a security question (the security demotion and the security
 * fold keep a security suspicion as a question at its own severity). Quiet is
 * not a `[posting]` policy: `cfg.posting` is untouched, so no posting note or
 * validator addendum renders because of it.
 */
export function quietWithholdWord(v: PolicyView): WithholdWord | null {
  if (v.cls === "nit") return "nits-off";
  if (v.cls !== "question" || v.security === true) return null;
  // A severity off the P0..nit scale reads as unknown: it cannot be shown
  // below P2, so the question is kept.
  const rank = severityRank(v.severity);
  if (rank !== undefined && rank > 2) return "question-not-blocking";
  return null;
}

/** What the posting step reads besides the `[posting]` policy. */
export interface SelectOptions {
  /** `[review] quiet`: withhold what `quietWithholdWord` names, under any
   * policy or none. */
  quiet?: boolean;
}

/**
 * Apply the policy to the items a round would post, in the order they would
 * post. Deterministic and order-preserving for what it keeps:
 *   0. a partial exploit chain is withheld (`partial-chain`) under ANY policy,
 *      the default included — the one rule that runs with no policy — and,
 *      under `opts.quiet`, what `quietWithholdWord` names, likewise under any
 *      policy;
 *   1. scope and tag rules — `scope = security` (`security-scope`, a
 *      non-security blocker included), `scope = state` (`state-scope`, the
 *      same for the state-machine family), `nits = off`,
 *      `questions = off | blocking` (a question of unknown severity is kept:
 *      it cannot be shown non-blocking; a security item is exempt from both
 *      question rules while `security_max > 0`);
 *   2. repeat sites — of the items sharing a key, only the strongest (class,
 *      then severity, then the first posted) is kept; the rest are withheld;
 *   3. the budget — blockers always kept; the remaining slots go to the rest
 *      ranked by class (question, then marker items, then nits), then
 *      severity, then a changed line before an unknown one before unchanged
 *      code (`changedLine`), then the order the session posted them in (its
 *      own ranking). A slot is a root cause: the sites sharing a key (kept
 *      under `repeat_sites = true`) post on one slot. With `security_max > 0`
 *      the security items are budgeted the same way in a channel of their
 *      own, `security_max` slots, and never count toward `max_comments`.
 * A blocker is never withheld by any rule but a repeat site of itself, being
 * out of a security or state-machine scope — or being a partial chain, which is a doubt and
 * not a survivor at all.
 */
export function selectPosted<T>(
  items: readonly T[],
  view: (t: T) => PolicyView,
  p: PostingPolicy | undefined,
  opts: SelectOptions = {},
): Selection<T> {
  const withheld: Selection<T>["withheld"] = [];
  const viewed: Array<{ item: T; v: PolicyView; i: number }> = [];
  items.forEach((item, i) => {
    const v = view(item);
    if (v.partialChain === true) return void withheld.push({ item, word: "partial-chain" });
    const quiet = opts.quiet === true ? quietWithholdWord(v) : null;
    if (quiet !== null) return void withheld.push({ item, word: quiet });
    viewed.push({ item, v, i });
  });
  if (p === undefined || isDefaultPosting(p)) return { kept: viewed.map((e) => e.item), withheld };
  const securityMax = postingSecurityMax(p);
  const ownChannel = (v: PolicyView): boolean => securityMax > 0 && v.security === true;
  const pass1: typeof viewed = [];
  for (const e of viewed) {
    const { item, v } = e;
    if (postingScope(p) === "security" && v.security !== true) {
      withheld.push({ item, word: "security-scope" });
      continue;
    }
    if (postingScope(p) === "state" && v.stateMachine !== true) {
      withheld.push({ item, word: "state-scope" });
      continue;
    }
    if (v.cls === "nit" && p.nits === "off") {
      withheld.push({ item, word: "nits-off" });
      continue;
    }
    if (v.cls === "question" && p.questions === "off" && !ownChannel(v)) {
      withheld.push({ item, word: "questions-off" });
      continue;
    }
    if (
      v.cls === "question" &&
      p.questions === "blocking" &&
      !ownChannel(v) &&
      v.severity !== null &&
      sevRank(v.severity) > 2
    ) {
      withheld.push({ item, word: "question-not-blocking" });
      continue;
    }
    pass1.push(e);
  }
  const pass2: typeof pass1 = [];
  if (!p.repeat_sites) {
    // The site that posts is the finding's strongest occurrence — by class,
    // then severity, then a changed line, then the session's order — so a blocker is never
    // withheld behind a weaker site of itself.
    const best = new Map<string, (typeof pass1)[number]>();
    for (const e of pass1) {
      if (e.v.key === "") continue;
      const b = best.get(e.v.key);
      if (
        b === undefined ||
        (CLASS_RANK[e.v.cls] - CLASS_RANK[b.v.cls] ||
          sevRank(e.v.severity) - sevRank(b.v.severity) ||
          changedRank(e.v.changedLine) - changedRank(b.v.changedLine)) < 0
      )
        best.set(e.v.key, e);
    }
    for (const e of pass1) {
      if (e.v.key !== "" && best.get(e.v.key) !== e) {
        withheld.push({ item: e.item, word: "repeat-site" });
        continue;
      }
      pass2.push(e);
    }
  } else pass2.push(...pass1);
  const chosen = new Set<number>();
  const budget = (entries: typeof pass2, cap: number): void => {
    if (cap <= 0) {
      for (const e of entries) chosen.add(e.i);
      return;
    }
    const blockers = entries.filter((e) => e.v.cls === "blocker");
    const rest = entries
      .filter((e) => e.v.cls !== "blocker")
      .sort(
        (a, b) =>
          CLASS_RANK[a.v.cls] - CLASS_RANK[b.v.cls] ||
          sevRank(a.v.severity) - sevRank(b.v.severity) ||
          changedRank(a.v.changedLine) - changedRank(b.v.changedLine) ||
          a.i - b.i,
      );
    // The budget counts ROOT CAUSES: under `repeat_sites = true` every site
    // of a finding (one key) posts on the slot its first site took.
    const slotted = new Set<string>();
    let used = 0;
    const hasSlot = (e: (typeof pass2)[number]): boolean => e.v.key !== "" && slotted.has(e.v.key);
    const take = (e: (typeof pass2)[number]): void => {
      if (hasSlot(e)) return;
      if (e.v.key !== "") slotted.add(e.v.key);
      used += 1;
    };
    for (const e of [...blockers, ...rest]) {
      if (e.v.cls === "blocker" || hasSlot(e) || used < cap) {
        take(e);
        chosen.add(e.i);
      } else withheld.push({ item: e.item, word: "over-budget" });
    }
  };
  // Security findings in their own channel never count toward
  // `max_comments`: the two budgets are filled apart.
  budget(
    pass2.filter((e) => ownChannel(e.v)),
    securityMax,
  );
  budget(
    pass2.filter((e) => !ownChannel(e.v)),
    p.max_comments,
  );
  return { kept: pass2.filter((e) => chosen.has(e.i)).map((e) => e.item), withheld };
}

/** The first sentence of a paragraph of plain prose ("" when there is none). */
export function firstSentence(text: string): string {
  const flat = text.replace(/\s+/g, " ").trim();
  if (flat === "") return "";
  const m = /^(.+?[.!?])(\s|$)/.exec(flat);
  return (m ? m[1] : flat) as string;
}

export interface VerdictCounts {
  blocker: number;
  nit: number;
  question: number;
}

/** `**Verdict: <label>** — 2 blockers, 1 question.` over what actually posts. */
export function verdictLineFor(label: string, counts: VerdictCounts): string {
  const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? "" : "s"}`;
  const parts: string[] = [];
  if (counts.blocker) parts.push(plural(counts.blocker, "blocker"));
  if (counts.nit) parts.push(plural(counts.nit, "nit"));
  if (counts.question) parts.push(plural(counts.question, "question"));
  return `**Verdict: ${label}** — ${parts.length ? parts.join(", ") : "no findings"}.`;
}
