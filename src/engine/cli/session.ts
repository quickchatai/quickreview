// CliSession: a session whose turns are processes of a CLI.
//
// One prompt is one process. It gets our instructions and the message, our tools
// through the session's own server, and its part of the run's money before it
// starts. What it prints comes back as neutral events (contract.ts), which go out
// shaped as pi's (events.ts). `prompt()` returns when the process is gone and every
// call it made has settled, so nothing of one turn lands in the next.
//
// The boundary is that the CLI has our tools and none of its own. That is the
// adapter's to arrange and is checked here on every start: a tool that is neither
// ours nor named as left over ends the run, and a model message from a process that
// never took our tools ends the session, for a review without tools must not look
// like one that found nothing. One call is let pass: a tool of ours asked for without
// the CLI's prefix, when the CLI's own list shows that it has none of that name (`isSlip`).
import { randomUUID } from "node:crypto";
import type { AgentSessionEvent } from "@earendil-works/pi-coding-agent";
import { RuntimeUnsupportedError } from "@quickchatai/pi-quickreview/src/engine/port.js";
import type { HostSessionSpec, SessionLog } from "@quickchatai/pi-quickreview/src/engine/pisdk.js";
import type { HostSession, OwnCap } from "@quickchatai/pi-quickreview/src/engine/sessionhost.js";
import type { ProviderErrorKind } from "@quickchatai/pi-quickreview/src/modelerrors.js";
import { usd } from "@quickchatai/pi-quickreview/src/pricing.js";
import {
  THINKING_LEVELS,
  type ThinkingLevel,
} from "@quickchatai/pi-quickreview/src/reviewconfig.js";
import { stderrExcerpt } from "@quickchatai/pi-quickreview/src/scan/caseread.js";
import type {
  CliAdapter,
  CliCall,
  CliEvent,
  CliExit,
  CliFailure,
  CliStart,
  CliTokens,
} from "./contract.js";
import { TurnEvents } from "./events.js";
import type { CliProcess } from "./process.js";
import type { Purse } from "./purse.js";
import type { ToolServer } from "./toolserver.js";

/** The longest one tool call may take: longer than the longest turn, since a wave of
 * lenses is one call that lasts as long as they do. */
const CALL_TIMEOUT_MS = 70 * 60_000;
/** A CLI that has said its turn is over gets this long to end by itself. */
const LINGER_MS = 5_000;

/** What leads each kind of failure, so that every reader of a message's words
 * (modelerrors.ts) finds the kind the adapter read from a typed field. */
export const FAILURE_LEADS: Readonly<Record<ProviderErrorKind, string>> = {
  usage_limit: "usage limit reached",
  rate_limited: "rate limit",
  auth: "authentication error",
  model_refused: "model not available",
  overloaded: "overloaded",
  transport: "connection error",
  other: "",
};

/** A failure in words, its kind first. */
export const failureText = (f: CliFailure): string =>
  f.kind === "other" ? f.text : `${FAILURE_LEADS[f.kind]}: ${f.text}`;

/** The failures no other session of the run would escape. */
const ENDS_THE_RUN: ReadonlySet<ProviderErrorKind> = new Set([
  "usage_limit",
  "auth",
  "model_refused",
]);

const AT_LIMIT = "the run is at its spend limit";

/** The level a CLI is asked for: the same, else the nearest it has (the weaker of
 * two as near); null without `efforts`, and for a session that names no level. */
export function effortFor(
  level: ThinkingLevel | undefined,
  efforts: readonly ThinkingLevel[],
): ThinkingLevel | null {
  if (level === undefined) return null;
  const at = (l: ThinkingLevel): number => THINKING_LEVELS.indexOf(l);
  const away = (l: ThinkingLevel): number => Math.abs(at(l) - at(level));
  return [...efforts].sort((a, b) => away(a) - away(b) || at(a) - at(b))[0] ?? null;
}

/** The whole of a session's instructions, in pi's order: the prompt, what is appended
 * to it, as it is, and then the context files and the folder the tools work in, both in
 * the form pi gives them. */
