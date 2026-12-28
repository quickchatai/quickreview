// sdkRuntime: the runtime port (port.ts) hosted in-process on a session host
// (sessionhost.ts): the pi SDK through PiHost (pisdk.ts, the only module that
// builds an SDK session), or a host that runs its sessions some other way.
//
// One session is one live HostSession. Turns run one at a time, in order: the
// first is `prompt`, each later one a `followUp` that waits behind the turn in
// flight, and a `steer` goes into the turn in flight through pi's own steering
// queue (the one thing a process runtime cannot do).
//
// The main session is file-backed: with `sessionFile` in the spec the JSONL is
// written at exactly that path (or under `sessionDir`, where pi names the file),
// so a finished session opens in pi and resumes by id. Without either it is in
// memory and `sessionFile` is null.
//
// `subscribe` and the events file carry the stream a `pi --mode json` child
// prints, line for line: the session header first, then every session event as
// JSON, with the `message_update` and `tool_execution_update` re-emissions left
// out (they restate a whole transcript on each update). The spend and the dollar cap read the same events, so
// bench/aacr.ts parses a file from either runtime unchanged. What pi itself
// prints to stdout in that mode is only this stream; nothing else is faked.

import {
  appendFileSync,
  closeSync,
  createWriteStream,
  existsSync,
  openSync,
  readFileSync,
} from "node:fs";
import type { WriteStream } from "node:fs";
import { calculateCost } from "@earendil-works/pi-ai";
import type { AgentSessionEvent } from "@earendil-works/pi-coding-agent";
import { splitModelSpec, type ThinkingLevel } from "../reviewconfig.js";
import { TurnBudget, type BudgetReason } from "./budget.js";
import { usageCost } from "../pricing.js";
import { trackSession } from "./livesessions.js";
import type { HostSessionSpec } from "./pisdk.js";
import {
  RuntimeUnsupportedError,
  type CompactOutcome,
  type Delivery,
  type LateTurnOptions,
  type Runtime,
  type RuntimeSession,
  type SessionEvent,
  type SessionSpec,
  type SessionStats,
  type SubscribeOptions,
  type TurnOptions,
  type TurnResult,
} from "./port.js";
import type { HostSession, SessionHost } from "./sessionhost.js";

/** What only the route knows about a session, beyond the port's plain data: the
 * extension factories and tools it carries (P3's factories, the lens tool), the
 * tool allowlist those tools join, the model's bash environment, the context
 * files it hands over as data, the thinking level, and text appended to pi's own
 * system prompt (a leaf's body). Called once per session. A field here wins over
 * the spec's own. */
export type SessionExtras = Pick<
  HostSessionSpec,
  | "extensions"
  | "customTools"
  | "tools"
  | "agentsFiles"
  | "bashEnv"
  | "inheritFds"
  | "thinkingLevel"
  | "appendSystemPrompt"
>;

export interface SdkRuntimeOptions {
  /** The route's own pieces for a spec. Without it a spec that names
   * `extensions` (paths) is refused: an SDK session loads factories, not files. */
  extras?: (spec: SessionSpec) => SessionExtras;
  /** The last resort of a turn's budget, when its abort and its dispose both
   * failed to end it (packages/pi-plugin/src/engine/budget.ts). A host that owns its process
   * passes one that exits it; omitted, the abort and dispose are all a wedged
   * turn gets, and the process is left to its owner. */
  backstop?: (reason: BudgetReason) => void;
}

/** Grace between a hit limit's abort and the dispose that follows it. */
const GRACE_MS = { cap: 5_000, timeout: 15_000 };

/** The lines `pi --mode json` writes that carry no information a reader wants and
 * grow with the transcript. */
function isUpdate(event: AgentSessionEvent): boolean {
  return event.type === "message_update" || event.type === "tool_execution_update";
}

const stripBom = (s: string): string => (s.charCodeAt(0) === 0xfeff ? s.slice(1) : s);

