// The single GitHub mutation gate. Every write to GitHub — REST, GraphQL or
// git push — is described as a MutationIntent and passed through execute().
// In dry-run (config.dry_run) the intent is written to state/dryrun/ instead
// of being executed. There is deliberately no review-dismissal intent kind:
// the never-dismiss invariant is structural (AGENTS.md invariant 2).
//
// A git push is gated too: a git intent carries a `GitPerformer` (see below)
// and the gate, not the call site, decides whether it runs.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CiState } from "./cigate.js";
import type { GitHubFailure } from "./githubcore.js";
import { postingMarker } from "./postingkey.js";

export type MutationKind =
  | "add_label"
  | "remove_label"
  | "delete_team_review_request"
  // Reviewer nomination, the optional escalation feature's second delivery
  // shape (the never-hand-to-a-human rule). It is an ordinary kind and nothing about it
  // is special-cased: fully
  // gated, suppressed in dry-run like everything else, never `forceLive`,
  // never in APP_SELF_CONFIG_KINDS. It is reachable only from
  // `src/escalation.ts`, only when `[escalation] enabled = true` (off by
  // default) and only towards a login the operator listed in
  // `[escalation] targets`. It never defers, replaces or withholds a verdict:
  // the review is decided and posted on the merits first, and the request is
  // additive notification beside it.
  | "request_reviewer"
  | "create_review"
  | "create_review_comment_reply"
  | "create_issue_comment"
  // Resolve only a bot-owned inline thread after the adapter verifies both
  // the PR and root author. This never dismisses or changes a review verdict.
  | "resolve_own_review_thread"
  | "create_issue"
  | "create_pull"
  | "push_branch"
  // Post-review cleanup: the bot superseding ITS OWN stale non-APPROVED
  // review after posting a new one. No adapter method and no caller exist
  // today, so nothing is superseded; one that is added must enforce the
  // owner+state guards in the adapter (AGENTS.md invariant 2) — dismissing an
  // approval or another identity's review stays impossible.
  | "supersede_own_review"
  // App-self-config class (AGENTS.md invariant 6): re-point the GitHub App's OWN
  // webhook URL
  // (JWT-authed PATCH /app/hook/config). Touches only the App's own
  // configuration — never the reviewed repo. See APP_SELF_CONFIG_KINDS.
  | "update_own_webhook_url";

/**
 * The same set at RUNTIME. The union above is erased at compile time, so on
 * its own it stops honest call sites and nothing else — a hand-rolled intent
 * (or one that crosses a JSON boundary) would pass. Every intent is checked
 * against this list, which makes a kind that is not on it — a review
 * dismissal, say — unreachable in fact and not merely in the type system.
 */
export const MUTATION_KINDS: readonly MutationKind[] = [
  "add_label",
  "remove_label",
  "delete_team_review_request",
  "request_reviewer",
  "create_review",
  "create_review_comment_reply",
  "create_issue_comment",
  "resolve_own_review_thread",
  "create_issue",
  "create_pull",
  "push_branch",
  "supersede_own_review",
  "update_own_webhook_url",
];

/**
 * The app-self-config gate class (AGENTS.md invariant 6): mutations that touch
 * ONLY the GitHub App's own configuration and can never reach the reviewed
 * repo. The gate EXECUTES this class even when `dry_run = true`, loudly
 * logged every time, because new users run dry-run during exactly the window
 * the webhook self-heal matters.
 *
 * The class is a CLOSED SET, pinned exactly like the forceLive bypass: it
 * contains exactly `update_own_webhook_url`, and tests/gate.test.ts asserts
 * deep equality against that one-element list, so adding a second kind fails
 * a test. Widening it is the owner's call, never an in-flight improvement.
 * `forceLive` semantics are untouched — the gate still throws on forceLive
 * for anything but `supersede_own_review`, this kind included.
 */
export const APP_SELF_CONFIG_KINDS = [
  "update_own_webhook_url",
] as const satisfies readonly MutationKind[];

