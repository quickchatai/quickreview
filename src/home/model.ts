// The home's state and its actions, over the ports (src/home/ports.ts). No
// pi here: extensions/home.ts registers each action as a key and as a
// `home_*` tool, and src/home/panel.ts draws the state. Every action is one
// method, so a key and a tool can never do two different things.
//
// Detection reads every port at once; a slot is pending until its read lands,
// then known or unknown. The setup gaps are the setup checklist's
// (src/home/setup.ts), which detects over these slots once a read has landed
// (the `onRead` hook) and before the first notice: only what a read showed to
// be missing is a gap; a source that could not be read is Unknown, never a
// gap and never a zero (invariant 9).
//
// The review button: `review` previews the PR, starts a detached
// run with the preview's key (so a one-key review always starts and its hard
// stop caps it), polls its status into a Run (src/home/review.ts) and, once
// it is done, applies the person's posting rule. Runs survive the home: when
// it opens it re-attaches to the repo's running and finished runs. The PR the
// cursor rests on is priced after PRICE_REST_MS, one preview at a time, cached
// by its head: a preview for a PR the cursor has left gives way to the next.
import type { HomeToolSet } from "../config.js";
import type { ProviderInventory } from "@quickchatai/pi-quickreview/src/modelroute.js";
import { KEEP_IT_HERE, postAnswer } from "@quickchatai/pi-quickreview/src/plugin/messages.js";
import type { PostingRule } from "@quickchatai/pi-quickreview/src/plugin/settings.js";
import {
  PENDING,
  known,
  sameRepo,
  unknown,
  type AutoReviewStatus,
  type HomeAdapters,
  type Known,
  type LoginHealth,
  type MemoryControl,
  type MemoryState,
  type OpenPull,
  type Outcome,
  type PiCredential,
  type PrReview,
  type ReviewQuote,
  type ReviewRunStatus,
  type Slot,
  type SpendTotals,
} from "./ports.js";
import {
  attachedRun,
  foldStatus,
  plannedRun,
  quoteRun,
  reviewMessage,
  runReview,
  type Run,
} from "./review.js";
import {
  EVERY_OPEN_PR,
  switchAutoReview,
  switchMemory,
  type Ask,
  type ShowProof,
  type SwitchHost,
} from "./switches.js";
import { money, plural } from "./words.js";

export type NoticeKind = "info" | "ok" | "warn";
export interface Notice {
  text: string;
  kind: NoticeKind;
}

/** What a read showed to be missing: a setup checklist step's id. */
export type SetupGap = string;

export interface HomeState {
  /** The providers pi has a usable credential for: pi's own inventory (a
   * stored login, a key, the environment). Empty: pi has none. Unknown: pi's
   * registry could not be read, which is never "none". */
  login: Slot<readonly PiCredential[]>;
  /** The `gh` account; null when signed out. */
  github: Slot<string | null>;
  /** The configured repository; null when none is chosen. */
  repo: Slot<string | null>;
  pulls: Slot<readonly OpenPull[]>;
  /** The reviews the person ran (the home's runs, the app's review state). */
  reviews: Slot<ReadonlyMap<number, PrReview>>;
  /** Auto-review's rounds, per PR. */
  autoRounds: Slot<ReadonlyMap<number, PrReview>>;
  autoReview: Slot<AutoReviewStatus>;
  /** What auto-review picks up besides a review request: the trigger
   * label; null when the port does not report it. */
  trigger: Slot<string> | null;
  memory: Slot<MemoryState>;
  spend: Slot<SpendTotals>;
  /** Who refreshes the login and whether it expired (src/home/loginowner.ts);
   * null when the home has no such port. */
  loginHealth: Slot<LoginHealth> | null;
}

/** After a re-login, auto-review's own "login expired" is taken as old news
 * for this long: its status lags the refresher's by a poll or two. */
export const RELOGIN_GRACE_MS = 5 * 60_000;

/** The two lists, from the open pull requests and their latest reviews. */
export interface HomeLists {
  /** Open PRs with no review known, newest first. */
  toReview: readonly OpenPull[];
  /** Open PRs with a review, newest first; null when the reviews are unknown. */
  reviewed: ReadonlyArray<{ pull: OpenPull; review: PrReview }> | null;
}

export interface HomeModelOptions {
  adapters: HomeAdapters;
  /** The model the launch pinned, `provider/id`; "" when it pinned none. Its
   * provider is the chat's until pi says which model the chat runs on. */
  model: string;
  /** The running pi's inventory: every provider it has a usable credential
   * for, or unknown when its registry cannot be read. Undefined (or an
   * answer of undefined: this pi hands the home no registry) falls back to
   * the login file's stored providers (the `login` port). */
  credentials?: () => Known<readonly PiCredential[]> | undefined;
  /** A review's quote landed (the cursor's rest, or a review's start). */
  onQuote?: (quote: ReviewQuote) => void;
  tools: HomeToolSet;
  /** Something the panel shows changed. */
  onChange?: () => void;
  /** Run `fn` once after `ms`; the returned function cancels it. */
  after?: (ms: number, fn: () => void) => () => void;
  /** Ask the person to pick one option; undefined when nobody answered. */
  ask?: (question: string, options: string[]) => Promise<string | undefined>;
  /** Put a message in the chat. */
  send?: (message: { content: string; details: Record<string, unknown> }) => void;
  /** The person's posting rule (pi's settings, `quickreview.posting`). */
  postingRule?: () => PostingRule;
  /** The setup checklist's gaps (src/home/setup.ts); none without one. */
  gaps?: () => SetupGap[];
  /** Every read has landed: the checklist detects over it, before the
   * first notice. */
  onRead?: () => Promise<void>;
}

