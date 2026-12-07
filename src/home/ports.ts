// The home's ports: everything the home (extensions/home.ts) knows about the
// world comes through one of these. The env shim (extensions/cli/home.ts)
// builds the real ones (src/home/adapters.ts); tests build fakes.
//
// Every read answers a `Known<T>`: a value, or `unknown` with the reason. A
// source that cannot be read is never a zero, an empty list or a default
// (invariant 9): the panel renders it Unknown and the `home_status` tool
// reports it as null.
//
// The home reads pi's model credentials, GitHub, the repository, the clock and the reviews
// (the app's detached runs, its per-target review state and the daemon's
// rounds). Auto-review, memory and spend are typed here so the panel's rows
// exist from the start; until each has its adapter, the stubs in adapters.ts
// answer unknown. Auto-review and memory carry their switches as
// optional controls.

/** A read that worked, or one that did not and why. */
export type Known<T> = { kind: "known"; value: T } | { kind: "unknown"; why: string };

/** A read still in flight: the panel shows it as being checked. */
export type Pending = { kind: "pending" };

/** A slot of the home's state: not read yet, read, or unreadable. */
export type Slot<T> = Pending | Known<T>;

export const known = <T>(value: T): Known<T> => ({ kind: "known", value });
export const unknown = (why: string): Known<never> => ({ kind: "unknown", why });
export const PENDING: Pending = { kind: "pending" };

/** Do two spellings name one repository? GitHub names one in any case, and a
 * PR's review state is keyed so (core reviewstate.ts `prTargetKey`): the rule
 * the home matches a detached run to its repository by, in the registry's
 * listing (reviews.ts) and in the model's attach alike. */
export const sameRepo = (a: string | null | undefined, b: string): boolean =>
  typeof a === "string" && a.toLowerCase() === b.toLowerCase();

/** One provider pi has a usable credential for, as the home shows it. The
 * home reads these from the running pi's own model registry (its inventory:
 * extensions/home.ts), so a key in the environment counts as a stored login
 * does. Never a token or a key. */
export interface PiCredential {
  provider: string;
  /** pi's own name for the provider; its id where pi names none. */
  name: string;
  /** Where pi found the credential: a login it stores, a key it holds (a
   * stored key, one in its models.json, one handed to it), or the
   * environment (a key variable, or an ambient cloud identity). */
  from: "login" | "key" | "environment";
  /** pi's own label for an environment source: the variable's name, or a
   * phrase for an ambient identity. */
  label?: string;
}

/** The login file of the pi home the chat runs in. The home's "signed in" is
 * pi's registry's, not this file's; the file is what a pi that hands the
 * home no registry is read by, and what tells a re-login that a stored login
 * was replaced. */
export interface PiLoginPort {
  /** The providers pi stores a credential for in that home's auth file; an
   * empty list when it holds none. Provider ids only, never a token. */
  providers(): Promise<Known<readonly string[]>>;
  /** Each stored credential's type and expiry by provider, as one text per
   * provider: a login that was replaced reads differently. Never a token.
   * Absent: this port cannot tell. */
  stamps?(): Promise<Known<ReadonlyMap<string, string>>>;
}

/** Who refreshes the box's stored logins, and whether they still work
 * (src/home/loginowner.ts). */
export interface LoginHealth {
  /** "auto-review": the daemon's refresher holds it (auto-review runs on this
   * machine); "home": the home's own pi refreshes it, by pi's own rule. */
  refresher: "auto-review" | "home";
  /** Why it no longer works ("login expired"), from the refresher's record;
   * absent while it works or while nothing says otherwise. */
  expired?: string;
  /** When the refresher last looked at it, ms since the epoch. */
  checkedAt?: number;
}

/** The handover around a re-login: the refresher paused, then released. */
export type LoginHold = { ok: true; held: boolean; release(): void } | { ok: false; why: string };

/** The box's stored logins, beside the pi that holds them. */
export interface LoginOwnerPort {
  health(): Promise<Known<LoginHealth>>;
  /** Pause the refresher, when one runs, for a login; release it after. */
  hold(): Promise<LoginHold>;
}

