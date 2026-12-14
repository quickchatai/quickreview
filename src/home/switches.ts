// The home's two switches, as the person meets them: the questions, in
// order, and what each answer does. A key and the `home_auto_review` /
// `home_memory` tools both start them (extensions/home.ts), and every
// question is asked of the person in the home: a tool can start a switch but
// can never answer for them, so the one confirm is always theirs.
//
// Auto-review on:   machine checks → where it runs → the memory offer (when
//                   memory does not run, or can't be read) → one confirm → the steps
//                   (src/home/switchon.ts): it comes up in dry-run
// Go live:          the proof round (one real pull request reviewed in
//                   dry-run, its review shown) → one more confirm → the
//                   go-live step. From switch-off's question while in
//                   dry-run, or Advanced's "Dry-run or live"
// Auto-review off:  a warning naming the running round → stop at once, data
//                   kept, memory untouched
// Memory:           its RAM cost, and what else switching it on sets up
//                   (a stack never brought up) → on or off, auto-review
//                   left as it was (switching memory off restarts a
//                   running daemon so it stops using it: the prompt says so)
import type {
  AutoReviewControl,
  AutoReviewStatus,
  HomeAdapters,
  Known,
  MemoryControl,
  MemoryState,
  Slot,
  SwitchOnOutcome,
} from "./ports.js";
import { known, unknown } from "./ports.js";
import { EVERY_OPEN_PR, runningWarning } from "./autoreview.js";

export { EVERY_OPEN_PR };

/** How a switch asks the person: pi's own select. */
export interface Ask {
  select(title: string, options: string[]): Promise<string | undefined>;
}

/** The answers the person picks from, each its own words. */
export const CHOICE = {
  cancel: "Cancel",
  turnOn: "Turn on auto-review",
  here: "This machine",
  elsewhere: "Another server, over ssh (advanced)",
  notNow: "Not now",
  memoryOn: "Turn on memory",
  keepOn: "Keep it on",
  switchOff: "Switch it off",
  goLive: "Go live",
  proofRound: "Review it now, in dry-run",
  showProof: "Show that review",
} as const;

/** What the switches need of the home's model. */
export interface SwitchHost {
  autoReview(): Slot<AutoReviewStatus>;
  memory(): Slot<MemoryState>;
  /** The trigger label, when known. */
  trigger(): string | null;
  repo(): string | null;
  /** The selected pull request: the proof round's, when one is needed. */
  selected(): number | null;
  say(text: string, kind?: "info" | "ok" | "warn"): void;
  /** Show this in the slot until released, whatever a refresh reads. */
  hold(slot: "autoReview", v: Known<AutoReviewStatus>): void;
  hold(slot: "memory", v: Known<MemoryState>): void;
  release(slot: "autoReview" | "memory"): void;
  refresh(): Promise<string>;
  /** The chat, for a proof round's whole review; absent: the home has none. */
  show?: ShowProof;
}

/** Put a proof round's whole review in the chat, for the person to read. */
export type ShowProof = (proof: { pr: number; review: string }) => void;

const NEEDS_PERSON =
  "this switch asks the person in the home, and no one can answer here; nothing changed";

/** What auto-review picks up: the trigger label (unknown when it can't be
 * read) or a review request. */
export function pickUpPhrase(trigger: string | null): string {
  if (trigger === EVERY_OPEN_PR) return trigger;
  return trigger === null
    ? "pull requests with the trigger label (which one is unknown) or a review request"
    : `pull requests labelled "${trigger}" or with a review request`;
}

/** The same, as a sentence. */
export function pickUpLine(trigger: string | null): string {
  return `It picks up ${pickUpPhrase(trigger)}.`;
}

/** Whose name a live post goes out under, as the config's `[github] auth`
 * says; unknown when it can't be read. */
export async function postsUnder(control: AutoReviewControl): Promise<string> {
  let who: Known<"user" | "app">;
  try {
    who = await control.postsAs();
  } catch (err) {
    who = unknown(String(err));
  }
  if (who.kind === "unknown") return `(under whose name is unknown: ${who.why})`;
  return who.value === "user" ? "under your name" : "as your GitHub App's bot";
}

/** A switch whose state was not read (unknown, or still being read):
 * neither way is offered, for either could be the wrong one (invariant 9). */