/** How long the cursor rests on a PR before the home prices it. */
export const PRICE_REST_MS = 500;
/** How often a running review's status is read. */
export const STATUS_POLL_MS = 2000;

/** "about $1.33, stops at $2.66"; on a quote with no estimate, "no estimate,
 * stops at $15.00" (or "no dollar stop" where pi has no price); "price
 * unknown" when this home never saw the quote. `quoted` says the quote was
 * seen: a null estimate is then "none", not "not known". */
export function priceWords(est: number | null, cap: number | null, quoted = false): string {
  if (est === null) {
    if (!quoted) return "price unknown";
    return `no estimate, ${cap === null ? "no dollar stop" : `stops at ${money(cap)}`}`;
  }
  return `about ${money(est)}${cap === null ? ", no hard stop" : `, stops at ${money(cap)}`}`;
}

const noTimer = (): (() => void) => () => {};

/** The provider of a `provider/id` model; "" for no model. */
export function providerOf(model: string): string {
  return model.split("/")[0] ?? model;
}

/** One entry of pi's inventory as the home shows it: pi's own name for the
 * provider, and where pi found the credential. A login is a stored OAuth
 * login; an environment source keeps pi's own label for it. */
export function credentialOf(entry: ProviderInventory): PiCredential {
  const { origin, kind, label } = entry.credential;
  const from: PiCredential["from"] =
    origin === "env-key" || origin === "ambient"
      ? "environment"
      : origin === "stored" && kind === "oauth"
        ? "login"
        : "key";
  return {
    provider: entry.provider,
    name: entry.name,
    from,
    ...(from === "environment" && label !== undefined ? { label } : {}),
  };
}

/** How pi holds a credential, in the words the login line and the setup
 * card share: "signed in with pi", "API key", or pi's own label for an
 * environment source (the variable's name). Never a value. */
export function credentialHow(c: PiCredential): string {
  if (c.from === "login") return "signed in with pi";
  if (c.from === "key") return "API key";
  return c.label ?? "the environment";
}

export function pullUrl(repo: string, pr: number): string {
  return `https://github.com/${repo}/pull/${pr}`;
}

/** A short age: 5m, 3h, 2d. */
export function ago(thenMs: number, nowMs: number): string {
  if (!Number.isFinite(thenMs)) return "?";
  const m = Math.max(0, (nowMs - thenMs) / 60_000);
  return m < 60
    ? `${Math.round(m)}m`
    : m < 1440
      ? `${Math.round(m / 60)}h`
      : `${Math.round(m / 1440)}d`;
}

const message = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** A port's answer; a port that throws instead of answering is unknown. */
async function safe<T>(read: () => Promise<Known<T>>): Promise<Known<T>> {
  try {
    return await read();
  } catch (err) {
    return unknown(message(err));
  }
}

/** An action port's outcome; one that throws is a refusal with its message. */
async function attempt<T>(act: () => Promise<Outcome<T>>): Promise<Outcome<T>> {
  try {
    return await act();
  } catch (err) {
    return { ok: false, why: message(err) };
  }
}

const later = (a: PrReview | undefined, b: PrReview | undefined): PrReview | undefined =>
  a === undefined ? b : b === undefined ? a : b.at > a.at ? b : a;

const newestFirst = (a: OpenPull, b: OpenPull): number => b.number - a.number;

const valueOf = <T>(s: Slot<T>): T | undefined => (s.kind === "known" ? s.value : undefined);
const nullable = <T>(s: Slot<T>): T | null => (s.kind === "known" ? s.value : null);

export class HomeModel {
  readonly state: HomeState = {
    login: PENDING,
    github: PENDING,
    repo: PENDING,
    pulls: PENDING,
    reviews: PENDING,
    autoRounds: PENDING,
    autoReview: PENDING,
    trigger: null,
    memory: PENDING,
    spend: PENDING,
    loginHealth: null,
  };
  /** Slots a switch shows its own state in while it runs (src/home/switches.ts):
   * a refresh does not overwrite them until released. */
  private readonly held = new Set<keyof HomeState>();
  /** The selected pull request's number. */
  selected: number | null = null;
  notice: Notice | null = null;
  readonly tools: HomeToolSet;
  /** The provider the chat's model runs on; "" while pi has named none and
   * the launch pinned none. It decides nothing about being signed in (any
   * provider's credential counts): it is the one the login line names first. */
  private provider: string;
  private inFlight: Promise<string> | null = null;
  private greeted = false;
  private pullsWarned = false;
  /** The latest run per PR this home started or re-attached to. */
  readonly runs = new Map<number, Run>();
  /** Quotes by PR, each for the head it priced. */
  private quotes = new Map<number, { sha: string; q: Slot<ReviewQuote> }>();
  /** The pending rest timer's cancel. */
  private pricer: (() => void) | null = null;
  /** The one background preview in flight. */
  private pricing: { pr: number; stop: AbortController } | null = null;
  private timers = new Set<() => void>();
  /** PRs whose review the person stopped before it had a run id. */
  private stopping = new Set<number>();
  /** Open PRs asked for by number that the capped list did not hold, read
   * on their own: listed beside it while GitHub says each is open. */
  private readonly reached = new Map<number, OpenPull>();
  private attachedTo: string | null = null;
  private disposed = false;
  /** pi refused the chat for its login: the error it showed. */
  private chatLoginError: string | null = null;
  /** When the person last signed in again, ms since the epoch. */
  private reloggedAt: number | null = null;
  private readonly after: (ms: number, fn: () => void) => () => void;

  constructor(private readonly o: HomeModelOptions) {
    this.tools = o.tools;
    this.provider = providerOf(o.model);
    this.after = o.after ?? noTimer;
    if (o.adapters.autoReview.trigger) this.state.trigger = PENDING;
    if (o.adapters.loginOwner) this.state.loginHealth = PENDING;
  }