class SdkSession implements RuntimeSession {
  private readonly listeners = new Set<(event: SessionEvent) => void>();
  /** The listeners that also hear the update events. */
  private readonly updateListeners = new Set<(event: SessionEvent) => void>();
  private readonly events: WriteStream;
  private readonly unsubscribe: () => void;
  /** The turn in flight and everything queued behind it. */
  private tail: Promise<unknown> = Promise.resolve();
  private pending = 0;
  private prompted = false;
  private disposed = false;
  private turns = 0;
  private spentUsd = 0;
  private last: TurnResult | null = null;
  private budget: TurnBudget | null = null;
  /** Spend charged while no turn was in flight (a warm-up that finished before
   * the first prompt): the next turn's budget counts it from its start. */
  private charged: SessionEvent[] = [];
  private stopped = false;
  /** A turn's body is executing (an abort now reaches pi). */
  private running = false;
  /** An abort arrived while queued turns had not started: the next one must not run. */
  private abortQueued = false;
  private streamError: string | null = null;
  /** The error text of the turn's last assistant message when the provider
   * ended it as an error (pi resolves the prompt for that, it does not throw). */
  private providerError: string | null = null;
  private headerWritten = false;
  /** Forgets this session in the live registry (a signal handler stops what is there). */
  private readonly untrack: () => void;

  constructor(
    private readonly spec: SessionSpec,
    private readonly session: HostSession,
    /** A reopened session: its history is the first turn, so a message may
     * follow it with no prompt. */
    private readonly resumed = false,
    private readonly backstop: (reason: BudgetReason) => void = () => {},
  ) {
    this.events = createWriteStream(spec.eventsFile, { flags: "a" });
    // A full disk must end THIS turn as a recorded failure, not throw out of the
    // process: the same contract runPi has.
    this.events.on("error", (e) => {
      this.streamError = String(e);
      void this.abort();
    });
    this.unsubscribe = session.subscribe((event) => this.onEvent(event));
    this.untrack = trackSession(this);
  }

  get id(): string {
    return this.session.sessionId;
  }

  get sessionFile(): string | null {
    const file = this.session.sessionFile;
    // pi writes the file from the first user message on.
    return file !== undefined && existsSync(file) ? file : null;
  }

  async prompt(text: string, options?: TurnOptions): Promise<TurnResult> {
    if (this.prompted)
      throw new RuntimeUnsupportedError("a second prompt (a session continues by followUp)");
    this.prompted = true;
    // The process runtime hands the first message to pi on stdin, and pi trims
    // piped stdin (main.js readPipedStdin): the provider sees the trimmed text.
    // A follow-up rides `-p`, which pi does not trim, so only this one is.
    return this.turn(text.trim(), options);
  }

  async followUp(text: string, options?: LateTurnOptions): Promise<Delivery> {
    if (!this.prompted && !this.resumed) throw new Error("followUp before the first prompt");
    this.prompted = true;
    const run = this.turn(text, options);
    if (this.pending > 1) {
      // A turn is in flight: this one runs behind it, and `result` settles with it
      // (a later turn replaces it as stats().last).
      run.catch(() => {});
      return { status: "queued", result: run };
    }
    return { status: "handled", result: await run };
  }

  async steer(text: string, options?: LateTurnOptions): Promise<Delivery> {
    // Nothing running: there is no turn to steer, so the message starts one.
    if (this.pending === 0 || this.disposed) return this.followUp(text, options);
    try {
      await this.session.steer(text);
    } catch (e) {
      // A host that cannot reach a running turn says so by type.
      if (e instanceof RuntimeUnsupportedError) return { status: "unsupported", reason: e.message };
      throw e;
    }
    return { status: "queued" };
  }

  async compact(limits?: TurnOptions): Promise<CompactOutcome> {
    if (this.disposed) return { status: "failed", reason: "session disposed" };
    // Behind the turn in flight and everything queued after it, and in the
    // chain itself: pi refuses a prompt while it compacts, so a later turn must
    // queue behind the summary, not start over it.
    this.pending++;
    const run = this.tail.then(() => this.compactNow(limits));
    const settled = (): void => {
      this.pending--;
    };
    this.tail = run.then(settled, settled);
    return run;
  }