function notKnown(host: Pick<SwitchHost, "say">, what: string, s: Slot<unknown>): string {
  const why = s.kind === "unknown" ? s.why : "it is still being read";
  host.say(
    `Whether ${what} is on is unknown (${why}): nothing was switched. alt+u reads it again.`,
    "warn",
  );
  return `${what}'s state is unknown (${why}): nothing was switched either way; home_refresh reads it again`;
}

export async function switchAutoReview(
  host: SwitchHost,
  adapters: HomeAdapters,
  ask: Ask | undefined,
): Promise<string> {
  const control = adapters.autoReview.control;
  if (!control) return "auto-review can't be switched from this home";
  if (!ask) return NEEDS_PERSON;
  const s = host.autoReview();
  if (s.kind !== "known") return notKnown(host, "auto-review", s);
  return s.value.state !== "off"
    ? switchOff(host, control, ask)
    : switchOn(host, adapters, control, ask);
}

async function switchOn(
  host: SwitchHost,
  adapters: HomeAdapters,
  control: AutoReviewControl,
  ask: Ask,
): Promise<string> {
  // 1. the machine checks, before anything is asked
  host.say("Checking this machine: Docker, disk, ports…");
  const checks = await control.machineChecks();
  if (!checks.ok) {
    host.say(`Auto-review can't run on this machine yet: ${checks.detail}`, "warn");
    return `machine checks failed: ${checks.detail}`;
  }
  // 2. where it runs
  const where = await ask.select("Where should auto-review run?", [
    `${CHOICE.here} — ${checks.detail}`,
    CHOICE.elsewhere,
  ]);
  if (where === undefined) return cancelled(host);
  if (where === CHOICE.elsewhere) {
    host.say(
      'Auto-review on another server is set up in the advanced steps: Advanced (alt+x), "Auto-review on another server, over ssh". Nothing changed here.',
    );
    return "another server: the advanced steps set it up";
  }
  // 3. the memory offer, unless memory runs: one the home can't read is
  // asked about, never decided for the person (invariant 9)
  let memory: boolean | null = null;
  const mem = host.memory();
  const memoryControl = adapters.memory.control;
  const memoryRuns = mem.kind === "known" && mem.value !== "off";
  if (memoryControl && !memoryRuns) {
    const unread =
      mem.kind === "unknown"
        ? ` Whether it runs now can't be read (${mem.why}).`
        : mem.kind === "pending"
          ? " Whether it runs now isn't read yet."
          : "";
    const m = await ask.select(
      `Turn on memory too? Reviews learn this repository. It uses ${memoryControl.ramCost()}.${unread}`,
      [CHOICE.notNow, CHOICE.memoryOn],
    );
    if (m === undefined) return cancelled(host);
    memory = m === CHOICE.memoryOn;
  }
  // 4. the one confirm: it comes up in dry-run unless the config is live
  const dry = await control.dryRun();
  const repo = host.repo() ?? "your repository";
  const picks = pickUpPhrase(host.trigger());
  const posture =
    dry.kind === "unknown"
      ? `Auto-review reviews ${picks} in ${repo}. Whether it posts to GitHub is unknown: ${dry.why}.`
      : !dry.value
        ? `Auto-review reviews ${picks} in ${repo}, and posts each review to GitHub.`
        : `Auto-review starts in dry-run: it reviews ${picks} in ${repo}, and records what it would post instead of posting it. Going live is its own step later: one review you read, then one more confirm.`;
  const go = await ask.select(
    `${posture} It keeps running, across reboots, until you switch it off.`,
    [CHOICE.cancel, CHOICE.turnOn],
  );
  if (go !== CHOICE.turnOn) return cancelled(host);
  // the steps
  host.hold("autoReview", known({ state: "starting" }));
  if (memory === true) host.hold("memory", known("starting"));
  host.say("Starting auto-review…");
  let outcome: SwitchOnOutcome;
  try {
    outcome = await control.switchOn({ memory, confirmed: true }, (l) => host.say(l));
  } catch (err) {
    // it stopped partway: whether the daemon came up is not known
    outcome = { ok: false, started: null, live: null, detail: String(err), steps: [] };
  } finally {
    host.release("autoReview");
    host.release("memory");
  }
  await host.refresh();
  if (outcome.ok) {
    host.say(`${outcome.detail} ${pickUpLine(host.trigger())}`, "ok");
    return `${outcome.detail}\n${outcome.steps.join("\n")}`;
  }
  const said = notFinished(outcome);
  host.say(said, "warn");
  return `${said[0]!.toLowerCase()}${said.slice(1)}\n${outcome.steps.join("\n")}`;
}