  /** The session ended: no timer fires and no preview runs. Runs go on;
   * the memory forward the reviews port held for them closes with it. */
  dispose(): void {
    this.disposed = true;
    try {
      this.o.adapters.reviews.close?.();
    } catch {
      // letting go never costs the session's end
    }
    this.pricer?.();
    this.pricer = null;
    this.pricing?.stop.abort();
    this.pricing = null;
    for (const cancel of this.timers) cancel();
    this.timers.clear();
  }

  private changed(): void {
    this.o.onChange?.();
  }

  now(): number {
    return this.o.adapters.clock.now();
  }

  /** pi chose another model (at start, or the person's /model). */
  setChatModel(provider: string | undefined): void {
    if (provider === undefined || provider === this.provider) return;
    this.provider = provider;
    this.changed();
  }

  /** Signed in: pi has a usable credential for at least one provider (true),
   * for none (false), or null while that is not known: pi's registry could
   * not be read, or the read has not landed. Null is never a setup gap. */
  signedIn(): boolean | null {
    const l = this.state.login;
    return l.kind === "known" ? l.value.length > 0 : null;
  }

  /** The credential the login line names: the chat's provider's when pi has
   * one, else the first in pi's own order. Null: none, or not known. */
  credential(): PiCredential | null {
    const l = this.state.login;
    if (l.kind !== "known") return null;
    return l.value.find((c) => c.provider === this.provider) ?? l.value[0] ?? null;
  }

  /** pi's own name for a provider, from its inventory; the id where the
   * inventory does not hold it. */
  nameOf(provider: string): string {
    const l = this.state.login;
    const found = l.kind === "known" ? l.value.find((c) => c.provider === provider) : undefined;
    return found?.name ?? provider;
  }

  /** Read pi's credentials: its inventory, else (a pi that hands the home
   * no registry) the login file's stored providers. */
  private async credentials(): Promise<Known<readonly PiCredential[]>> {
    const read = this.o.credentials;
    if (read !== undefined) {
      const inventory = read();
      if (inventory !== undefined) return inventory;
    }
    const stored = await this.o.adapters.login.providers();
    return stored.kind === "known"
      ? known(stored.value.map((p): PiCredential => ({ provider: p, name: p, from: "login" })))
      : stored;
  }

  /** Read the credentials alone, between two full reads: what a sign-in in
   * flight looks at (src/home/loginowner.ts). True, false or null as
   * `signedIn`. */
  async readLogin(): Promise<boolean | null> {
    const login = await safe(() => this.credentials());
    if (this.disposed) return null;
    if (!this.held.has("login")) {
      this.state.login = login;
      this.changed();
    }
    return this.signedIn();
  }

  /** The route reviews run on changed (a provider was chosen): every quote
   * was priced for the old one, so each is asked for again. */
  requote(): void {
    this.yieldPricing();
    this.quotes.clear();
    this.rested();
    this.changed();
  }

  // ---- one login per box (src/home/loginowner.ts) -------------------------

  /** pi refused the chat for its login (extensions/home.ts reads its error). */
  loginFailed(why: string): void {
    if (this.chatLoginError === why) return;
    this.chatLoginError = why;
    this.changed();
  }

  /** pi answered the chat: the login works. */
  chatAnswered(): void {
    if (this.chatLoginError === null) return;
    this.chatLoginError = null;
    this.changed();
  }

  /** The person signed in again: what said the old login failed is past. */
  signedInAgain(): void {
    this.chatLoginError = null;
    this.reloggedAt = this.now();
    this.changed();
  }

  /** Why the login no longer works ("login expired"), or null while nothing
   * says so. */
  loginExpired(): string | null {
    if (this.chatLoginError !== null) return "login expired";
    const h = this.state.loginHealth;
    if (
      h?.kind === "known" &&
      h.value.expired !== undefined &&
      !(this.reloggedAt !== null && (h.value.checkedAt ?? 0) < this.reloggedAt)
    )
      return h.value.expired;
    const a = this.state.autoReview;
    if (
      a.kind === "known" &&
      a.value.state === "paused-login" &&
      a.value.cause === "login expired" &&
      !(this.reloggedAt !== null && this.now() - this.reloggedAt < RELOGIN_GRACE_MS)
    )
      return "login expired";
    return null;
  }

  /** Who refreshes the login now; null when that is not known. */
  refreshedBy(): "auto-review" | "home" | null {
    const h = this.state.loginHealth;
    return h?.kind === "known" ? h.value.refresher : null;
  }

  /** The setup steps a read showed to be needed: the checklist's gaps. */
  gaps(): SetupGap[] {
    return this.o.gaps?.() ?? [];
  }

  /** Is anything still being read? */
  busy(): boolean {
    return (
      this.inFlight !== null ||
      this.pricing !== null ||
      [...this.runs.keys()].some((pr) => this.isRunning(pr))
    );
  }

  repo(): string | null {
    const r = valueOf(this.state.repo);
    return typeof r === "string" ? r : null;
  }

  /** The lists, or null when the open pull requests are not known. */
  lists(): HomeLists | null {
    const pulls = valueOf(this.state.pulls);
    if (pulls === undefined) return null;
    const sorted = [...pulls].sort(newestFirst);
    if (valueOf(this.state.reviews) === undefined) return { toReview: sorted, reviewed: null };
    return {
      toReview: sorted.filter((p) => this.reviewOf(p.number) === undefined),
      reviewed: sorted.flatMap((p) => {
        const review = this.reviewOf(p.number);
        return review ? [{ pull: p, review }] : [];
      }),
    };
  }