  private async compactNow(limits?: TurnOptions): Promise<CompactOutcome> {
    if (this.disposed) return { status: "failed", reason: "session disposed" };
    // The summary is a paid request: inside the caller's budget, never past it.
    const timeoutMs = limits?.timeoutMs;
    if (timeoutMs !== undefined && timeoutMs <= 0)
      return { status: "skipped", reason: "no wall clock is left for a summary" };
    if (limits?.capUsd !== undefined) {
      const left = Math.max(0, limits.capUsd);
      const most = this.summaryCeilingUsd();
      if (most === null)
        return {
          status: "skipped",
          reason: "the summary's cost cannot be bounded (no priced model or context size)",
        };
      if (left <= 0 || most > left)
        return {
          status: "skipped",
          reason: `the summary may cost up to $${most.toFixed(2)}, and $${left.toFixed(2)} left of the cap cannot cover it`,
        };
    }
    let timedOut = false;
    const timer =
      timeoutMs === undefined
        ? undefined
        : setTimeout(() => {
            timedOut = true;
            this.session.abortCompaction();
          }, timeoutMs);
    timer?.unref?.();
    try {
      const result = await this.session.compact();
      // The summary's spend, metered as a turn's is: under a cap
      // (budget.ts `TurnBudget`, which meters nothing without one).
      if (limits?.capUsd !== undefined) this.spentUsd += usageCost(result.usage?.cost);
      return { status: "compacted", tokensBefore: result.tokensBefore };
    } catch (e) {
      return {
        status: "failed",
        reason: timedOut
          ? "the wall clock ran out during the summary"
          : e instanceof Error
            ? e.message
            : String(e),
      };
    } finally {
      clearTimeout(timer);
    }
  }

  /** The most a summary can cost, before it is asked: the context it reads
   * (pi's estimate; the model's window when pi has none) and the model's whole
   * output limit (pi asks the summary with no lower one), at the model's
   * catalog price, tiers included (pi-ai's own pricing). Null when there is no
   * model or no size to price. */
  private summaryCeilingUsd(): number | null {
    const model = this.session.model;
    if (!model) return null;
    const input = this.session.getContextUsage()?.tokens ?? model.contextWindow;
    const output = model.maxTokens;
    if (!Number.isFinite(input) || !(input >= 0) || !Number.isFinite(output) || !(output > 0))
      return null;
    const cost = calculateCost(model, {
      input,
      output,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: input + output,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    });
    return Number.isFinite(cost.total) ? cost.total : null;
  }

  async abort(): Promise<void> {
    if (this.pending === 0) return;
    this.stopped = true;
    // Queued but not started: pi has nothing to abort yet, and the turn's start
    // would clear `stopped`, so the cancel is remembered for it.
    if (!this.running) this.abortQueued = true;
    await this.session.abort().catch(() => {});
  }

  charge(event: SessionEvent): void {
    if (this.budget) this.budget.observe(event);
    else this.charged.push(event);
  }

  subscribe(listener: (event: SessionEvent) => void, options?: SubscribeOptions): () => void {
    this.listeners.add(listener);
    if (options?.updates) this.updateListeners.add(listener);
    return () => {
      this.listeners.delete(listener);
      this.updateListeners.delete(listener);
    };
  }

  stats(): SessionStats {
    return { turns: this.turns, busy: this.pending > 0, spentUsd: this.spentUsd, last: this.last };
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    this.untrack();
    // Queued follow-ups fail fast (disposed); the running turn is aborted.
    await this.abort();
    await this.tail.catch(() => {});
    this.unsubscribe();
    try {
      this.session.dispose();
    } catch {
      // already disposed (the host's own sweep, a budget's dispose step)
    }
    await new Promise<void>((resolve) => this.events.end(resolve));
  }