/** The class as a TYPE, so a `Record<MutationKind, …>` elsewhere can exclude
 * it deliberately (the App-manifest permission map: these are JWT-authed and
 * need no installation permission at all) instead of forgetting it. */
export type AppSelfConfigKind = (typeof APP_SELF_CONFIG_KINDS)[number];

/**
 * Provenance of a MECHANICALLY-authored review — one the daemon composed
 * itself, as opposed to the round's substantive review, which the session
 * writes. Absent means substantive.
 *
 * Both members are COMMENT-event reviews that state a fact and ask for
 * nothing: the migration-number collision remedy, and the escalation note
 * pointing one named person at one named thing. Neither carries a verdict, so
 * neither may claim the head (guards.ts `after`).
 *
 * That is enforced, not described. A `reviewPurpose` buys two
 * exemptions — it never claims the head, and the escalation purpose is exempt
 * from guard 2 — so a purpose riding an APPROVE would be an approval that
 * never marks the head it approved.
 * `execute()` therefore refuses any purposed intent that is not a
 * `create_review` with `event: "COMMENT"` — on the detached snapshot of the
 * caller's intent at entry, and again on the detached copy of what the guard
 * hands back (see `snapshot`), so the `event` this check reads is the
 * `event` the executor sends.
 */
export type ReviewPurpose = "migration_precheck" | "escalation";

/**
 * Every field is `readonly` because every object the gate hands on is frozen
 * (see `snapshot` and `execute`): the type is honest about the runtime object.
 * A guard rewrites by RETURNING a new object — a spread with `body` and/or
 * `note` replaced, which is what the shipped guards do; those two are the
 * whole of a guard's authority (GUARD_REWRITABLE_FIELDS). A first-party guard
 * that assigns to `intent.kind` — or to `intent.note`, the field it is most
 * invited to touch — fails to compile instead of failing inside the guard
 * with a bare TypeError that names no kind. (The freeze is shallow: an
 * assignment INSIDE `body` lands on the guard's own copy — see `snapshot`.)
 */
export interface MutationIntent {
  readonly kind: MutationKind;
  /** REST method+path for API intents; "git" for pushes. */
  readonly method: "POST" | "PATCH" | "PUT" | "DELETE" | "git";
  readonly path: string;
  readonly body?: unknown;
  /** Human-readable one-liner for the dry-run record / event log. */
  readonly note: string;
  readonly pr?: number;
  /** Internal provenance for a mechanically-authored review. Absent means a
   * substantive review. It never enters the GitHub body; posting guards use
   * it only to keep mechanical pre-check output from claiming the head. */
  readonly reviewPurpose?: ReviewPurpose;
  /** The posting key of a
   * deferred SESSION review the daemon is delivering after GitHub failed to
   * answer the session's own POST. It buys exactly one exemption — guard 5
   * (head drift): the review is posted at its ORIGINAL `commit_id` even if
   * the PR has moved on since. Every other guard binds (merged/closed, CI,
   * human approval, no-new-evidence) and dry-run suppresses it like anything
   * else. Admission confines it to a substantive `create_review` whose body
   * carries this key's marker and whose `commit_id` is this key's head
   * (`postingRetryCheck`). It never enters the GitHub body. */
  readonly postingRetry?: string;
  /** A CI state that is not green, read at the review's head by the caller
   * itself: the daemon delivery's CI pre-check. Guard 4 withholds the
   * approval on it as on its own read, and does not read again, so a second
   * read that fails open cannot turn CI the caller saw red into an APPROVE.
   * It can only withhold, never admit: every other guard binds and guard 2
   * reads the APPROVE as asked. Admission confines it to a substantive
   * `create_review` (`approvalCiCheck`). It never enters the GitHub body. */
  readonly approvalCiWithheld?: Exclude<CiState, "green">;
  /** The last moment (epoch ms, the gate's clock) this mutation may run: a
   * caller's send window, such as the posting outbox's. The gate reads its
   * clock at entry and again after the guards, whose own GitHub reads may
   * run past it; past it, nothing executes and nothing is recorded
   * (`DEADLINE_PASSED`). It can only refuse, never admit, and like every
   * field outside GUARD_REWRITABLE_FIELDS a guard cannot drop or move it.
   * Admission requires a finite number. It never enters the GitHub body. */
  readonly deadlineMs?: number;
  /** Execute even in dry-run. Only `supersede_own_review` may set this: the
   * session-side posting leakage is accepted, so the cleanup of that leakage
   * must be real too. Noise-reducing only. */
  readonly forceLive?: boolean;
}