/** One open pull request, as `gh pr list --json` gives it. */
export interface OpenPull {
  number: number;
  title: string;
  author: string;
  /** ISO time of the last update. */
  updatedAt: string;
  isDraft: boolean;
  additions: number;
  deletions: number;
  changedFiles: number;
  headRefName: string;
  /** The head commit: a price is cached by it. Empty when gh gave none. */
  headSha: string;
}

export interface GithubPort {
  /** The `gh` account's login; null when `gh` is not signed in. */
  user(): Promise<Known<string | null>>;
  /** The repository's open pull requests (closed and merged ones never):
   * the newest, up to a cap, so a PR may be open and not in it. */
  openPulls(repo: string): Promise<Known<readonly OpenPull[]>>;
  /** One pull request by number, whether the list holds it or not: null when
   * it is not an open pull request of `repo`. Absent: only the list's PRs
   * can be reached. */
  pull?(repo: string, pr: number): Promise<Known<OpenPull | null>>;
  /** Open one pull request in the person's browser. */
  openInBrowser(repo: string, pr: number): Promise<{ ok: true } | { ok: false; why: string }>;
}

/** The repository the home reviews (the app config's `[github] repo`). */
export interface RepoPort {
  /** `owner/name`; null when no repository is configured. */
  repo(): Promise<Known<string | null>>;
}

export interface ClockPort {
  /** Milliseconds since the epoch. */
  now(): number;
}

/** The latest review of one pull request. */
export interface PrReview {
  /** How many findings it raised; null when its source does not say
   * (auto-review's status counts rounds, not findings). */
  findings: number | null;
  /** How many of the findings are high severity (P0, P1); null as above. */
  high: number | null;
  /** Who ran it: the person from the home, or auto-review. */
  by: "you" | "auto";
  /** When it finished, ms since the epoch. */
  at: number;
  /** The findings themselves, when the review's result is at hand. */
  list?: readonly ReviewFinding[];
  /** The review's markdown report, when it wrote one. */
  report?: string;
  /** How long it took, and what it cost (null: the result does not say). */
  tookMs?: number;
  costUsd?: number | null;
}

/** One finding as the home shows it. */
export interface ReviewFinding {
  /** The reviewer's severity, as written: P0 … P3, nit. */
  severity: string;
  path: string | null;
  line: number | null;
  title: string;
  /** The lens agent that raised it. */
  lens: string | null;
}

/** The reviewer's preview of one pull request: its plan, its price and the
 * key that starts it over the repo's limit (or with no estimate). */
export interface ReviewQuote {
  /** The estimate; null: the review has none, because its model is not the
   * one the estimate was measured on (`basis` says which case). */
  estimateUsd: number | null;
  /** The dollar stop: twice the estimate, or the spend limit where there is
   * no estimate; null: none. */
  capUsd: number | null;
  /** What the price is known from (the preview's `price_basis`): "measured"
   * or "repo" with an estimate, "unmeasured" (a spend limit holds the run)
   * or "unpriced" (pi has no price: no dollar stop) without. */
  basis: "repo" | "measured" | "unpriced" | "unmeasured";
  /** The model the review runs on, `provider/id`; null when the preview
   * named none. */
  model: string | null;
  /** The preview's `model.ask`: two or more providers tie and nothing was
   * chosen, so the provider is the person's to pick. Absent: no question. */
  ask?: true;
  /** With `ask`: how many providers the review could run on. */
  providers?: number;
  key: string;
  /** The lens agents the plan runs, the validator among them. */
  lenses: readonly string[];
  files: number;
  /** The head the quote is of. */
  headSha: string | null;
}

/** One lens of a running review, from its live log. */
export interface LiveLens {
  /** The lens agent (`pass-security--deep`). */
  agent: string;
  /** running, completed, failed, or another word the log uses. */
  status: string;
  toolCount: number;
  durationMs: number;
  currentTool?: string;
  currentTarget?: string;
  /** The lens's activity as one line (packages/pi-plugin/src/live/lensline.ts). */
  line: string;
}

export type ReviewRunState = "running" | "done" | "failed" | "stopped";