  /** Queue one turn behind whatever is in flight. Options given as a function
   * are read when the turn starts, once everything ahead of it has settled. */
  private turn(text: string, late: LateTurnOptions | undefined): Promise<TurnResult> {
    if (this.disposed) return Promise.reject(new Error("session disposed"));
    const spec = this.spec;
    this.pending++;
    const run = this.tail.then(async (): Promise<TurnResult> => {
      if (this.disposed) return { code: null, timedOut: false, streamError: "disposed" };
      if (this.abortQueued) {
        this.abortQueued = false;
        return { code: null, timedOut: false, streamError: "aborted before the turn started" };
      }
      const options = typeof late === "function" ? late() : late;
      this.running = true;
      let r: TurnResult;
      try {
        r = await this.runTurn(
          text,
          options?.timeoutMs ?? spec.limits.timeoutMs,
          options?.capUsd ?? spec.limits.capUsd,
        );
      } finally {
        this.running = false;
      }
      this.turns++;
      this.spentUsd += r.spentUsd ?? 0;
      this.last = r;
      return r;
    });
    const settled = (): void => {
      this.pending--;
    };
    this.tail = run.then(settled, settled);
    return run;
  }

  private async runTurn(
    text: string,
    timeoutMs: number,
    capUsd: number | undefined,
  ): Promise<TurnResult> {
    this.stopped = false;
    this.providerError = null;
    const budget = new TurnBudget(
      {
        abort: () => this.session.abort(),
        dispose: async () => this.session.dispose(),
      },
      { timeoutMs, capUsd, graceMs: GRACE_MS, backstop: this.backstop },
    );
    this.budget = budget;
    for (const event of this.charged.splice(0)) budget.observe(event);
    this.writeHeader();
    // A session that holds its cap itself is told it before each turn: the
    // follow-up's is what the round has left.
    this.session.ownCap?.set(capUsd);
    let failure: string | null = null;
    try {
      await this.session.prompt(text);
    } catch (e) {
      failure = e instanceof Error ? e.message : String(e);
      appendFileSync(this.spec.stderrFile, `${failure}\n`);
    } finally {
      budget.end();
      this.budget = null;
    }
    // Callers read the events file the moment the turn resolves: every line
    // written so far must be on disk by then.
    await new Promise<void>((resolve) => this.events.write("", () => resolve()));
    const tripped = budget.tripped;
    const ranOut = this.session.ownCap?.hit() === true;
    if (failure === null && this.providerError !== null) {
      failure = this.providerError;
      appendFileSync(this.spec.stderrFile, `${String(failure)}\n`);
    }
    return {
      // No exit status in process: 0 when the turn ran to its end, null when it
      // was stopped (by us, or a limit), 1 when pi refused or failed it.
      code: tripped !== null || ranOut || this.stopped ? null : failure !== null ? 1 : 0,
      timedOut: tripped === "timeout",
      streamError: this.streamError,
      spentUsd: budget.spentUsd,
      capped: tripped === "cap" || ranOut,
    };
  }

  /** The session header leads the stream, as it leads `pi --mode json`'s stdout. */
  private writeHeader(): void {
    if (this.headerWritten) return;
    this.headerWritten = true;
    const header = this.session.sessionManager.getHeader();
    if (header) this.write(JSON.stringify(header));
  }

  private onEvent(event: AgentSessionEvent): void {
    // The cap reads the lens children's spend off the updates, so it sees them;
    // the file and the listeners do not. A session that holds its cap itself
    // prices a message when the turn is over: counted, with nothing to stop.
    if (
      this.session.ownCap !== undefined &&
      event.type === "message_end" &&
      event.message.role === "assistant"
    )
      this.budget?.count(event);
    else this.budget?.observe(event);
    if (event.type === "message_end") {
      const m = event.message as { role?: unknown; stopReason?: unknown; errorMessage?: unknown };
      if (m.role === "assistant")
        this.providerError =
          m.stopReason === "error"
            ? typeof m.errorMessage === "string" && m.errorMessage !== ""
              ? m.errorMessage
              : "the provider returned an error"
            : null;
    }
    if (isUpdate(event)) {
      // Not written, and not parsed: an update listener reads the event itself.
      for (const l of this.updateListeners) {
        try {
          l(event);
        } catch {
          // a listener's failure is not the session's
        }
      }
      return;
    }
    this.write(JSON.stringify(event));
  }