  /** Why auto-review's half of the Reviewed list is unknown; null when known. */
  autoUnknown(): string | null {
    const a = this.state.autoRounds;
    return a.kind === "unknown" ? a.why : null;
  }

  /** Every listed pull request, in the panel's order: To review, then Reviewed. */
  ordered(): OpenPull[] {
    const l = this.lists();
    return l ? [...l.toReview, ...(l.reviewed ?? []).map((r) => r.pull)] : [];
  }

  selectedPull(): OpenPull | undefined {
    return this.ordered().find((p) => p.number === this.selected);
  }

  /** The latest review of `pr`: this home's finished run, the person's own
   * reviews, or auto-review's, whichever finished last. */
  reviewOf(pr: number): PrReview | undefined {
    const run = this.runs.get(pr);
    const mine = run?.stage === "done" ? runReview(run) : undefined;
    return later(
      later(valueOf(this.state.reviews)?.get(pr), valueOf(this.state.autoRounds)?.get(pr)),
      mine,
    );
  }

  /** Is a review of `pr` under way (pricing, starting or running)? */
  isRunning(pr: number): boolean {
    const r = this.runs.get(pr);
    return r !== undefined && r.stage !== "done" && r.stage !== "failed";
  }

  /** The PR's price, for its head: pending while it is being priced, null
   * before it was asked for. */
  quoteOf(p: OpenPull): Slot<ReviewQuote> | null {
    const e = this.quotes.get(p.number);
    return e !== undefined && e.sha === p.headSha ? e.q : null;
  }

  say(text: string, kind: NoticeKind = "info"): void {
    this.notice = { text, kind };
    this.changed();
  }

  // ---- the actions ------------------------------------------------------

  /** Read every source again. A refresh already running is joined. */
  refresh(): Promise<string> {
    this.inFlight ??= this.detect().finally(() => {
      this.inFlight = null;
      this.changed();
    });
    return this.inFlight;
  }

  private async detect(): Promise<string> {
    const a = this.o.adapters;
    const land =
      <K extends keyof HomeState>(key: K) =>
      (v: HomeState[K]): void => {
        if (this.held.has(key)) return;
        this.state[key] = v;
        this.changed();
      };
    const side = Promise.all([
      safe(() => this.credentials()).then(land("login")),
      safe(() => a.github.user()).then(land("github")),
      safe(() => a.autoReview.status()).then(land("autoReview")),
      safe(() => a.memory.status()).then(land("memory")),
      a.autoReview.trigger
        ? safe(() => a.autoReview.trigger!()).then(land("trigger"))
        : Promise.resolve(),
      safe(() => a.spend.totals()).then(land("spend")),
      a.loginOwner
        ? safe(() => a.loginOwner!.health()).then(land("loginHealth"))
        : Promise.resolve(),
    ]);
    const repo = await safe(() => a.repo.repo());
    const name = repo.kind === "known" ? repo.value : null;
    if (name !== null && name !== this.repo()) {
      // A new repository: the old one's lists and prices are not its own, so
      // none is shown or acted on while its own are read.
      this.state.pulls = PENDING;
      this.state.reviews = PENDING;
      this.state.autoRounds = PENDING;
      this.yieldPricing();
      this.quotes.clear();
      this.reached.clear();
    }
    land("repo")(repo);
    if (repo.kind === "unknown") {
      const why = `can't read the repository from your qcr config: ${repo.why}`;
      this.state.pulls = unknown(why);
      this.state.reviews = unknown(why);
      this.state.autoRounds = unknown(why);
    } else if (repo.value === null) {
      this.state.pulls = unknown("no repository is chosen");
      this.state.reviews = unknown("no repository is chosen");
      this.state.autoRounds = unknown("no repository is chosen");
    } else {
      const name = repo.value;
      const [pulls, reviews, autoRounds] = await Promise.all([
        safe(() => a.github.openPulls(name)),
        safe(() => a.reviews.latest(name)),
        safe(() => a.reviews.autoRounds(name)),
        this.attach(name),
      ]);
      this.state.pulls =
        pulls.kind === "known" ? known(await this.withReached(name, pulls.value)) : pulls;
      this.state.reviews = reviews;
      this.state.autoRounds = autoRounds;
    }
    this.keepSelection();
    await side;
    // the checklist never throws (a step's detect that does is a missing)
    await this.o.onRead?.();
    this.greet();
    return this.summary();
  }

  /** The list read, with each PR reached by number that it lacks, read again:
   * one GitHub does not say is open now is dropped. */
  private async withReached(repo: string, list: readonly OpenPull[]): Promise<readonly OpenPull[]> {
    const look = this.o.adapters.github.pull;
    const listed = new Set(list.map((p) => p.number));
    const extra: OpenPull[] = [];
    for (const n of [...this.reached.keys()]) {
      const r = listed.has(n) || !look ? null : await safe(() => look(repo, n));
      if (r?.kind === "known" && r.value !== null) {
        this.reached.set(n, r.value);
        extra.push(r.value);
      } else this.reached.delete(n);
    }
    return extra.length === 0 ? list : [...list, ...extra];
  }

  /** A PR asked for by number that the list does not hold (it is capped):
   * read on its own and, when it is open, listed. Null when there is nothing
   * to add (the refusal after says why it cannot be acted on); else why it
   * could not be read. */
  private async reach(pr: number): Promise<string | null> {
    const repo = this.repo();
    const look = this.o.adapters.github.pull;
    if (repo === null || !look || this.pullOf(pr) || this.gaps().length > 0) return null;
    if (valueOf(this.state.pulls) === undefined) return null;
    const r = await safe(() => look(repo, pr));
    if (r.kind === "unknown")
      return `#${pr} is not in the list, and whether it is an open pull request in ${repo} is unknown: ${r.why}`;
    const now = valueOf(this.state.pulls);
    if (r.value === null || this.repo() !== repo || now === undefined || this.pullOf(pr))
      return null;
    this.reached.set(pr, r.value);
    this.state.pulls = known([...now, r.value]);
    this.changed();
    return null;
  }