/** A detached review run, as `qcr review status` reports it. */
export interface ReviewRunStatus {
  runId: string;
  state: ReviewRunState;
  /** The pull request it reviews, when it is one. */
  repo: string | null;
  pr: number | null;
  /** When it was started, ms since the epoch. */
  startedAt: number;
  /** When it ended, ms since the epoch (the result's time); absent while it runs. */
  endedAt?: number;
  /** Where its report is written. */
  report?: string;
  /** While it runs: the lenses its live log names, and what the round says
   * it is doing. Absent until the log exists. */
  live?: { lastActivity: string; lenses: readonly LiveLens[] };
  /** Once it has ended: what its result says. */
  result?: {
    findings: readonly ReviewFinding[];
    /** What it cost; null when the result does not say. */
    costUsd: number | null;
    /** The finished review kept for a later post (the result's `post_ready`). */
    postFile?: string;
    /** It posted already (its own `--to pr`). */
    posted?: boolean;
    /** It stopped at its spend cap: the findings are those written before
     * the stop, and the cost what it spent up to it. */
    partial?: true;
  };
  /** Why it failed or stopped. */
  errors: readonly string[];
}

export type Outcome<T> = ({ ok: true } & T) | { ok: false; why: string };

/** The reviewer, as the home drives it: the app's detached runs. */
export interface ReviewsPort {
  /** The latest review per open pull request of `repo` the person ran (the
   * home's finished runs and the app's per-target review state), by number.
   * A PR absent from the map has no review. */
  latest(repo: string): Promise<Known<ReadonlyMap<number, PrReview>>>;
  /** The pull requests of `repo` the daemon finished a review round of
   * (auto-review's half of the Reviewed list): a round still running or one
   * that failed is no review. */
  autoRounds(repo: string): Promise<Known<ReadonlyMap<number, PrReview>>>;
  /** Price one pull request: the reviewer's own preview. A stop abandons it. */
  preview(
    repo: string,
    pr: number,
    o?: { signal?: AbortSignal },
  ): Promise<Outcome<{ quote: ReviewQuote }>>;
  /** Start a detached review with the preview's key, writing its report to a
   * file in the state home. It never posts. */
  start(repo: string, pr: number, key: string): Promise<Outcome<{ runId: string; report: string }>>;
  status(runId: string): Promise<Known<ReviewRunStatus>>;
  stop(runId: string): Promise<Outcome<object>>;
  /** Every run of `repo` the registry holds, oldest first: what the home
   * re-attaches to when it opens. */
  runs(repo: string): Promise<Known<readonly ReviewRunStatus[]>>;
  /** Post a finished review kept for later: one comment-only review through
   * the gate, with the install's dry_run. `line` says what happened. */
  post(postFile: string): Promise<Outcome<{ line: string }>>;
  /** The install keeps dry_run on: a post is recorded, not sent. */
  dryRun(): Promise<Known<boolean>>;
  /** The home's session ended: let go of what the port holds for it (the
   * memory forward its reviews were pointed at). Runs go on. */
  close?(): void;
}

/** Auto-review's label: Unknown is the port answering unknown. */
export type AutoReviewState = "off" | "starting" | "on-live" | "on-dry" | "paused-login" | "broken";

export interface AutoReviewStatus {
  state: AutoReviewState;
  /** Why it is broken or paused, in plain words. */
  cause?: string;
  /** The daemon's last poll, ms since the epoch. */
  checkedAt?: number;
}

export interface AutoReviewPort {
  status(): Promise<Known<AutoReviewStatus>>;
  /** What auto-review picks up besides a review request: the trigger label
   * (`[github] trigger_label`). Absent: the home does not say. */
  trigger?(): Promise<Known<string>>;
  /** The switch (src/home/autoreview.ts). Absent: the home only shows it. */
  control?: AutoReviewControl;
}

export type MemoryState = "off" | "starting" | "on";

export interface MemoryPort {
  status(): Promise<Known<MemoryState>>;
  /** The switch (src/home/memory.ts). Absent: the home only shows it. */
  control?: MemoryControl;
}

// ---- the switches -------------------------------------------------------

/** What a switch did, in plain words. */
export type SwitchResult = { ok: true; detail: string } | { ok: false; detail: string };

/** A round the daemon is running now. */
export interface RunningRound {
  pr: number;
  round: number;
}

/** The person's answers to switch-on's questions: every one theirs, asked
 * in the home (src/home/switches.ts). */