export interface GateResult {
  executed: boolean;
  dryRunFile?: string;
  response?: unknown;
  /** Set when a guard refused the mutation. Nothing was executed and
   * nothing was recorded — the reason is a short tag ("pr-merged", …). */
  blocked?: string;
  /** A refusal forced by a GitHub read that failed (`pr-unreadable`): that
   * read's classification, GitHub's requested wait included, so the caller
   * retries on GitHub's terms. Absent on every other refusal. */
  blockedBy?: GitHubFailure;
}

/** The gate's own refusal of an intent whose `deadlineMs` passed before it
 * could run: nothing was executed and nothing was recorded. */
export const DEADLINE_PASSED = "deadline-passed";

export type MutationExecutor = (intent: MutationIntent) => Promise<unknown>;

/**
 * How a `method: "git"` intent is actually performed.
 *
 * A git push cannot go through the REST executor — `GitHubAdapter.executeMutation`
 * throws on `method === "git"` — yet it must still be gated in live mode
 * (AGENTS.md invariant 1). So the gate mediates the push: the caller — which is
 * the only thing that knows which clone the push must run in — hands the gate
 * a performer, and the
 * GATE, never the call site, decides whether it runs: the kind check, the
 * `forceLive` check, the guards and the dry-run branch all run first, exactly
 * as they do for a REST mutation.
 *
 * The seam cannot widen. `execute` throws if a performer accompanies any method
 * other than `"git"` OR any kind other than `push_branch` — `method` is a free
 * field with no relation to `kind`, so the method check alone would let any
 * kind ride the performer. Both are checked again on the intent that comes out
 * of the guard step (`admit` runs twice), and that intent is compared field by
 * field against the frozen snapshot the guard was handed
 * (`GUARD_REWRITABLE_FIELDS`), so a guard has no way to change either.
 */
export type GitPerformer = () => Promise<unknown>;

/** A guard's answer: refuse (`block`), or let it through — optionally with a
 * rewritten intent (the human-approval downgrade posts a COMMENT instead of a
 * REQUEST_CHANGES). Returning `{}` means "no opinion". The intent a guard
 * receives is a FROZEN snapshot: an in-place edit to a top-level field throws,
 * and an edit inside `body` lands on the guard's copy, never the caller's. The
 * intent that goes on is a fresh copy (`snapshot`) of whatever the guard
 * returned — or of the snapshot it was handed, body included, when it returned
 * none — and it may differ from that snapshot in `body` and `note` ONLY
 * (GUARD_REWRITABLE_FIELDS); the gate refuses any other difference. */
export interface GuardDecision {
  block?: string;
  /** With `block`: the failed read that forced it (`GateResult.blockedBy`). */
  blockedBy?: GitHubFailure;
  intent?: MutationIntent;
}

