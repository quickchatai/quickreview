// One turn of a CLI told as a pi session tells it: the same events, in the same
// order, and the same messages in the session's record. Everything that reads a
// round (its spend, its stages, the live log, the coverage) reads these and does
// not know which engine it was.
//
// Two sources meet here. The CLI's output says what the model said and which calls
// it asked for. Our tool server sees the calls themselves, with their real arguments
// and results, and often before the message that asks for them is complete: a CLI may
// start a call while the message still streams. So a call that comes first waits, with
// all it does, until its message is out. There is no time limit on that: a message can
// take many seconds more, and only a queue keeps the order.
import type { AgentSessionEvent } from "@earendil-works/pi-coding-agent";
import type { ToolResult } from "@quickchatai/pi-quickreview/src/engine/pisdk.js";
import type { CliCall, CliTokens } from "./contract.js";
import type { ToolCall } from "./toolserver.js";

export type StopReason = "stop" | "toolUse" | "error" | "aborted";

/** A model message on its way out. */
interface Draft {
  text: string;
  readonly tokens: CliTokens | null;
  /** Its `message_start` is out. */
  readonly begun: boolean;
  readonly at: number;
  /** The model call failed, in these words. */
  readonly error?: string;
}

/** A call the server has seen. */
interface SeenCall {
  readonly call: ToolCall;
  readonly at: number;
  /** The id it is told under: the one in its message. */
  id: string;
  /** Its message is out, so what it does is told at once. */
  out: boolean;
  readonly waiting: (() => void)[];
}

/** A call of a message that is out, which the server has not seen yet. */
interface OwedCall {
  readonly id: string;
  /** The CLI sends this same id with the call. */
  readonly byId: boolean;
  readonly tool: string;
  readonly args: string;
}

const NO_TOKENS: CliTokens = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
const draft = (text = "", tokens: CliTokens | null = null): Draft => ({
  text,
  tokens,
  begun: false,
  at: Date.now(),
});

/** Is `call` the one a message asked for? By the CLI's id, or, without one, by the
 * tool's name, and by the arguments too when `exactly`. */
const matches = (owed: OwedCall, call: ToolCall, exactly: boolean): boolean =>
  owed.byId
    ? owed.id === call.id
    : owed.tool === call.name && (!exactly || owed.args === JSON.stringify(call.args));

export interface TurnEventsOptions {
  /** Hears each event. It must not throw. */
  emit(event: AgentSessionEvent): void;
  /** Keeps each finished message. It must not throw. */
  record(message: unknown): void;
  /** Whose words the messages are. */
  readonly provider: string;
  model(): string;
  /** The CLI sends its own id with each call. */
  readonly callIds: boolean;
}

export class TurnEvents {
  /** Every message of the turn, as told. */
  private readonly messages: unknown[] = [];
  private readonly results: unknown[] = [];
  private streaming: Draft | null = null;
  /** A message with no call: the turn's last one, until something follows it. */
  private held: Draft | null = null;
  private readonly calls = new Map<ToolCall, SeenCall>();
  private queue: SeenCall[] = [];
  private owed: OwedCall[] = [];
  /** The CLI's ids of the calls in messages that are out. */
  private readonly asked = new Set<string>();
  /** How often the server has seen each id. */
  private readonly times = new Map<string, number>();
  private made = 0;
  /** The last words that are out and led to a call. */
  private beside = "";
  /** The words that are out since the last call was asked for: the answer, so far. */
  private answer = "";
  private retrying: number | null = null;
  private counted: CliTokens | null = null;

  constructor(private readonly o: TurnEventsOptions) {}

  /** The turn's tokens, from its messages (or, when none carried any, from its end);
   * null when nothing said. */
  get tokens(): CliTokens | null {
    return this.counted;
  }

  begin(text: string): void {
    this.emit({ type: "agent_start" });
    this.emit({ type: "turn_start" });
    this.keep({ role: "user", content: [{ type: "text", text }], timestamp: Date.now() });
  }

  delta(kind: "text" | "thinking", text: string): void {
    this.letGo();
    if (this.streaming === null) {
      this.streaming = { ...draft(), begun: true };
      this.emit({ type: "message_start", message: this.assistant(this.streaming, [], "stop") });
    }
    if (kind === "text") this.streaming.text += text;
    const partial = this.assistant(this.streaming, [], "stop");
    this.emit({
      type: "message_update",
      message: partial,
      assistantMessageEvent: { type: `${kind}_delta`, contentIndex: 0, delta: text, partial },
    });
  }