export interface SwitchOnAnswers {
  /** Memory with it: true turns it on, false keeps it off, null leaves it
   * as it is (it was not offered: it runs already, or this home has no
   * memory switch). Null keeps the answer on record; with none, switch-on
   * walks no memory step at all, never the wizard's own default yes. */
  memory: boolean | null;
  /** The one explicit confirm. Only a person's answer in the home sets it.
   * Switch-on comes up in dry-run: the go-live has a confirm of its own. */
  confirmed: true;
}

/** The proof round the go-live step demands, as recorded. */
export interface ProofRound {
  pr: number;
  verdict: string;
  /** Its review was shown to the person when it was recorded. False for a
   * record an earlier build made (it said nothing of it) and for a review
   * that went to GitHub instead of the dry-run record. */
  review_shown: boolean;
}

export interface SwitchOnOutcome {
  ok: boolean;
  /** The daemon came up: true once the walk is past the start (a step after
   * it may still have failed), false when it stopped before, null when it is
   * not known (switch-on stopped where it could not say). */
  started: boolean | null;
  /** Posting live after it: true, false (dry-run), null when unreadable. */
  live: boolean | null;
  /** What happened, for the notice: a sentence of its own when the daemon
   * started; else why it did not. */
  detail: string;
  /** Each step that ran or was skipped, in order: `id: what it said`. */
  steps: readonly string[];
}

export interface AutoReviewControl {
  /** The machine checks (Docker, disk, ports): run before anything is asked. */
  machineChecks(): Promise<SwitchResult>;
  /** The config's `dry_run` now: whether it posts live once on. */
  dryRun(): Promise<Known<boolean>>;
  /** The config's `[github] auth`: whose name a live post goes out under,
   * "user" the person's own account, "app" the GitHub App's bot. */
  postsAs(): Promise<Known<"user" | "app">>;
  /** Run switch-on's steps in order; `progress` gets each line as it comes. */
  switchOn(answers: SwitchOnAnswers, progress?: (line: string) => void): Promise<SwitchOnOutcome>;
  /** The proof round the checklist records; null when there is none yet. */
  proof(): Promise<ProofRound | null>;
  /** The proof round on pull request `pr`, from dry-run: the daemon reviews
   * it now and the detail is the review it would have posted. */
  proofRound(pr: number, progress?: (line: string) => void): Promise<SwitchResult>;
  /** Go live from dry-run: the go-live step with the person's go-live
   * confirm, asked after the proof round. */
  goLive(answers: { confirmed: true }): Promise<SwitchResult>;
  /** The rounds running now, for switch-off's warning. */
  running(): Promise<Known<readonly RunningRound[]>>;
  /** Stop the daemon at once. Its data is kept, and memory is not touched. */
  switchOff(): Promise<SwitchResult>;
}

export interface MemoryControl {
  /** What memory costs to run, as the person reads it ("up to 4 GB of RAM"). */
  ramCost(): string;
  /** What switching memory on sets up besides memory, in the person's words,
   * for the consent prompt: on a machine whose auto-review stack was never
   * brought up, the stack itself. null: nothing but memory. Absent: this
   * switch sets up nothing else. */
  alsoSetsUp?(): Promise<string | null>;
  switchOn(progress?: (line: string) => void): Promise<SwitchResult>;
  /** Tell auto-review memory is off (a running daemon restarts on it), then
   * stop the memory engine. What it learned is kept. */
  switchOff(): Promise<SwitchResult>;
}

/** Dollars spent on reviews: the sum over the reviews that have a price, and
 * beside each sum how many reviews in it used tokens and have none (their
 * cost is not known, and the sum counts none of them). A count that is null
 * or absent is itself unknown, not zero: the sum is then said as it is. */
export interface SpendTotals {
  today: number;
  month: number;
  todayUnknown?: number | null;
  monthUnknown?: number | null;
}

export interface SpendPort {
  totals(): Promise<Known<SpendTotals>>;
}

/** Every port the home reads. */
export interface HomeAdapters {
  login: PiLoginPort;
  github: GithubPort;
  repo: RepoPort;
  clock: ClockPort;
  reviews: ReviewsPort;
  autoReview: AutoReviewPort;
  memory: MemoryPort;
  spend: SpendPort;
  /** Who refreshes the stored logins and whether one expired. Absent: the
   * home shows only which providers pi has a credential for. */
  loginOwner?: LoginOwnerPort;
}