export function systemPromptOf(
  spec: Pick<HostSessionSpec, "systemPrompt" | "appendSystemPrompt" | "agentsFiles" | "cwd">,
): string {
  const files = (spec.agentsFiles ?? []).map(
    ({ path, content }) =>
      `<project_instructions path="${path}">\n${content}\n</project_instructions>`,
  );
  return [
    spec.systemPrompt ?? "",
    ...(spec.appendSystemPrompt ?? []),
    files.length === 0
      ? ""
      : `<project_context>\n${["Project-specific instructions and guidelines:", ...files].join("\n\n")}\n</project_context>`,
    `<cwd>\n${spec.cwd}\n</cwd>`,
  ]
    .filter((part) => part !== "")
    .join("\n\n");
}

/** What a session needs of the host that makes it. */
export interface SessionKeeper {
  readonly adapter: CliAdapter;
  /** Sessions may get a second turn. */
  readonly keep: boolean;
  /** Why nothing more runs, or null. */
  stopped(): string | null;
  /** This failure is the whole run's: stop it. */
  stop(why: CliFailure): void;
  /** What the plan now bills for: is it the end of the run? */
  readonly billed: "stop" | "go";
  /** The plan bills and the run goes on. `text`: the CLI's words for it. */
  nowBilled(text: string): void;
  /** The money this session's starts are paid from, and as whom. */
  moneyOf(session: CliSession): { purse: Purse; who: "lead" | "lens" } | undefined;
  /** This session holds the run's limit from now on. */
  openPurse(session: CliSession, capUsd: number): void;
  /** A lens found too little left to start on, and no other will give any back. */
  outOfMoney(): void;
  /** On record before the CLI starts in `work`. */
  willRun(work: string): void;
  start(start: CliStart, dir: string, work: string, onLine: (line: string) => void): CliProcess;
  /** The session is over and nothing of it runs any more. */
  released(session: CliSession): void;
  log(line: string): void;
}

export interface CliSessionOptions {
  readonly keeper: SessionKeeper;
  readonly log: SessionLog;
  /** The session's own folder, and the empty one in it where its processes start. */
  readonly dir: string;
  readonly work: string;
  readonly systemPrompt: string;
  /** The route's provider and model, as messages name them. */
  readonly provider: string;
  readonly modelName: string;
  /** What the CLI is asked for; null: its own default. */
  readonly model: string | null;
  readonly effort: ThinkingLevel | null;
  readonly tools: readonly string[];
}

/** How a turn that we end ends. */
interface Ending {
  readonly stopReason: "aborted" | "error";
  readonly text: string | undefined;
}

interface Turn {
  readonly events: TurnEvents;
  readonly read: (line: string) => readonly CliEvent[];
  proc?: CliProcess;
  /** We are ending it: the first reason stands. */
  ending?: Ending;
  end?: Extract<CliEvent, { type: "end" }>;
  /** Why the last model message failed; undefined when it did not. */
  failure?: CliFailure | undefined;
  /** The tool list the CLI gave, when it gives one. */
  listed?: readonly Pick<CliCall, "tool" | "ours">[];
  /** Its process was seen to have our tools. */
  armed: boolean;
  linger?: ReturnType<typeof setTimeout>;
  readonly settled: Promise<void>;
  settle(): void;
}

/** This turn's share of a figure the CLI may add up over the session. A total lower
 * than the last one leaves out turns that were cut: then it is the whole figure. */
const share = (total: number, before: number): number => (total >= before ? total - before : total);

const NO_TOKENS: CliTokens = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
const sumOf = (t: CliTokens): number => t.input + t.output + t.cacheRead + t.cacheWrite;

export class CliSession implements HostSession {
  readonly model = undefined;
  readonly sessionManager = { getHeader: (): unknown => this.o.log.header() };
  readonly ownCap: OwnCap = {
    set: (capUsd) => {
      this.turnCap = capUsd;
      if (capUsd !== undefined && this.keeper.moneyOf(this) === undefined)
        this.keeper.openPurse(this, capUsd);
    },
    hit: () => this.ranOut,
  };
  /** Settles once a disposed session has nothing left running or listening. */
  closed: Promise<void> | undefined;
  /** The folder a process of this session has run in, once one has. */
  ranIn: string | null = null;
  /** Gives back the part of the limit that is kept for this session's first turn, once. */
  giveBack: (() => void) | undefined;