  /** The selection survives a refresh while its PR is listed; else the first row. */
  private keepSelection(): void {
    const rows = this.ordered();
    if (!rows.some((p) => p.number === this.selected)) this.selected = rows[0]?.number ?? null;
    this.rested();
  }

  /** The first notice, once everything has been read. */
  private greet(): void {
    const repo = this.repo();
    const pulls = this.state.pulls;
    if (pulls.kind === "unknown" && repo !== null) {
      this.pullsWarned = true;
      this.say(`Couldn't read ${repo}'s pull requests: ${pulls.why}.`, "warn");
      return;
    }
    if (this.pullsWarned && pulls.kind === "known") {
      // the list came back: the warning about it no longer holds
      this.pullsWarned = false;
      const open = this.ordered().length;
      this.say(`${open} open pull request${open === 1 ? "" : "s"}.`, "ok");
      return;
    }
    if (this.greeted) return;
    this.greeted = true;
    const gaps = this.gaps();
    if (gaps.length > 0) {
      this.say("Not set up yet: the steps above say what is missing.", "warn");
      return;
    }
    // no list read (the repository is unknown or none is chosen): no count,
    // and the list's return says its own
    if (pulls.kind !== "known") {
      this.pullsWarned = true;
      const why = pulls.kind === "unknown" ? pulls.why : "they are still being read";
      this.say(`Couldn't list the pull requests: ${why}.`, "warn");
      return;
    }
    const user = nullable(this.state.github);
    const credential = this.credential();
    const found = [
      credential
        ? `your ${credential.name} ${credential.from === "login" ? "login" : "credential"}`
        : null,
      user ? `GitHub @${user}` : null,
      repo ? `${repo} from your qcr config` : null,
    ].filter((x): x is string => x !== null);
    const open = this.ordered().length;
    this.say(
      found.length === 3
        ? `Found ${found[0]}, ${found[1]} and ${found[2]}: you're set. ${open} open pull request${open === 1 ? "" : "s"}.`
        : `${open} open pull request${open === 1 ? "" : "s"}.`,
      "ok",
    );
  }

  private summary(): string {
    const l = this.lists();
    if (l === null) {
      const p = this.state.pulls;
      return p.kind === "unknown" ? `pull requests unknown: ${p.why}` : "still reading";
    }
    return `${l.toReview.length} to review, ${l.reviewed === null ? "reviewed unknown" : `${l.reviewed.length} reviewed`}`;
  }

  /** Move the selection by `by` rows through both lists. */
  move(by: number): string {
    const rows = this.ordered();
    if (rows.length === 0) return "there is no pull request to move to";
    const at = rows.findIndex((p) => p.number === this.selected);
    const next = rows[Math.max(0, Math.min(rows.length - 1, (at < 0 ? 0 : at) + Math.trunc(by)))]!;
    this.selected = next.number;
    this.rested();
    this.changed();
    return `selected #${next.number} ${next.title}`;
  }

  /** Select one listed pull request (a hover or a click does this). */
  select(pr: number): string {
    const p = this.ordered().find((x) => x.number === pr);
    if (!p) {
      const repo = this.repo();
      return `#${pr} is not listed: it is not an open pull request${repo ? ` in ${repo}` : ""}, or the list is not known`;
    }
    if (this.selected !== pr) {
      this.selected = pr;
      this.rested();
      this.changed();
    }
    return `selected #${p.number} ${p.title}`;
  }

  /** Open a pull request (by default the selected one) in the browser. */
  async openPr(pr?: number): Promise<string> {
    const repo = this.repo();
    if (repo === null) {
      const r = this.state.repo;
      return r.kind === "unknown"
        ? `the repository is unknown (${r.why}), so there is nothing to open`
        : "no repository is chosen, so there is nothing to open";
    }
    const n = pr ?? this.selected;
    if (n === null) return "no pull request is selected";
    const url = pullUrl(repo, n);
    const r = await this.o.adapters.github
      .openInBrowser(repo, n)
      .catch((err: unknown) => ({ ok: false as const, why: message(err) }));
    if (r.ok) {
      this.say(`Opened #${n} in your browser.`, "ok");
      return `opened ${url} in the browser`;
    }
    this.say(`Couldn't open a browser (${r.why}). The pull request is at ${url}`, "warn");
    return `couldn't open a browser (${r.why}); the pull request is at ${url}`;
  }

  // ---- the review button ------------------------------------------------

  /** A PR's price for the model: null until it is quoted. A quote with no
   * estimate carries a null `estimate_usd` beside the basis that says why,
   * so a null there never reads as "not known". */
  private priceOf(p: OpenPull): Record<string, unknown> | null {
    const q = this.quoteOf(p);
    if (q === null || q.kind === "pending") return null;
    return q.kind === "known"
      ? {
          estimate_usd: q.value.estimateUsd,
          cap_usd: q.value.capUsd,
          price_basis: q.value.basis,
          model: q.value.model,
        }
      : { unknown_because: q.why };
  }

  private pullOf(pr: number): OpenPull | undefined {
    return this.ordered().find((p) => p.number === pr);
  }

  /** Is the PR's head priced, or being priced? A preview that failed is no
   * price: the next rest on the PR, or a refresh, asks again. */
  private priced(p: OpenPull): boolean {
    const q = this.quoteOf(p);
    return q !== null && q.kind !== "unknown";
  }