  private write(line: string): void {
    this.events.write(line + "\n");
    if (this.listeners.size === 0) return;
    let parsed: SessionEvent;
    try {
      parsed = JSON.parse(line) as SessionEvent;
    } catch {
      return;
    }
    for (const l of this.listeners) {
      try {
        l(parsed);
      } catch {
        // a listener's failure is not the session's
      }
    }
  }
}

/** The level the host's route carries (its pin's `:level`), or null: no
 * route, or a route that names none. A host with no route says so when the
 * session is made, not here. */
async function routeLevel(host: SessionHost): Promise<string | null> {
  try {
    const routed = await host.route();
    return routed.ok ? routed.route.thinking : null;
  } catch {
    return null;
  }
}

/** The runtime that drives `host`'s sessions from this process. */
export function sdkRuntime(host: SessionHost, options: SdkRuntimeOptions = {}): Runtime {
  /** One session from a spec, new or reopened. `persist` is the one place the
   * two differ. */
  async function open(
    spec: SessionSpec,
    persist: HostSessionSpec["persist"],
    resumed: boolean,
  ): Promise<RuntimeSession> {
    if (!options.extras && spec.extensions && spec.extensions.length > 0)
      // An SDK session loads extension factories, which a route hands it; a
      // path would mean an unrelated loader. Refused, never dropped.
      throw new RuntimeUnsupportedError("extension paths on an SDK session (pass factories)");
    // The two files exist from the start, as they do for a spawned pi.
    for (const f of [spec.eventsFile, spec.stderrFile]) closeSync(openSync(f, "a"));
    // `provider/id:level` is pi's spelling of a model and its thinking level
    // (--model takes it whole); the host takes them apart. A spec with no
    // model part (`""`, `":high"`) is the host's route, and one that names no
    // level either takes the level the route's pin named, when it named one
    // (`--model provider/id:high` on a config that pins nothing).
    const { model, thinking } = splitModelSpec(spec.model);
    const level = thinking ?? (model === "" ? await routeLevel(host) : null);
    const hostSpec: HostSessionSpec = {
      cwd: spec.cwd,
      env: spec.env,
      model,
      ...(level ? { thinkingLevel: level as ThinkingLevel } : {}),
      ...(spec.systemPromptFile !== undefined
        ? { systemPrompt: stripBom(readFileSync(spec.systemPromptFile, "utf8")) }
        : {}),
      ...(spec.agentsFiles ? { agentsFiles: spec.agentsFiles } : {}),
      ...(spec.tools ? { tools: spec.tools } : {}),
      ...(persist ? { persist } : {}),
      // Known when the session is made, since its lenses start before its first turn.
      ...(spec.limits.capUsd !== undefined ? { capUsd: spec.limits.capUsd } : {}),
      onExtensionError: (e) =>
        appendFileSync(spec.stderrFile, `Extension error (${e.extensionPath}): ${e.error}\n`),
      ...options.extras?.(spec),
    };
    return new SdkSession(spec, await host.makeSession(hostSpec), resumed, options.backstop);
  }

  return {
    create(spec) {
      if (spec.sessionFile !== undefined && spec.sessionDir !== undefined)
        return Promise.reject(new Error("a spec names a sessionFile or a sessionDir, not both"));
      return open(
        spec,
        spec.sessionFile !== undefined
          ? { sessionFile: spec.sessionFile }
          : spec.sessionDir !== undefined
            ? { sessionDir: spec.sessionDir }
            : undefined,
        false,
      );
    },
    resume(sessionFile, spec) {
      // SessionManager.open on the existing JSONL: the same id (the provider's
      // cache key), later turns appended to the same file. The file is named by
      // the argument; a spec that names another one, or a directory, is a bug.
      if (spec.sessionDir !== undefined)
        return Promise.reject(new Error("a resume names its file, not a sessionDir"));
      if (spec.sessionFile !== undefined && spec.sessionFile !== sessionFile)
        return Promise.reject(
          new Error(`a resume of ${sessionFile} cannot name another sessionFile`),
        );
      return open(spec, { resumeFile: sessionFile }, true);
    },
    stopped: () => host.stopped?.() ?? null,
  };
}