  private readonly keeper: SessionKeeper;
  private server!: ToolServer;
  private readonly listeners = new Set<(event: AgentSessionEvent) => void>();
  private turn: Turn | null = null;
  /** A turn that waits for its part of the limit, and what ends the wait. */
  private waiting: AbortController | null = null;
  private turnCap: number | undefined;
  /** The last turn ended because the money ran out. */
  private ranOut = false;
  /** The CLI's own session: the id it answers to, and whether its model has answered
   * in it. Until then there is nothing to continue. */
  private cli = { id: "", answered: false };
  /** The messages no CLI session has an answer to. */
  private unanswered: string[] = [];
  /** The CLI's last figures, for one that adds them up over its session. */
  private before: { costUsd: number; tokens: CliTokens | null } = { costUsd: 0, tokens: null };
  private modelName: string;
  private spent = { input: 0, output: 0, cacheRead: 0, costUsd: 0, unknown: false };
  private recordFailed = false;

  constructor(private readonly o: CliSessionOptions) {
    this.keeper = o.keeper;
    this.modelName = o.modelName;
  }

  /** Hand the session its server, whose calls it is told of. */
  serve(server: ToolServer): void {
    this.server = server;
  }

  /** The turn's events, for the tool server; null between turns. */
  get events(): TurnEvents | null {
    return this.turn?.events ?? null;
  }

  get sessionId(): string {
    return this.o.log.id;
  }
  get sessionFile(): string | undefined {
    return this.o.log.file;
  }
  get messages(): readonly unknown[] {
    return this.o.log.messages();
  }

  subscribe(listener: (event: AgentSessionEvent) => void): () => void {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  }

  steer(): Promise<void> {
    return Promise.reject(
      new RuntimeUnsupportedError(`a message into a running turn of ${this.keeper.adapter.name}`),
    );
  }
  compact(): Promise<never> {
    return Promise.reject(
      new RuntimeUnsupportedError(`compaction, which is ${this.keeper.adapter.name}'s own`),
    );
  }
  abortCompaction(): void {}
  getContextUsage(): undefined {
    return undefined;
  }

  /** The last answer's text, as pi gives it: a message that was cut, failed or only
   * asked for tools counts when it has some. */
  getLastAssistantText(): string | undefined {
    type Part = { type: string; text?: string };
    const texts = (this.messages as { role: string; stopReason?: string; content: Part[] }[])
      .filter((m) => m.role === "assistant")
      .map((m) => ({
        ended: m.stopReason === "stop",
        text: m.content.map((part) => part.text ?? "").join(""),
      }));
    return texts.findLast((m) => m.ended || m.text.trim() !== "")?.text.trim() || undefined;
  }

  getSessionStats(): {
    tokens: { input: number; output: number; cacheRead: number };
    cost: number;
  } {
    const { input, output, cacheRead, costUsd, unknown } = this.spent;
    if (!unknown) return { tokens: { input, output, cacheRead }, cost: costUsd };
    // The one way to say here that there is no price is a cost of 0 beside tokens used.
    // A turn that was cut before any were told would read as free, so it gets one.
    const told = input + output + cacheRead > 0;
    return { tokens: { input, output: told ? output : 1, cacheRead }, cost: 0 };
  }

  async prompt(text: string): Promise<void> {
    const { keeper } = this;
    const refused =
      this.closed !== undefined
        ? "the session is disposed"
        : this.turn !== null || this.waiting !== null
          ? "a turn is already running"
          : keeper.stopped();
    if (refused !== null) throw new Error(refused);
    if (!keeper.keep && this.ranIn !== null)
      throw new RuntimeUnsupportedError("a second turn of a session that is not kept");
    this.ranOut = false;
    const money = keeper.moneyOf(this);
    // What was kept for this turn is free again, and taken before anyone else can.
    this.giveBack?.();
    let handed = money?.purse.take(money.who, this.turnCap) ?? null;
    if (money?.who === "lens" && handed === null) {
      // The other lenses hold it, and most of what they hold comes back. (A pass waits for
      // its first part in `CliHost.lensReady`, and for a second attempt's here.)
      const { signal } = (this.waiting = new AbortController());
      handed = await money.purse.takeWhenFree(signal, this.turnCap);
      this.waiting = null;
      if (signal.aborted) {
        if (handed !== null) money.purse.settle("lens", handed, 0);
        throw new Error(keeper.stopped() ?? "stopped before it started");
      }
    }
    if (money !== undefined && handed === null) {
      if (money.who === "lead") this.ranOut = true;
      else keeper.outOfMoney();
      throw new Error(`not started: ${AT_LIMIT}`);
    }
    let settle = (): void => {};
    const turn: Turn = {
      events: new TurnEvents({
        emit: (event) => this.emit(event),
        record: (message) => this.record(message),
        provider: this.o.provider,
        model: () => this.modelName,
        callIds: keeper.adapter.callIdKey !== undefined,
      }),
      read: keeper.adapter.reader(),
      armed: false,
      settled: new Promise((resolve) => (settle = resolve)),
      settle: () => settle(),
    };
    let start: CliStart;
    try {
      start = this.startOf(text, handed);
      keeper.willRun(this.o.work);
    } catch (e) {
      if (handed !== null) money?.purse.settle(money.who, handed, 0);
      throw e;
    }
    this.ranIn = this.o.work;
    this.turn = turn;
    let cost: number | null = null;
    let failure: CliFailure | null = null;
    try {
      this.server.expect();
      turn.events.begin(text);
      // A listener may have stopped the turn as it began.
      if (turn.ending === undefined)
        turn.proc = keeper.start(start, this.o.dir, this.o.work, (line) => this.hear(turn, line));
      const exit = await (turn.proc?.done ?? { code: null, signal: null, stderr: "" });
      clearTimeout(turn.linger);
      await this.server.abortCalls();
      cost = this.costOf(turn);
      failure = this.finish(turn, exit, cost, handed);
    } finally {
      if (handed !== null) money?.purse.settle(money.who, handed, cost);
      this.turn = null;
      turn.settle();
    }
    if (failure !== null && ENDS_THE_RUN.has(failure.kind)) keeper.stop(failure);
  }