  /** One whole model message. `error`: the model call failed, in these words. */
  message(text: string, calls: readonly CliCall[], tokens: CliTokens | null, error?: string): void {
    this.letGo();
    this.endRetry(error);
    const { begun, at } = this.streaming ?? draft();
    this.streaming = null;
    // An error's own words are not an answer of the model's.
    const said: Draft = {
      text: error === undefined ? text : "",
      tokens,
      begun,
      at,
      ...(error !== undefined ? { error } : {}),
    };
    if (calls.length === 0) {
      this.held = said;
      return;
    }
    const asked = calls.map((c) => ({
      ...c,
      id: c.id ?? `call_${++this.made}`,
      byId: c.id !== null && this.o.callIds,
    }));
    this.beside = said.text || this.answer || this.beside;
    this.answer = "";
    this.send(said, asked, "toolUse");
    for (const { id, byId, tool, ours, args } of asked) {
      if (!ours) continue;
      if (byId) this.asked.add(id);
      const owed = { id, byId, tool, args: JSON.stringify(args ?? {}) };
      const seen =
        this.queue.find((c) => matches(owed, c.call, true)) ??
        this.queue.find((c) => matches(owed, c.call, false));
      if (seen === undefined) this.owed.push(owed);
      else {
        this.queue = this.queue.filter((c) => c !== seen);
        this.release(seen, id);
      }
    }
  }

  retry(attempt: number, error: string): void {
    this.letGo();
    this.retrying = attempt;
    this.emit({
      type: "auto_retry_start",
      attempt,
      maxAttempts: attempt,
      delayMs: 0,
      errorMessage: error,
    });
  }

  /** The CLI shortened its own context. */
  compaction(): void {
    this.letGo();
    const reason = "threshold";
    this.emit({ type: "compaction_start", reason });
    this.emit({
      type: "compaction_end",
      reason,
      result: undefined,
      aborted: false,
      willRetry: false,
    });
  }

  callStarted(call: ToolCall): void {
    // A CLI may run a call a second time under its one id: to a reader, another call.
    const times = (this.times.get(call.id) ?? 0) + 1;
    this.times.set(call.id, times);
    const id = times === 1 ? call.id : `${call.id}#${times}`;
    const seen: SeenCall = { call, at: Date.now(), id, out: false, waiting: [] };
    this.calls.set(call, seen);
    const owed =
      this.owed.find((c) => matches(c, call, true)) ??
      this.owed.find((c) => matches(c, call, false));
    if (owed !== undefined) {
      this.owed = this.owed.filter((c) => c !== owed);
      this.release(seen, owed.id);
    } else if (this.asked.has(call.id)) this.release(seen, id);
    else this.queue.push(seen);
    this.tell(seen, () =>
      this.emit({
        type: "tool_execution_start",
        toolCallId: seen.id,
        toolName: call.name,
        args: call.args,
      }),
    );
  }

  callUpdated(call: ToolCall, partialResult: unknown): void {
    const seen = this.calls.get(call);
    if (seen === undefined) return;
    this.tell(seen, () =>
      this.emit({
        type: "tool_execution_update",
        toolCallId: seen.id,
        toolName: call.name,
        args: call.args,
        partialResult,
      }),
    );
  }

  callEnded(call: ToolCall, result: ToolResult): void {
    const seen = this.calls.get(call);
    if (seen === undefined) return;
    this.calls.delete(call);
    const timestamp = Date.now();
    const durationMs = timestamp - seen.at;
    this.tell(seen, () => {
      const { isError, ...rest } = result;
      this.emit({
        type: "tool_execution_end",
        toolCallId: seen.id,
        toolName: call.name,
        result: rest,
        isError,
        durationMs,
      });
      const message = {
        role: "toolResult",
        toolCallId: seen.id,
        toolName: call.name,
        content: result.content,
        details: result.details,
        isError,
        timestamp,
      };
      this.results.push(message);
      this.keep(message);
    });
  }

  /**
   * The turn is over, and so is every call of it. Its last message goes out with what
   * the turn cost (null: not told), the only one that carries a cost. `text` and
   * `tokens` are the CLI's closing words and figures, used where no message had them.
   */
  finish(end: {
    stopReason: StopReason;
    errorMessage?: string;
    text: string;
    tokens: CliTokens | null;
    costUsd: number | null;
  }): void {
    let last = this.held ?? this.streaming ?? draft();
    if (this.queue.length > 0) {
      // Calls whose message never came, as the turn was cut while it streamed.
      const cut = this.streaming ?? draft();
      const waiting = this.queue;
      this.queue = [];
      const asked = waiting.map((c) => ({ id: c.id, tool: c.call.name, args: c.call.args }));
      this.send(cut, asked, "toolUse");
      for (const seen of waiting) this.release(seen, seen.id);
      last = this.held ?? draft();
    }
    if (end.stopReason === "stop") last.text = this.closing(last, end.text);
    this.held = this.streaming = null;
    this.endRetry(end.errorMessage);
    const tokens = last.tokens ?? (this.counted === null ? end.tokens : null);
    const message = this.send({ ...last, tokens }, [], end.stopReason, {
      costUsd: end.costUsd,
      ...(end.errorMessage !== undefined ? { errorMessage: end.errorMessage } : {}),
    });
    this.emit({ type: "turn_end", message, toolResults: this.results });
    this.emit({ type: "agent_end", messages: this.messages, willRetry: false });
    this.emit({ type: "agent_settled", aborted: end.stopReason === "aborted" });
  }