/**
 * The ONLY fields a guard may rewrite. Everything else on a
 * MutationIntent is the mutation's IDENTITY — `kind` selects the gate's policy
 * (the kind list, the forceLive exception, the app-self-config class),
 * `method` + `path` are what the executor actually sends, `pr` is what the
 * `after` hooks stamp, and `reviewPurpose` and `forceLive` each buy an
 * exemption — and a guard has no business with any of it.
 *
 * Why a closed list of what MAY change, rather than checks on what must not:
 * the gate admits an intent, lets the guards rewrite it, then executes what
 * came back. A re-check that enumerates only the fields it thought of would
 * let a guard return `kind: "dismiss_review"`, or turn a review into
 * `update_own_webhook_url` (which executes for real in dry-run), or add
 * `forceLive`. Guards 1 and 4 rewrite `body` and `note` and nothing else,
 * which is the whole of what a guard is for: it may change the PAYLOAD
 * (`body` — and for a review, a label, a reviewer request or a pull that IS
 * the verdict, the labels, the logins, the branches; softening is the shipped
 * use, not the limit) and the RECORD (`note`), never the ROUTE — `kind`,
 * `method`, `path`, `pr` — nor the two exemptions. Rule 2 is meant to be
 * structural, so a guard's authority is stated positively and exhaustively.
 * A field added to MutationIntent later is identity by default and stays
 * un-rewritable until someone puts it here on purpose.
 *
 * How the comparison is made to mean something: a check on what a guard
 * RETURNS is only a check if the guard cannot change the
 * object it was HANDED — `MutationIntent` is a plain object, and a guard that
 * assigned `intent.kind = …` and returned `{}` (or returned that same object)
 * would execute the assigned kind. So `execute` hands the
 * guard a `snapshot` of the admitted intent — frozen, with its own copy of
 * `body` (strict-mode ESM: an assignment to an identity field throws inside
 * the guard, and an edit to the body reaches the guard's copy, never the
 * caller's) — takes a second `snapshot` of what came back (so a getter on any
 * field, `body`'s contents included, is read exactly once and cannot answer
 * one thing to this check and another to the executor), compares the two, and
 * re-admits the copy that will execute — unconditionally, whether or not the
 * guard returned an intent.
 */
export const GUARD_REWRITABLE_FIELDS = [
  "body",
  "note",
] as const satisfies readonly (keyof MutationIntent)[];

/** See GUARD_REWRITABLE_FIELDS: every field outside that list must be the
 * same value (`Object.is`, so a `NaN` the guard never touched is not blamed on
 * it) before and after the guard, presence included — a guard that ADDS
 * `forceLive: true` differs from one that left it absent. The walk is over
 * every OWN key of both objects — string and symbol, whatever the type
 * declares — because that is exactly the set `snapshot`'s spread copies onto
 * the object that executes: a field the type does not declare, or a
 * symbol-keyed one, is exactly what this check must not assume away. */
function guardRewriteCheck(before: MutationIntent, after: MutationIntent): void {
  // Viewed as bags of fields, deliberately: `keyof MutationIntent` is the one
  // thing an unknown added key is not.
  const b = before as unknown as Record<string | symbol, unknown>;
  const a = after as unknown as Record<string | symbol, unknown>;
  for (const field of new Set([...Reflect.ownKeys(b), ...Reflect.ownKeys(a)])) {
    if (typeof field === "string" && (GUARD_REWRITABLE_FIELDS as readonly string[]).includes(field))
      continue;
    if (!Object.is(b[field], a[field])) {
      throw new Error(
        `gate: a guard may rewrite only ${GUARD_REWRITABLE_FIELDS.join(" and ")}; it changed "${String(field)}" on ${before.kind} ` +
          `(${JSON.stringify(b[field])} → ${JSON.stringify(a[field])}) — refusing to execute or record it`,
      );
    }
  }
}

/**
 * A frozen copy of an intent with its OWN `body` — the object `execute`
 * admits, hands a guard, and then compares, re-admits and executes. Every
 * field is read exactly once, here, by the spread; nothing downstream ever
 * reads the object it was given. Shallow everywhere but `body`, because
 * `body` is the one nested field: a body is plain data (the REST executor
 * JSON-encodes it; the push body is three strings), so `structuredClone`
 * detaches it and reads any getter in it once. A body that is not plain data
 * (a function, a URL, …) is one the executor could not have sent faithfully
 * either; it is refused — with the gate's name and the kind on the refusal,
 * so the log line says which mutation went nowhere and why, rather than a
 * bare DataCloneError.
 */
function snapshot(intent: MutationIntent): MutationIntent {
  const copy = { ...intent };
  if (copy.body !== undefined) {
    try {
      copy.body = structuredClone(copy.body);
    } catch (err) {
      throw new Error(
        `gate: intent body for ${copy.kind} is not plain data (${err instanceof Error ? err.message : String(err)}) — refusing to execute or record it`,
        { cause: err },
      );
    }
  }
  return Object.freeze(copy);
}