/** What a switch-on that did not finish says: whether the daemon came up is
 * the outcome's own word, never "did not start" for one that did. */
function notFinished(o: SwitchOnOutcome): string {
  if (o.started === true) return o.detail;
  if (o.started === false) return `Auto-review did not start: ${o.detail}`;
  return `Whether auto-review started is unknown: ${o.detail}`;
}

async function switchOff(host: SwitchHost, control: AutoReviewControl, ask: Ask): Promise<string> {
  const a = host.autoReview();
  const dry = a.kind === "known" && a.value.state === "on-dry";
  const warning = runningWarning(await control.running());
  const answer = await ask.select(
    `Switch auto-review off? ${warning} All its data is kept, so switching it on again is quick.`,
    [CHOICE.keepOn, ...(dry ? [CHOICE.goLive] : []), CHOICE.switchOff],
  );
  if (answer === CHOICE.goLive) return goLive(host, control, ask);
  if (answer !== CHOICE.switchOff) return cancelled(host);
  const r = await control.switchOff();
  await host.refresh();
  if (!r.ok) {
    host.say(`Couldn't switch auto-review off: ${r.detail}`, "warn");
    return `couldn't switch auto-review off: ${r.detail}`;
  }
  host.say("Auto-review is off. Its data is kept, and memory is as it was.", "ok");
  return `auto-review is off (${r.detail}). ${warning}`;
}

/** What going live needs of the home. */
export interface GoLiveHost {
  say(text: string, kind?: "info" | "ok" | "warn"): void;
  refresh(): Promise<string>;
  /** The selected pull request, for a proof round. */
  selected(): number | null;
  /** The chat: a proof round's review is read there whole, for a notice
   * holds only a few rows of it. Absent: no proof round is run here. */
  show?: ShowProof;
}

/**
 * Go live, from dry-run: a proof round first, then one more confirm, then
 * the go-live step (which re-checks the proof against the daemon's own
 * state). The proof round is the wizard's: the daemon reviews one real pull
 * request now, in dry-run, and the person reads what it would have posted,
 * whole, in the chat, before the confirm that says they read it. A proof
 * already recorded stands when its review was shown; the go-live step
 * judges it. One whose review was never shown (an earlier build's record,
 * or a review that went to GitHub) is no proof the person read it: its
 * review is read back into the chat first — the proof step re-run on its
 * pull request shows the round on record — or a proof round on the selected
 * pull request replaces it.
 */