  /**
   * What the last message of a turn that ended well says: `last`, when that is whole.
   * Else the CLI's closing words, unless they only repeat words that led to a call.
   * Else what was said of `last`, or the answer, though it is out already: something that
   * was no answer came after it (a compaction, an empty piece of a message), and whoever
   * wants a turn's answer reads its last message. Better said twice than lost.
   */
  private closing(last: Draft, said: string): string {
    if (last === this.held && last.text.trim() !== "") return last.text;
    if (said.trim() !== "" && said.trim() !== this.beside.trim()) return said;
    return last.text.trim() !== "" ? last.text : this.answer;
  }

  /** Something follows the held message, so it may not be the last. */
  private letGo(): void {
    const held = this.held;
    this.held = null;
    if (held === null) return;
    if (held.text.trim() !== "") this.answer = held.text;
    if (held.error === undefined) this.send(held, [], "stop");
    else this.send(held, [], "error", { errorMessage: held.error });
  }

  private endRetry(error: string | undefined): void {
    if (this.retrying === null) return;
    const attempt = this.retrying;
    this.retrying = null;
    this.emit({
      type: "auto_retry_end",
      success: error === undefined,
      attempt,
      ...(error !== undefined ? { finalError: error } : {}),
    });
  }

  private release(seen: SeenCall, id: string): void {
    seen.id = id;
    seen.out = true;
    for (const step of seen.waiting.splice(0)) step();
  }

  private tell(seen: SeenCall, step: () => void): void {
    if (seen.out) step();
    else seen.waiting.push(step);
  }

  /** Send a model message out, start and end. */
  private send(
    m: Draft,
    calls: readonly { id: string; tool: string; args: unknown }[],
    stopReason: StopReason,
    end: { costUsd?: number | null; errorMessage?: string } = {},
  ): unknown {
    const message = this.assistant(m, calls, stopReason, end);
    if (!m.begun) this.emit({ type: "message_start", message });
    if (m.tokens !== null) {
      const sum = this.counted ?? NO_TOKENS;
      this.counted = {
        input: sum.input + m.tokens.input,
        output: sum.output + m.tokens.output,
        cacheRead: sum.cacheRead + m.tokens.cacheRead,
        cacheWrite: sum.cacheWrite + m.tokens.cacheWrite,
      };
    }
    this.messages.push(message);
    // pi reads the record back and expects a cost on every message.
    this.o.record(this.assistant(m, calls, stopReason, { ...end, costUsd: end.costUsd ?? 0 }));
    this.emit({ type: "message_end", message });
    return message;
  }

  /** A model message in pi's shape. A cost that is absent was not this message's to
   * say; one that is null is unknown. */
  private assistant(
    m: Draft,
    calls: readonly { id: string; tool: string; args: unknown }[],
    stopReason: StopReason,
    end: { costUsd?: number | null; errorMessage?: string } = {},
  ): unknown {
    const t = m.tokens ?? NO_TOKENS;
    const { costUsd, errorMessage } = end;
    return {
      role: "assistant",
      content: [
        ...(m.text !== "" ? [{ type: "text", text: m.text }] : []),
        ...calls.map((c) => ({
          type: "toolCall",
          id: c.id,
          name: c.tool,
          arguments: c.args ?? {},
        })),
      ],
      api: this.o.provider,
      provider: this.o.provider,
      model: this.o.model(),
      usage: {
        input: t.input,
        output: t.output,
        cacheRead: t.cacheRead,
        cacheWrite: t.cacheWrite,
        totalTokens: t.input + t.output + t.cacheRead + t.cacheWrite,
        ...(costUsd !== undefined
          ? { cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: costUsd } }
          : {}),
      },
      stopReason,
      ...(errorMessage !== undefined ? { errorMessage } : {}),
      timestamp: m.at,
    };
  }

  /** A message of the user's or a tool's: whole from the start. */
  private keep(message: unknown): void {
    this.messages.push(message);
    this.o.record(message);
    this.emit({ type: "message_start", message });
    this.emit({ type: "message_end", message });
  }

  private emit(event: { type: AgentSessionEvent["type"] } & Record<string, unknown>): void {
    this.o.emit(event as unknown as AgentSessionEvent);
  }
}