/**
 * Posting-time guards, attached to the ONE gate so that no posting
 * route can reach GitHub around them. `before` runs ahead of the dry-run
 * branch and of the executor; `after` sees what actually happened.
 */
export interface MutationGuard {
  before(intent: MutationIntent): Promise<GuardDecision>;
  after?(intent: MutationIntent, result: GateResult): void | Promise<void>;
}

/** See ReviewPurpose: a purposed intent is a `create_review` COMMENT or it is
 * refused. Free function called from `admit`, which `execute` runs twice —
 * on the entry snapshot, and again on the post-guard copy. */
function reviewPurposeCheck(intent: MutationIntent): void {
  if (!intent.reviewPurpose) return;
  const event = String((intent.body as { event?: unknown } | undefined)?.event ?? "").toUpperCase();
  if (intent.kind !== "create_review" || event !== "COMMENT") {
    throw new Error(
      `gate: reviewPurpose "${intent.reviewPurpose}" is only allowed on a create_review with event COMMENT, not ${intent.kind}/${event || "(no event)"}`,
    );
  }
}

/** See MutationIntent.postingRetry: a substantive create_review carrying
 * the key's own marker at the key's own head, or it is refused. */
function postingRetryCheck(intent: MutationIntent): void {
  if (intent.postingRetry === undefined) return;
  const key = intent.postingRetry;
  const body = (intent.body ?? {}) as { commit_id?: unknown; body?: unknown };
  const m = typeof key === "string" ? /^v1:\d+:\d+:([0-9a-f]+)$/.exec(key) : null;
  if (
    intent.kind !== "create_review" ||
    intent.reviewPurpose !== undefined ||
    !m ||
    typeof body.commit_id !== "string" ||
    body.commit_id.toLowerCase() !== m[1] ||
    typeof body.body !== "string" ||
    !body.body.includes(postingMarker(key))
  ) {
    throw new Error(
      `gate: postingRetry is only allowed on a substantive create_review at its key's head carrying its key's marker (${intent.kind})`,
    );
  }
}

/** See MutationIntent.approvalCiWithheld: a substantive create_review
 * carrying a CI state that is not green, or it is refused. The event is not
 * checked: guard 4's COMMENT carries the field on, and the post-guard copy is
 * admitted again. */
function approvalCiCheck(intent: MutationIntent): void {
  if (intent.approvalCiWithheld === undefined) return;
  if (
    intent.kind !== "create_review" ||
    intent.reviewPurpose !== undefined ||
    !(["red", "pending", "none"] as unknown[]).includes(intent.approvalCiWithheld)
  ) {
    throw new Error(
      `gate: approvalCiWithheld is only allowed on a substantive create_review with a CI state that is not green (${intent.kind})`,
    );
  }
}

/** See MutationIntent.deadlineMs: a finite epoch time, or it is refused. A
 * deadline that is not one (NaN above all) would never pass, which is no
 * deadline at all. */
function deadlineCheck(intent: MutationIntent): void {
  if (intent.deadlineMs === undefined) return;
  if (typeof intent.deadlineMs !== "number" || !Number.isFinite(intent.deadlineMs)) {
    throw new Error(
      `gate: deadlineMs must be a finite epoch time in ms (${intent.kind}: ${JSON.stringify(intent.deadlineMs)})`,
    );
  }
}

/**
 * Admission: what the gate demands of ANY intent before it may execute or be
 * recorded. It runs on the entry `snapshot` of the caller's intent — never on
 * the caller's object itself, whose fields (a getter on `kind`, say) could
 * answer this check one way and the snapshot's spread another — and again on
 * the snapshot of whatever a guard hands back. Each
 * run is the invariant "only an admitted intent executes", checked on the
 * very object that goes on rather than inferred from GUARD_REWRITABLE_FIELDS.
 * The field list and admission are deliberately independent belts: the list
 * says what a guard MAY change, admission says what may run at all — so
 * widening the list (should a guard ever need to) does not loosen what runs.
 */