  /** The cursor came to rest on a PR: price it in a moment, unless its head
   * is priced already. A rest on another PR first cancels this one's. */
  private rested(): void {
    this.pricer?.();
    this.pricer = null;
    const p = this.selectedPull();
    if (this.disposed || !p || this.priced(p) || this.isRunning(p.number)) return;
    this.pricer = this.after(PRICE_REST_MS, () => {
      this.pricer = null;
      void this.priceSelected();
    });
  }

  /** Give way: the background preview in flight stops, and its PR is left
   * unpriced (the next rest on it prices it again). */
  private yieldPricing(): void {
    const p = this.pricing;
    if (p === null) return;
    p.stop.abort();
    this.pricing = null;
    if (this.quotes.get(p.pr)?.q.kind === "pending") this.quotes.delete(p.pr);
  }

  /** Price the PR the cursor rests on: one preview at a time. */
  private async priceSelected(): Promise<void> {
    const repo = this.repo();
    const p = this.selectedPull();
    if (repo === null || !p || this.priced(p) || this.isRunning(p.number)) return;
    this.yieldPricing();
    const stop = new AbortController();
    this.pricing = { pr: p.number, stop };
    this.quotes.set(p.number, { sha: p.headSha, q: PENDING });
    this.changed();
    const r = await attempt(() =>
      this.o.adapters.reviews.preview(repo, p.number, { signal: stop.signal }),
    );
    if (this.pricing?.stop === stop) this.pricing = null;
    if (stop.signal.aborted) return;
    this.quotes.set(p.number, { sha: p.headSha, q: r.ok ? known(r.quote) : unknown(r.why) });
    if (r.ok) this.o.onQuote?.(r.quote);
    this.changed();
  }

  /** ⏎ (or alt+r): review the selected PR, or show its review when it has
   * one and none is running. */
  enter(): Promise<string> {
    const p = this.selectedPull();
    if (p && !this.isRunning(p.number) && this.reviewOf(p.number))
      return Promise.resolve(this.showReview(p.number));
    return this.review();
  }

  /** Refused before anything starts: why the review button cannot act. */
  private cannotAct(pr: number | undefined): string | OpenPull {
    const repo = this.repo();
    if (repo === null) {
      const r = this.state.repo;
      return r.kind === "unknown"
        ? `the repository is unknown (${r.why}), so there is nothing to review`
        : "no repository is chosen, so there is nothing to review";
    }
    const gaps = this.gaps();
    if (gaps.length > 0) return `finish setup first: ${gaps.join(", ")}`;
    const n = pr ?? this.selected;
    if (n === null) return "no pull request is selected";
    return (
      this.pullOf(n) ??
      `#${n} is not listed: it is not an open pull request in ${repo}, or the list is not known`
    );
  }

  /** Review a pull request (by default the selected one) in the background:
   * preview it, start a detached run with the preview's key, follow it. The
   * run writes its report to a file and never posts by itself. */
  async review(pr?: number): Promise<string> {
    let target = this.cannotAct(pr);
    // a PR named by number may be open beyond the capped list
    if (typeof target === "string" && pr !== undefined)
      target = (await this.reach(pr)) ?? this.cannotAct(pr);
    if (typeof target === "string") return target;
    const repo = this.repo()!;
    const n = target.number;
    const running = this.runs.get(n);
    if (running && this.isRunning(n))
      return `#${n} is already being reviewed${running.runId ? ` (run ${running.runId})` : ""}`;
    const run = plannedRun(repo, n, this.now());
    this.runs.set(n, run);
    this.stopping.delete(n);
    this.selected = n;
    this.pricer?.();
    this.pricer = null;
    this.yieldPricing();
    this.say(`Pricing the review of #${n}…`);
    const fail = (why: string): string => {
      run.stage = "failed";
      run.error = why;
      run.ended = this.now();
      this.say(`#${n} was not reviewed: ${why}. It can be reviewed again.`, "warn");
      return `the review of #${n} did not start: ${why}`;
    };
    const reviews = this.o.adapters.reviews;
    const pre = await attempt(() => reviews.preview(repo, n));
    this.quotes.set(n, { sha: target.headSha, q: pre.ok ? known(pre.quote) : unknown(pre.why) });
    if (!pre.ok) return fail(`the preview failed: ${pre.why}`);
    this.o.onQuote?.(pre.quote);
    if (this.stopping.delete(n)) return fail("you stopped it");
    quoteRun(run, pre.quote);
    run.now = "starting the review";
    this.changed();
    const st = await attempt(() => reviews.start(repo, n, pre.quote.key));
    if (!st.ok) return fail(st.why);
    run.runId = st.runId;
    run.report = st.report;
    run.now = "fetching the pull request";
    // The quote was seen: a run with no estimate says so and names its stop.
    const price = priceWords(run.est, run.cap, true);
    this.say(`Reviewing #${n} in the background — ${price}. Keep chatting.`);
    if (this.stopping.delete(n)) void this.stopReview(n);
    this.follow(run);
    return `the review of #${n} started (run ${st.runId}, ${price}); it writes its report to ${st.report} and posts nothing by itself`;
  }

  /** Poll a run's status until it is over. */
  private follow(run: Run): void {
    if (this.disposed) return;
    const cancel = this.after(STATUS_POLL_MS, () => {
      this.timers.delete(cancel);
      void this.poll(run);
    });
    this.timers.add(cancel);
  }

  private async poll(run: Run): Promise<void> {
    if (this.disposed || run.runId === undefined) return;
    const id = run.runId;
    const s = await safe(() => this.o.adapters.reviews.status(id));
    if (this.disposed || this.runs.get(run.pr) !== run) return;
    if (s.kind === "unknown") {
      run.now = `can't read its status: ${s.why}`;
      this.changed();
      return this.follow(run);
    }
    const over = foldStatus(run, s.value, this.now());
    this.changed();
    if (!over) return this.follow(run);
    await this.finished(run);
  }