  /** The process to start for `text`. It continues the CLI's session when the model has
   * answered in it. Otherwise there is nothing to continue: a fresh one gets the
   * messages that were never answered, this one below them. */
  private startOf(text: string, capUsd: number | null): CliStart {
    const { adapter, keep } = this.keeper;
    const resume = this.cli.answered;
    const id = resume ? this.cli.id : randomUUID();
    const messages = resume ? [text] : [...this.unanswered, text];
    // A CLI that cannot take instructions in place of its own gets them on top of its
    // first message.
    const onTop = adapter.lacks["system-prompt"] !== undefined;
    const start = adapter.start({
      dir: this.o.dir,
      work: this.o.work,
      model: this.o.model,
      effort: this.o.effort,
      systemPrompt: onTop ? "" : this.o.systemPrompt,
      message: [...(onTop && !resume ? [this.o.systemPrompt] : []), ...messages].join("\n\n"),
      session: keep ? { id, resume } : null,
      server: {
        name: "qcr",
        ...this.server.launch,
        tools: this.o.tools,
        callTimeoutMs: CALL_TIMEOUT_MS,
      },
      capUsd,
    });
    if (!resume) {
      this.cli = { id, answered: false };
      this.unanswered = messages;
      this.before = { costUsd: 0, tokens: null };
    }
    return start;
  }

  private hear(turn: Turn, line: string): void {
    if (line.trim() === "") return;
    let events: readonly CliEvent[];
    try {
      events = turn.read(line);
    } catch {
      // A line the adapter cannot read says nothing; the process's end still does.
      return;
    }
    for (const event of events)
      if (turn.end === undefined) this.handle(turn, event);
      // The turn is told, but a hole in the boundary is one at any time.
      else if (event.type === "message") this.refuseStray(turn, event.calls, "called a tool");
  }

  private handle(turn: Turn, e: CliEvent): void {
    switch (e.type) {
      case "session":
        this.cli.id = e.id;
        if (e.model !== undefined) this.modelName = e.model;
        if (e.tools !== undefined) {
          turn.listed = e.tools;
          this.refuseStray(turn, e.tools, "offers its model a tool");
        }
        return;
      case "delta":
        return turn.events.delta(e.kind, e.text);
      case "message": {
        // First, whatever else is wrong with this process: a hole in the boundary is one
        // in every session, and what fails this session alone must not hide it.
        this.refuseStray(turn, e.calls, "called a tool");
        if (e.failure === undefined) {
          const missing = this.toolsMissing(turn);
          if (missing !== null)
            return this.end(turn, { stopReason: "error", text: failureText(missing) });
          this.cli.answered = true;
        }
        turn.failure = e.failure;
        return turn.events.message(
          e.text,
          e.calls,
          e.tokens,
          e.failure === undefined ? undefined : failureText(e.failure),
        );
      }
      case "retry":
        return turn.events.retry(e.attempt, failureText(e.failure));
      case "compaction":
        return turn.events.compaction();
      case "limit": {
        if (e.state === "reached") {
          const when = e.resetsAt === undefined ? "" : `; it resets ${resetClock(e.resetsAt)}`;
          return this.endRun(turn, { kind: "usage_limit", text: e.text + when });
        }
        if (this.keeper.billed === "go") return this.keeper.nowBilled(e.text);
        // Flags that a review and a scan both take, and none that this CLI cannot hold.
        const on =
          "--spend-limit none goes on" +
          (this.keeper.adapter.lacks.cost === undefined
            ? ", --spend-limit on goes on to the usual stop"
            : "");
        return this.endRun(turn, { kind: "usage_limit", text: `${e.text} (${on})` });
      }
      case "end":
        turn.end = e;
        // Nothing it still asks for is part of this turn.
        void this.server.abortCalls();
        turn.linger = setTimeout(() => turn.proc?.stop(), LINGER_MS);
    }
  }