function admit(intent: MutationIntent, perform: GitPerformer | undefined): void {
  // Checked before anything else — an unknown kind is never recorded to
  // state/dryrun/ either, so it cannot leave evidence suggesting the daemon
  // performs it.
  if (!(MUTATION_KINDS as readonly string[]).includes(intent.kind)) {
    throw new Error(
      `gate: unknown mutation kind "${intent.kind}" — refusing to execute or record it`,
    );
  }
  // The git performer exists for `method: "git"` and nothing else:
  // otherwise it would be a second executor, i.e. a way to run an arbitrary
  // mutation the REST executor never saw. Refused regardless of what any guard
  // says — admission is not a guard's to soften.
  if (perform && intent.method !== "git") {
    throw new Error(
      `gate: a git performer is only allowed for method "git", not ${intent.method} (${intent.kind})`,
    );
  }
  // `method` is a free field with no relation to `kind`, so the method check
  // alone would let any kind ride the performer. `push_branch` is the only
  // kind this system ever performs with git — and rule 4 already says the
  // only branches it pushes are `bot/improve-*`.
  if (perform && intent.kind !== "push_branch") {
    throw new Error(
      `gate: a git performer is only allowed for kind "push_branch", not ${intent.kind}`,
    );
  }
  if (intent.forceLive && intent.kind !== "supersede_own_review") {
    throw new Error(`forceLive is not allowed for kind ${intent.kind}`);
  }
  // A reviewPurpose marks a MECHANICALLY-authored COMMENT (see ReviewPurpose):
  // it buys two exemptions, so it is confined to the one shape those
  // exemptions are safe for.
  reviewPurposeCheck(intent);
  postingRetryCheck(intent);
  approvalCiCheck(intent);
  deadlineCheck(intent);
}

let seq = 0;

export class MutationGate {
  constructor(
    private readonly dryRun: boolean,
    private readonly dryrunDir: string,
    private readonly executor: MutationExecutor,
    private readonly now: () => Date = () => new Date(),
    private guard?: MutationGuard,
    private logFn: (msg: string, extra?: unknown) => void = () => {},
  ) {}

  get isDryRun(): boolean {
    return this.dryRun;
  }

  /** Attach the posting guards. Production wiring needs the store and the
   * adapter, which only exist after the gate itself does — hence a setter
   * rather than a constructor-only dependency. */
  setGuard(guard: MutationGuard): void {
    this.guard = guard;
  }

  /** Attach the production logger (same late-binding shape as setGuard). The
   * core has no console of its own, so the app-self-config loud line goes
   * where the host says: every production gate is wired (src/wire.ts to the
   * daemon log; src/daemon.ts, src/cli.ts and packages/pi-plugin/src/reviewpost.ts to stdout). */
  setLog(logFn: (msg: string, extra?: unknown) => void): void {
    this.logFn = logFn;
  }