  /** A run this home followed is over: say how, then the posting rule. */
  private async finished(run: Run): Promise<void> {
    const n = run.pr;
    if (run.stage === "failed") {
      this.say(
        `#${n} was ${run.partial ? "only partly" : "not"} reviewed: ${run.error ?? "unknown"}. It can be reviewed again.`,
        "warn",
      );
      return;
    }
    const high = run.findings.filter((f) => f.sev === "high").length;
    this.selected = n;
    this.say(
      `#${n} reviewed — ${plural(run.findings.length, "finding")}${high ? `, ${high} high` : ""}. ${"⏎"} shows them.`,
      "ok",
    );
    await this.offerPost(run);
  }

  /** After a finished review the person's posting rule applies: never, always,
   * or ask with "No, keep it here" first. Nobody to ask is a no. */
  private async offerPost(run: Run): Promise<void> {
    const file = run.postFile;
    const repo = this.repo();
    if (file === undefined || repo === null) return;
    const rule = this.o.postingRule?.() ?? "ask";
    const n = run.pr;
    if (rule === "never") return;
    if (rule === "always") {
      this.say(`Posting the review of #${n} to GitHub, as your posting rule says…`);
      return this.postNow(n, file);
    }
    const ask = this.o.ask;
    if (ask === undefined) return;
    // the review first, so the question is about something the person has read
    this.showReview(n);
    const readDry = (): Promise<Known<boolean>> => safe(() => this.o.adapters.reviews.dryRun());
    let dry = await readDry();
    let changed = false;
    for (;;) {
      const yes =
        dry.kind === "known"
          ? postAnswer(dry.value)
          : "Yes, post it as a comment-only review (your install's dry_run decides whether it is sent)";
      const question = `Post the review of #${n} (${repo}) on GitHub as a comment-only review?`;
      let picked: string | undefined;
      try {
        picked = await ask(
          changed
            ? `Your install's dry_run changed while you were deciding. ${question}`
            : question,
          [KEEP_IT_HERE, yes],
        );
      } catch {
        picked = undefined;
      }
      if (picked !== yes) {
        this.say(`The review of #${n} stays here: nothing was posted.`);
        return;
      }
      // A yes is to the dry_run its words named ("recorded, not sent", or
      // sent): read again once answered, a changed one is asked again in
      // its own words. The words that name none hold either way.
      const now = await readDry();
      if (dry.kind === "unknown" || (now.kind === "known" && now.value === dry.value)) break;
      dry = now;
      changed = true;
    }
    await this.postNow(n, file);
  }

  private async postNow(n: number, file: string): Promise<void> {
    const r = await attempt(() => this.o.adapters.reviews.post(file));
    this.say(r.ok ? r.line : `The review of #${n} was not posted: ${r.why}`, r.ok ? "ok" : "warn");
  }

  /** Put a reviewed PR's findings in the chat as a message. */
  showReview(pr?: number): string {
    const n = pr ?? this.selected;
    if (n === null) return "no pull request is selected";
    const review = this.reviewOf(n);
    if (!review) return `#${n} has no review yet`;
    const title = this.pullOf(n)?.title ?? "";
    const content = reviewMessage({ pr: n, title, review });
    if (!this.o.send) return content;
    this.o.send({
      content,
      details: { repo: this.repo(), pr: n, by: review.by, findings: review.list ?? null },
    });
    return `the review of #${n} is in the chat`;
  }

  /** Stop the review of a pull request (by default the selected one). The PR
   * is reviewable again once its status says it stopped. */
  async stopReview(pr?: number): Promise<string> {
    const n = pr ?? this.selected;
    if (n === null) return "no pull request is selected";
    const run = this.runs.get(n);
    if (!run || !this.isRunning(n)) return `no review of #${n} is running`;
    if (run.runId === undefined) {
      // still pricing or starting: it stops as soon as it has a run
      this.stopping.add(n);
      this.say(`Stopping the review of #${n}…`);
      return `the review of #${n} stops as soon as it starts`;
    }
    const r = await attempt(() => this.o.adapters.reviews.stop(run.runId!));
    if (!r.ok) {
      this.say(`Couldn't stop the review of #${n}: ${r.why}`, "warn");
      return `couldn't stop the review of #${n}: ${r.why}`;
    }
    this.say(`Stopping the review of #${n}…`);
    return `stopped the review of #${n} (run ${run.runId})`;
  }

  /** On opening (and on a new repository): the registry's runs of `repo`.
   * A running one is followed, a finished or failed one shown; nothing is
   * asked about a run that ended while the home was closed. Another
   * repository's runs go on, out of this one's view: none of them is shown,
   * stopped or asked about under it. A registry that could not be read is
   * read again on the next refresh. A repository is one in any spelling
   * (`sameRepo`): a run started as `--repo Acme/Widgets` is this
   * `acme/widgets` home's, as the registry lists it. */
  private async attach(repo: string): Promise<void> {
    if (this.attachedTo === repo) return;
    for (const [pr, run] of this.runs) if (!sameRepo(run.repo, repo)) this.runs.delete(pr);
    const r = await safe(() => this.o.adapters.reviews.runs(repo));
    if (r.kind === "unknown" || this.disposed) return;
    this.attachedTo = repo;
    const latest = new Map<number, ReviewRunStatus>();
    for (const s of r.value) if (s.pr !== null && sameRepo(s.repo, repo)) latest.set(s.pr, s);
    for (const [pr, s] of latest) {
      if (this.runs.has(pr)) continue;
      const run = attachedRun(repo, s);
      foldStatus(run, s, this.now());
      this.runs.set(pr, run);
      if (s.state === "running") this.follow(run);
    }
    this.changed();
  }