  /** Why a word of the model's cannot be one of a reviewer with our tools; null when
   * its process took them. */
  private toolsMissing(turn: Turn): CliFailure | null {
    const { name } = this.keeper.adapter;
    const named = turn.listed?.filter((t) => t.ours).map((t) => t.tool);
    turn.armed ||=
      this.o.tools.length === 0 ||
      (this.server.listed() && this.o.tools.every((tool) => named?.includes(tool) ?? true));
    if (turn.armed) return null;
    return { kind: "transport", text: `QuickReview's tools did not start in ${name}` };
  }

  /** A tool that is neither ours, nor one the adapter names as left over, nor a slip
   * (`isSlip`) is a hole in the boundary, in this session and in every other. */
  private refuseStray(
    turn: Turn,
    tools: readonly Pick<CliCall, "tool" | "ours">[],
    did: string,
  ): void {
    const { leftTools } = this.keeper.adapter;
    const stray = tools.find(
      (t) => !t.ours && !leftTools.some((left) => left.tool === t.tool) && !this.isSlip(turn, t),
    );
    if (stray !== undefined)
      this.endRun(turn, {
        kind: "other",
        text: `it ${did} that is not QuickReview's (${stray.tool}), so the run was ended`,
      });
  }

  /** Is this one of our own tools, asked for by the name our instructions have for it and
   * not by the CLI's? Then nothing ran: the CLI says that there is no such tool, as pi
   * does, and the model asks again. Only its own list shows that it has none of that name,
   * so without a list, or for any other name, the call counts as a hole. */
  private isSlip(turn: Turn, { tool }: Pick<CliCall, "tool">): boolean {
    return (
      this.o.tools.includes(tool) &&
      turn.listed !== undefined &&
      !turn.listed.some((t) => !t.ours && t.tool === tool)
    );
  }

  /** End this turn, if nothing has, and the run with it. */
  private endRun(turn: Turn, why: CliFailure): void {
    this.end(turn, { stopReason: "error", text: failureText(why) });
    this.keeper.stop(why);
  }

  /** End a turn: its calls are aborted at once, for a CLI that is stopped takes none
   * back, and its process is stopped. */
  private end(turn: Turn, how: Ending): void {
    // A turn the CLI has ended already stays as it ended; only its process may go.
    if (turn.end === undefined) turn.ending ??= how;
    void this.server.abortCalls();
    turn.proc?.stop();
  }

  /** The run is over: `why` is what this session's turn ends with. */
  endWith(why: CliFailure): void {
    this.waiting?.abort();
    if (this.turn !== null) this.end(this.turn, { stopReason: "error", text: failureText(why) });
  }

  /** The run has no money left: the lead's turn ends, and says so. One that is over, or
   * whose answer is in and only its process is not gone yet, keeps its outcome. */
  endAtLimit(): void {
    if (this.turn === null || this.turn.end !== undefined) return;
    this.ranOut = true;
    this.end(this.turn, { stopReason: "aborted", text: AT_LIMIT });
  }

  async abort(): Promise<void> {
    this.waiting?.abort();
    const { turn } = this;
    if (turn === null) return;
    this.end(turn, { stopReason: "aborted", text: undefined });
    await turn.settled;
  }

  dispose(): void {
    this.closed ??= (async () => {
      await this.abort();
      await this.server.close();
      this.keeper.released(this);
    })();
  }