export async function goLive(
  host: GoLiveHost,
  control: AutoReviewControl,
  ask: Ask,
): Promise<string> {
  const recorded = await control.proof();
  let proven = recorded?.review_shown === true ? recorded.pr : null;
  if (proven === null) {
    const unshown = recorded?.pr ?? null;
    const selected = host.selected();
    if (unshown === null && selected === null) {
      const said =
        "Going live needs a proof round first: one pull request reviewed in dry-run, which you read before anything posts. Select a pull request, then choose Go live again.";
      host.say(said, "warn");
      return "not live: no proof round yet, and no pull request is selected";
    }
    // a review the person cannot read whole is no proof they read it
    if (host.show === undefined) {
      host.say(
        "Going live needs a proof round's review you read in full, and this home has no chat to show it in. Nothing changed.",
        "warn",
      );
      return "not live: the proof round's review can't be shown in full here, so no proof round was run";
    }
    const other = selected !== null && selected !== unshown ? selected : null;
    const run =
      unshown === null
        ? await ask.select(
            `Going live needs a proof round first: auto-review reviews #${selected} now, in dry-run, and shows you what it would post. Nothing is posted.`,
            [CHOICE.cancel, CHOICE.proofRound],
          )
        : await ask.select(
            `Going live needs a proof round whose review you have read. #${unshown}'s proof round is on record, but its review was never shown to you: auto-review can show it here now, from the dry-run record (or #${unshown}'s newer review, if one has replaced it)${other !== null ? `, or review #${other} now, in dry-run` : ""}. Nothing is posted.`,
            [CHOICE.cancel, CHOICE.showProof, ...(other !== null ? [CHOICE.proofRound] : [])],
          );
    const pr =
      run === CHOICE.showProof && unshown !== null
        ? unshown
        : run === CHOICE.proofRound
          ? (other ?? selected)
          : null;
    if (pr === null) return cancelled(host);
    host.say(
      pr === unshown
        ? `Reading #${pr}'s proof round back from dry-run…`
        : `Reviewing #${pr} in dry-run: the proof round…`,
    );
    let r;
    try {
      r = await control.proofRound(pr, (l) => host.say(l));
    } catch (err) {
      r = { ok: false as const, detail: String(err) };
    }
    if (!r.ok) {
      const why =
        pr === unshown
          ? `the review of #${pr}'s proof round could not be shown: ${r.detail}`
          : `the proof round did not finish: ${r.detail}`;
      host.say(`${why[0]!.toUpperCase()}${why.slice(1)}`, "warn");
      return `not live: ${why}`;
    }
    host.show({ pr, review: r.detail });
    host.say(`The proof round's review of #${pr} is in the chat: read it, then answer.`, "ok");
    proven = pr;
  }
  const go = await ask.select(
    `Go live? You have read the review of #${proven}. Auto-review then posts each review to GitHub ${await postsUnder(control)}.`,
    [CHOICE.cancel, CHOICE.goLive],
  );
  if (go !== CHOICE.goLive) return cancelled(host);
  const r = await control.goLive({ confirmed: true });
  await host.refresh();
  host.say(r.ok ? r.detail : `Not live: ${r.detail}`, r.ok ? "ok" : "warn");
  return r.ok ? r.detail : `not live: ${r.detail}`;
}

function cancelled(host: Pick<SwitchHost, "say">): string {
  host.say("Nothing changed.");
  return "cancelled: nothing changed";
}

export async function switchMemory(
  host: SwitchHost,
  adapters: HomeAdapters,
  ask: Ask | undefined,
): Promise<string> {
  const control: MemoryControl | undefined = adapters.memory.control;
  if (!control) return "memory can't be switched from this home";
  if (!ask) return NEEDS_PERSON;
  const s = host.memory();
  if (s.kind !== "known") return notKnown(host, "memory", s);
  if (s.value !== "off") {
    // a daemon that runs is told memory is off by a restart (src/home/memory.ts)
    const auto = host.autoReview();
    const autoControl = adapters.autoReview.control;
    const restarts =
      auto.kind === "known" && auto.value.state === "off"
        ? ""
        : ` Auto-review restarts so it stops using memory.${autoControl ? ` ${runningWarning(await autoControl.running())}` : ""}`;
    const a = await ask.select(`Switch memory off? What it learned is kept.${restarts}`, [
      CHOICE.keepOn,
      CHOICE.switchOff,
    ]);
    if (a !== CHOICE.switchOff) return cancelled(host);
    const r = await control.switchOff();
    await host.refresh();
    host.say(r.ok ? r.detail : `Couldn't switch memory off: ${r.detail}`, r.ok ? "ok" : "warn");
    return r.ok ? "memory is off" : `couldn't switch memory off: ${r.detail}`;
  }
  let also: string | null;
  try {
    also = (await control.alsoSetsUp?.()) ?? null;
  } catch (err) {
    also = `Whether this also sets up auto-review's stack can't be told (${String(err)}).`;
  }
  const a = await ask.select(
    `Turn on memory? Reviews, auto-review's and the ones you start here, remember this repository's conventions and past findings. It uses ${control.ramCost()}.${also ? ` ${also}` : ""}`,
    [CHOICE.notNow, CHOICE.memoryOn],
  );
  if (a !== CHOICE.memoryOn) return cancelled(host);
  host.hold("memory", known("starting"));
  let r;
  try {
    r = await control.switchOn((l) => host.say(l));
  } catch (err) {
    r = { ok: false as const, detail: String(err) };
  } finally {
    host.release("memory");
  }
  await host.refresh();
  host.say(r.ok ? r.detail : `Memory did not start: ${r.detail}`, r.ok ? "ok" : "warn");
  return r.ok ? "memory is on" : `memory did not start: ${r.detail}`;
}