  async execute(intentIn: MutationIntent, perform?: GitPerformer): Promise<GateResult> {
    // The caller's object is read ONCE, by this spread, and never again: what
    // is admitted, handed to the guards and (with no guard installed) executed
    // is this frozen snapshot with its own body — so the object that executes
    // is the object that was checked. An assignment to one of its top-level
    // fields throws inside a guard (strict-mode ESM); an edit inside its body
    // lands on the snapshot's copy, never the caller's.
    let intent: MutationIntent = snapshot(intentIn);
    admit(intent, perform);
    // A deadline that has already passed: no guard reads GitHub for it.
    if (this.pastDeadline(intent)) return this.refuseLate(intent);
    // Posting-time guards run BEFORE the dry-run branch: a mutation a guard
    // refuses is neither executed nor recorded, so the dry-run evidence shows
    // the same behaviour the live path would have had.
    if (this.guard) {
      const decision = await this.guard.before(intent);
      if (decision.block) {
        const blocked: GateResult = {
          executed: false,
          blocked: decision.block,
          ...(decision.blockedBy ? { blockedBy: decision.blockedBy } : {}),
        };
        await this.guard.after?.(intent, blocked);
        return blocked;
      }
      // Whatever came back — a rewrite, or the snapshot itself when the guard
      // had no opinion — is snapshotted ONCE, body included, and that copy is
      // what is compared, admitted and executed. Copying is what makes both
      // checks final: a getter on a returned field, or inside its body, is
      // read here and never again, so it cannot answer this check with one
      // value (`event: COMMENT` to the reviewPurpose leg) and the executor
      // with another. Both checks run unconditionally; `return {}` is not a
      // way around them.
      const post = snapshot(decision.intent ?? intent);
      // A guard may soften the mutation (guards 1 and 4 rewrite the review
      // body and the note), never change which mutation it is: every field
      // outside GUARD_REWRITABLE_FIELDS must be identical to the snapshot.
      guardRewriteCheck(intent, post);
      // And what executes is re-admitted IN FULL — kind against
      // MUTATION_KINDS, forceLive against its single permitted kind, the
      // performer's method/kind, reviewPurpose against the rewritten body —
      // on the object that will execute, not inferred from the check above.
      // Only the reviewPurpose leg can still fail here today (guard 1 really
      // does rewrite the event); the rest is what keeps that true if the
      // field list is ever widened.
      admit(post, perform);
      intent = post;
    }
    // The clock again, after the guards' own reads, right before anything
    // executes or is recorded: a read that answered past the deadline is
    // never followed by the mutation.
    if (this.pastDeadline(intent)) return this.refuseLate(intent);
    // The app-self-config class (see APP_SELF_CONFIG_KINDS): executes for real
    // even in dry-run (AGENTS.md invariant 6), and every execution is loud. The
    // intent's `note` names old and new URL, so the line does too.
    if ((APP_SELF_CONFIG_KINDS as readonly string[]).includes(intent.kind)) {
      this.logFn(
        `gate: APP-SELF-CONFIG "${intent.kind}" executing FOR REAL${this.dryRun ? " despite dry_run (the app-self-config exception)" : ""} — ${intent.note}`,
      );
      const response = await this.executor(intent);
      const executed: GateResult = { executed: true, response };
      await this.guard?.after?.(intent, executed);
      return executed;
    }
    if (this.dryRun && !intent.forceLive) {
      mkdirSync(this.dryrunDir, { recursive: true });
      const ts = this.now().toISOString().replace(/[:.]/g, "-");
      const file = join(
        this.dryrunDir,
        `${ts}-${String(seq++).padStart(4, "0")}-${intent.kind}.json`,
      );
      writeFileSync(
        file,
        JSON.stringify({ recorded_at: this.now().toISOString(), ...intent }, null, 2),
      );
      const recorded: GateResult = { executed: false, dryRunFile: file };
      await this.guard?.after?.(intent, recorded);
      return recorded;
    }
    // A `method: "git"` intent runs its performer; everything else runs the
    // REST executor (which still throws on "git", so a git intent that arrives
    // without a performer cannot execute). By this line `intent` is a frozen
    // copy that has passed admission — twice, if a guard was installed — and
    // that matched the admitted snapshot on `method` and `kind`, so the
    // performer only ever runs against the push_branch it was handed in for.
    const response = perform ? await perform() : await this.executor(intent);
    const executed: GateResult = { executed: true, response };
    await this.guard?.after?.(intent, executed);
    return executed;
  }

  /** See MutationIntent.deadlineMs: read on the gate's own clock. */
  private pastDeadline(intent: MutationIntent): boolean {
    return intent.deadlineMs !== undefined && this.now().getTime() >= intent.deadlineMs;
  }

  /** The deadline passed: nothing executed and nothing recorded. The guard's
   * `after` sees it as it sees a guard's refusal. */
  private async refuseLate(intent: MutationIntent): Promise<GateResult> {
    const late: GateResult = { executed: false, blocked: DEADLINE_PASSED };
    await this.guard?.after?.(intent, late);
    return late;
  }
}