  /** What the turn cost, null when nobody said. */
  private costOf(turn: Turn): number | null {
    // Never started, so nothing was asked of a model.
    if (turn.proc?.pid === undefined) return 0;
    const { end } = turn;
    if (end === undefined || end.costUsd === null || this.keeper.adapter.lacks.cost !== undefined)
      return null;
    if (end.totals === "turn") return end.costUsd;
    const cost = share(end.costUsd, this.before.costUsd);
    this.before.costUsd = end.costUsd;
    return cost;
  }

  /** The tokens the turn's end tells, as this turn's. */
  private tokensOf(turn: Turn): CliTokens | null {
    const { end } = turn;
    if (end === undefined || end.tokens === null || end.totals === "turn")
      return end?.tokens ?? null;
    const now = end.tokens;
    const was = this.before.tokens ?? NO_TOKENS;
    this.before.tokens = now;
    const whole = sumOf(now) < sumOf(was);
    const of = (field: keyof CliTokens): number =>
      whole ? now[field] : Math.max(0, now[field] - was[field]);
    return {
      input: of("input"),
      output: of("output"),
      cacheRead: of("cacheRead"),
      cacheWrite: of("cacheWrite"),
    };
  }

  /** Tell how the turn ended, and count it. The failure is one we did not cause. */
  private finish(
    turn: Turn,
    exit: CliExit,
    costUsd: number | null,
    handed: number | null,
  ): CliFailure | null {
    const { end, ending } = turn;
    const failure = ending === undefined ? this.failureOf(turn, exit, handed) : null;
    if (ending === undefined) {
      if (end?.ok === true && failure === null) this.cli.answered = true;
      if (end?.ok === false && end.capped === true) this.ranOut = true;
    }
    const text = failure === null ? ending?.text : failureText(failure);
    turn.events.finish({
      stopReason: failure !== null ? "error" : (ending?.stopReason ?? "stop"),
      ...(text !== undefined ? { errorMessage: text } : {}),
      text: end?.text ?? "",
      tokens: this.tokensOf(turn),
      costUsd,
    });
    const tokens = turn.events.tokens ?? NO_TOKENS;
    this.spent.input += tokens.input;
    this.spent.output += tokens.output;
    this.spent.cacheRead += tokens.cacheRead;
    this.spent.costUsd += costUsd ?? 0;
    this.spent.unknown ||= costUsd === null;
    return failure;
  }

  /** Why a turn that ended by itself has no answer; null when it has one. */
  private failureOf(turn: Turn, exit: CliExit, handed: number | null): CliFailure | null {
    const { adapter } = this.keeper;
    const { end } = turn;
    // An answer with no message before it: were our tools there?
    if (end?.ok === true) return this.toolsMissing(turn);
    if (end?.capped === true)
      return {
        kind: "other",
        text: `this session used up its part of the spend limit (${usd(handed)})`,
      };
    const said = end?.failure ?? turn.failure;
    if (said !== undefined) return said;
    if (end !== undefined)
      return { kind: "other", text: end.text.trim() || `${adapter.name} ended without an answer` };
    if (turn.proc?.pid === undefined)
      return { kind: "other", text: `${adapter.name} could not be started: ${exit.stderr}` };
    const known = adapter.failure(exit);
    if (known !== null) return known;
    const how = exit.signal !== null ? `on ${exit.signal}` : `with exit code ${exit.code}`;
    const last = stderrExcerpt(exit.stderr);
    return {
      kind: "other",
      text: `${adapter.name} ended ${how} and gave no answer${last === "" ? "" : `: ${last}`}`,
    };
  }

  private record(message: unknown): void {
    try {
      this.o.log.append(message);
    } catch (e) {
      // The record is for reading later: losing it must not lose the review.
      if (!this.recordFailed)
        this.keeper.log(`the session's record cannot be written: ${String(e)}`);
      this.recordFailed = true;
    }
  }

  private emit(event: AgentSessionEvent): void {
    for (const listener of [...this.listeners]) {
      try {
        listener(event);
      } catch {
        // a listener's failure is not the session's
      }
    }
  }
}

/** "at 18:00", with the day when it is not today. */
function resetClock(at: number, now = new Date()): string {
  const d = new Date(at);
  if (Number.isNaN(d.getTime())) return "later";
  const two = (n: number): string => String(n).padStart(2, "0");
  const time = `at ${two(d.getHours())}:${two(d.getMinutes())}`;
  if (d.toDateString() === now.toDateString()) return time;
  return `on ${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${time}`;
}