  // ---- the switches (src/home/switches.ts) ------------------------------

  /** Can the home switch auto-review / memory, or only show them? */
  canSwitch(what: "autoReview" | "memory"): boolean {
    return this.o.adapters[what].control !== undefined;
  }

  /** Memory's switch, when the home has one. */
  memoryControl(): MemoryControl | undefined {
    return this.o.adapters.memory.control;
  }

  /** The trigger label, when known. */
  trigger(): string | null {
    const t = this.state.trigger;
    return t?.kind === "known" ? t.value : null;
  }

  private switchHost(): SwitchHost {
    const hold = (slot: "autoReview" | "memory", v: Known<unknown>): void => {
      (this.state as unknown as Record<string, unknown>)[slot] = v;
      this.held.add(slot);
      this.changed();
    };
    return {
      autoReview: () => this.state.autoReview,
      memory: () => this.state.memory,
      trigger: () => this.trigger(),
      repo: () => this.repo(),
      selected: () => this.selected,
      say: (text, kind) => this.say(text, kind),
      hold,
      release: (slot) => {
        this.held.delete(slot);
      },
      refresh: () => this.refresh(),
      ...this.proofChat(),
    };
  }

  /** The chat a proof round's whole review is put in, for going live (which
   * asks the person to confirm they read it); none when the home has no
   * chat. Advanced's go-live takes the same. */
  proofChat(): { show?: ShowProof } {
    const send = this.o.send;
    if (!send) return {};
    return {
      show: ({ pr, review }) =>
        send({
          content: `**Proof round on #${pr}**: the review auto-review would post, in dry-run (nothing was posted).\n\n${review}`,
          details: { repo: this.repo(), pr, proof: true },
        }),
    };
  }

  /** Switch auto-review on or off: every question asked through `ask`. */
  switchAutoReview(ask: Ask | undefined): Promise<string> {
    return switchAutoReview(this.switchHost(), this.o.adapters, ask);
  }

  /** Switch memory on or off: its own switch, auto-review untouched. */
  switchMemory(ask: Ask | undefined): Promise<string> {
    return switchMemory(this.switchHost(), this.o.adapters, ask);
  }

  /** The login's owner and health, for the model: null when unknown. */
  private loginOwnerStatus(h: Slot<LoginHealth>): Record<string, unknown> {
    const expired = this.loginExpired();
    return {
      refreshed_by: this.refreshedBy(),
      expired: expired !== null ? true : h.kind === "known" ? false : null,
      ...(h.kind === "unknown" ? { refresher_unknown_because: h.why } : {}),
    };
  }

  /** What the panel shows, for the model: an unknown source is null, never
   * absent and never zero. */
  status(): Record<string, unknown> {
    const l = this.lists();
    const why = <T>(s: Slot<T>): string | null => (s.kind === "unknown" ? s.why : null);
    const auto = this.state.autoReview;
    return {
      repo: nullable(this.state.repo),
      login: {
        // pi's inventory: every provider it has a usable credential for;
        // null when that is not known, which is never "none"
        providers:
          this.state.login.kind === "known"
            ? this.state.login.value.map((c) => ({
                provider: c.provider,
                name: c.name,
                credential: credentialHow(c),
              }))
            : null,
        chat_provider: this.provider === "" ? null : this.provider,
        signed_in: this.signedIn(),
        ...(why(this.state.login) ? { unknown_because: why(this.state.login) } : {}),
        ...(this.state.loginHealth ? this.loginOwnerStatus(this.state.loginHealth) : {}),
      },
      github: {
        user: nullable(this.state.github),
        signed_in: this.state.github.kind === "known" ? this.state.github.value !== null : null,
      },
      tools: this.tools,
      setup_needed: this.gaps(),
      auto_review: auto.kind === "known" ? auto.value : null,
      ...(auto.kind === "unknown" ? { auto_review_unknown_because: auto.why } : {}),
      ...(this.state.trigger
        ? {
            auto_review_picks_up:
              this.trigger() === EVERY_OPEN_PR
                ? { every_open_pr: true }
                : { trigger_label: this.trigger(), review_requests: true },
          }
        : {}),
      memory: nullable(this.state.memory),
      spend: nullable(this.state.spend),
      to_review: l ? l.toReview.map((p) => ({ ...row(p), price: this.priceOf(p) })) : null,
      reviewed: l?.reviewed ? l.reviewed.map((r) => ({ ...row(r.pull), review: r.review })) : null,
      ...(l?.reviewed && this.autoUnknown() !== null
        ? { auto_reviews_unknown_because: this.autoUnknown() }
        : {}),
      reviewing: [...this.runs.values()]
        .filter((r) => this.isRunning(r.pr))
        .map((r) => ({
          number: r.pr,
          run_id: r.runId ?? null,
          stage: r.stage,
          estimate_usd: r.est,
          cap_usd: r.cap,
          // What the quote's price was known from; null when this home never
          // saw the quote, which is the one case a null estimate is unknown.
          price_basis: r.basis ?? null,
          lenses: r.lenses.map((x) => ({ name: x.name, state: x.state, tools: x.tools })),
        })),
      ...(why(this.state.pulls) ? { pull_requests_unknown_because: why(this.state.pulls) } : {}),
      selected: this.selected,
    };
  }
}

function row(p: OpenPull): Record<string, unknown> {
  return {
    number: p.number,
    title: p.title,
    author: p.author,
    updated_at: p.updatedAt,
    draft: p.isDraft,
    branch: p.headRefName,
  };
}
