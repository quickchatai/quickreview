// What a review cost in dollars, the way pi prices it: the running price of a
// pi event stream, and how a spend that is partly unknown is said. Core: a
// round prices its own case dir with `eventsCost`, and a turn's dollar cap
// meters its stream with `EventCostMeter` (packages/pi-plugin/src/engine/budget.ts).
//
// pi prices every model call it makes (usage.cost on each assistant
// message_end, and a per-child total on each lens result): a round's cost is
// the sum over the main session and every lens pass.
//
// pi stamps a cost of 0 on a call of a model it has no price for, so a zero
// is not "free": a call that used tokens at a cost of exactly 0 is UNPRICED,
// the meter counts it, and a measurement with any such call has no dollar
// figure at all (`costUsd` null), never the sum of the calls that had one.
// An engine other than pi that was not told what a call cost says so with a
// cost of null, which is unpriced as well.
// (The usage shape and the zero stamp are pi's: a message's usage.cost.total
// is a number, a lens child's usage.cost is its sum, and a model with no
// rates in pi's catalog is priced at 0 — VERIFY-ON-PIN.)
// No price table lives here: prices are pi's.
import { isLensTool, ledgerLineFrom, lensIdOf, lensResultsOf } from "./lensresult.js";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

/** A number, or 0 for anything that is not a finite one. */
export function finiteNumber(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

/** Child usage accepts either a scalar cost or a total-bearing object. */
export function usageCost(value: unknown): number {
  return finiteNumber(
    typeof value === "object" && value !== null ? (value as { total?: unknown }).total : value,
  );
}

const num = finiteNumber;

/** The token fields of a pi `usage` object, a lens child's and a message's. */
const TOKEN_FIELDS = ["input", "output", "cacheRead", "cacheWrite", "totalTokens"] as const;

/** Did this `usage` object record any tokens, in any field pi reports them in
 * (input, output, cacheRead, cacheWrite, totalTokens)? The one reading of
 * "the call used tokens" the meter here and the daemon's transcript
 * measurement (src/usage.ts) share. */
export function usedTokens(usage: unknown): boolean {
  if (typeof usage !== "object" || usage === null) return false;
  const u = usage as Record<string, unknown>;
  return TOKEN_FIELDS.some((k) => num(u[k]) > 0);
}

/** Is this `usage` object pi's stamp on a call it has no price for: tokens
 * used, at a cost of exactly 0? `cost` is a number (a lens child's sum) or an
 * assistant message's `{ total }`. A call with no tokens (one that failed
 * before the model answered) cost nothing, and a usage with no cost recorded
 * says nothing either way. */
export const isZeroPriced = (usage: unknown): boolean =>
  costOf(usage) === 0 && usedTokens(usage);

/** The same, for the sessions of any engine: a cost of null is an engine's own word
 * that it does not know, so that is unpriced, whatever the tokens say. */
export const isUnpricedUsage = (usage: unknown): boolean =>
  costOf(usage) === null || isZeroPriced(usage);

/** The cost in a `usage` object as it stands there; undefined when it has none. */
function costOf(usage: unknown): unknown {
  if (typeof usage !== "object" || usage === null) return undefined;
  const raw = (usage as Record<string, unknown>)["cost"];
  return typeof raw === "object" && raw !== null ? (raw as { total?: unknown }).total : raw;
}

/** Dollar rendering for the whole scan/setup family; a missing measurement
 * stays unknown. */
export const usd = (n: number | null): string => (n === null ? "unknown" : `$${n.toFixed(2)}`);
const usdText = usd;

/** A spend sum as every surface says it. `unknownRounds` is how many rounds
 * behind the sum recorded tokens and no price: `$X` with none, `$X + N rounds
 * unknown` with both, `unknown (N rounds)` when nothing was priced at all.
 * A count that is null or absent (a record written before the count existed)
 * is not a zero: the sum is said as it is, and nothing is claimed about the
 * rest. `basis` is said after the sum (`at list prices`); `part` is what the
 * sum is made of, a scan's cases for one. */
export function spendText(
  usd: number,
  unknownRounds?: number | null,
  basis = "",
  part = "round",
): string {
  const sum = `${usdText(usd)}${basis === "" ? "" : ` ${basis}`}`;
  const n = unknownRounds ?? 0;
  if (!(n > 0)) return sum;
  const rounds = `${n} ${part}${n === 1 ? "" : "s"}`;
  return usd > 0 ? `${sum} + ${rounds} unknown` : `unknown (${rounds})`;
}

/** A scan's words where a dollar figure would be a zero pi stamped on a model
 * it has no price for. */
export const NO_PRICE_NO_STOP = "no price for this model: no dollar stop";

/** The words for a run that was started with no dollar limit: a limit of
 * null, which is a choice and never a missing price (that is a zero). */
export const NO_DOLLAR_LIMIT = "no dollar limit";

/** Said after a plan's name, of a run on an engine: what it does when the plan starts to
 * bill for more use. `cap` is its dollar stop: null for none, and zero for one that can
 * stop nothing. Nothing where the host does not say, as on pi. */
export const whenBilledWords = (
  run: "review" | "scan",
  when: "stop" | "go" | undefined,
  cap: number | null,
): string =>
  when === undefined
    ? ""
    : `; when it starts to bill for more use, this ${run} ` +
      (when === "stop"
        ? "ends"
        : `goes on and is billed${cap !== null && cap > 0 ? `, up to ${usd(cap)}` : ""}`);

/** The stop a scan run is held to, as every surface says it: its dollar cap,
 * that it was started with none (null), or — a cap of zero, the total of
 * estimates measured on readings pi stamped at 0 — that there can be none. The
 * runner admits a zero-cap run's cases until it sees spend (scanrun.ts), so a
 * zero is never offered as "$0.00". */
export function hardStopWords(capUsd: number | null): string {
  if (capUsd === null) return NO_DOLLAR_LIMIT;
  return capUsd > 0 ? `hard stop ${usd(capUsd)}` : NO_PRICE_NO_STOP;
}

/** Did this scan run read its cases on a model pi has no price for? Every
 * call of such a model is stamped at exactly 0, so the run spent nothing it
 * could count: a case finished its reading at a cost of exactly 0, or the
 * run's own stop is 0 (its estimate was measured on such cases). A run that
 * counted any dollars is priced, and one with no dollar limit (null) says
 * nothing of its price by that. */
export function scanRanUnpriced(run: {
  cap_usd: number | null;
  spent_usd: number;
  cases: ReadonlyArray<{ status: string; cost_usd: number | null }>;
}): boolean {
  if (run.spent_usd > 0 || run.cases.length === 0) return false;
  return run.cap_usd === 0 || run.cases.some((c) => c.status === "done" && c.cost_usd === 0);
}

/** What the readers below look at of a scan run's case. */
type SpentCase = {
  status: string;
  cost_usd: number | null;
  estimate_usd: number | null;
  finished_at: string | null;
  started_at: string | null;
};

/** The cases of a run with no dollar limit that spent an amount nobody told,
 * and had no estimate to stand in for it: the run's sum leaves them out. An
 * estimate of zero is none: it was measured on readings without a price. (A run
 * under a limit has none to count. There such a case ends the run, which says
 * so, or it was handed its part of the limit and counts as all of that.) */
export const untoldCases = (run: {
  cap_usd: number | null;
  cases: readonly SpentCase[];
}): number =>
  run.cap_usd !== null
    ? 0
    : run.cases.filter(
        (c) =>
          c.started_at !== null &&
          c.finished_at !== null &&
          c.cost_usd === null &&
          (c.estimate_usd ?? 0) <= 0,
      ).length;

/** The cases nobody told the cost of that a run's sum counts all the same, and
 * at what: at their estimate, or, where the limit was handed out before they
 * started, at all they had of it. */
export function unpricedCounted(run: {
  cap_usd: number | null;
  unpriced_cases: number;
  cases: ReadonlyArray<SpentCase & { handed_usd?: number }>;
}): { cases: number; handed: boolean } {
  return {
    cases: Math.max(0, run.unpriced_cases - untoldCases(run)),
    handed: run.cases.some((c) => c.handed_usd !== undefined),
  };
}

/** What a scan run spent, as JSON carries it: null where a sum would be too
 * low or a zero that is no price. A run under a dollar limit keeps its sum. */
export function scanSpentUsd(run: {
  cap_usd: number | null;
  spent_usd: number;
  cases: readonly SpentCase[];
}): number | null {
  return run.cap_usd === null && (untoldCases(run) > 0 || scanRanUnpriced(run))
    ? null
    : run.spent_usd;
}

/** What a scan run with no dollar limit spent so far, in words: its sum, with
 * the cases whose cost nobody told beside it, or that nobody knows. */
export function scanSpentWords(run: {
  cap_usd: number | null;
  spent_usd: number;
  cases: readonly SpentCase[];
}): string {
  return scanRanUnpriced(run)
    ? "an unknown amount"
    : spendText(run.spent_usd, untoldCases(run), "", "case");
}

/** What the lens children of one lens tool event (`subagent`, `launch_plan`,
 * `lens`, `lens_wave`) report so far: the sum of their per-child prices, and
 * how many of them are unpriced. A result carrying an `id` (LensResult v1)
 * counts only when `owns` says this call owns that lens run — a `lens_wave`
 * result repeats runs the engine already launched, and a second call can
 * repeat them again. */
function toolEventCost(
  e: { partialResult?: unknown; result?: unknown },
  owns: (id: string) => boolean,
): { usd: number; unpriced: number } {
  let usd = 0;
  let unpriced = 0;
  for (const r of lensResultsOf(e.partialResult ?? e.result)) {
    const id = lensIdOf(r);
    if (id !== null && !owns(id)) continue;
    const usage = (r as { usage?: { cost?: unknown } } | null)?.usage;
    usd += usageCost(usage?.cost);
    if (isUnpricedUsage(usage)) unpriced++;
  }
  return { usd, unpriced };
}

/** Owner key of every lens run a ledger line prices. */
const LEDGER = "\0ledger";

/** A pi `--mode json` stream's running price. An assistant `message_end` adds
 * its own price, and a `compaction_end` its summary's (`result.usage`). A lens tool call (`subagent`/`launch_plan`, or `lens`/
 * `lens_wave`) prices its lens children twice over its life: each `tool_execution_update` carries what they have
 * spent so far (counted as the largest value seen for that toolCallId — the
 * figure only grows, and a repeated or reordered update adds nothing), and the
 * `tool_execution_end` carries the final figure, which REPLACES that value
 * rather than adding to it. A stream with no updates (every pi-events.jsonl
 * runPi writes) prices as it always did: the ends alone.
 *
 * Each LENS RUN counts once. A result with an `id` (LensResult v1) is owned by
 * the first call — or ledger line — that reports it; every later carrier of
 * the same run adds nothing. A result without an `id` is the native shape and
 * always counts. A lens-ledger line (`add` takes the lines of
 * lens-ledger.jsonl too) prices a run no tool result reported, and a cache
 * warm-up, which only the ledger records.
 *
 * UNPRICED calls are counted beside the price, by the same rules: an
 * assistant message, a lens child or a ledger line that used tokens at a cost
 * of exactly 0 (`isUnpricedUsage`). With any, `costUsd` is null: the stream
 * has no dollar figure. `totalUsd` stays the sum of what pi did price, which
 * is what a dollar cap can still be held against. */
export class EventCostMeter {
  private readonly perCall = new Map<string, number>();
  /** Open tool call → the unpriced children it reports so far. */
  private readonly perCallUnpriced = new Map<string, number>();
  /** Open tool call → its instance key (a repeated toolCallId after an end is
   * a new call). */
  private readonly instance = new Map<string, string>();
  /** Lens run id → the instance (or the ledger) that owns its price. */
  private readonly owner = new Map<string, string>();
  private total = 0;
  private unpriced = 0;
  private settled = 0;

  private claim(id: string, who: string): boolean {
    const held = this.owner.get(id);
    if (held === undefined) {
      this.owner.set(id, who);
      return true;
    }
    return held === who;
  }

  /** Feed one event line; returns the change in the running price (negative
   * only when a call's final figure comes in under its largest live one). */
  add(line: string): number {
    if (!line.startsWith("{")) return 0;
    let e: {
      type?: string;
      toolName?: string;
      toolCallId?: unknown;
      message?: { role?: string; usage?: { cost?: { total?: unknown } } };
      partialResult?: unknown;
      result?: unknown;
    };
    try {
      e = JSON.parse(line) as typeof e;
    } catch {
      return 0;
    }
    const ledger = ledgerLineFrom(e);
    if (ledger !== null) {
      // One-shot: a ledger line read twice, or for a run a tool result owns,
      // adds nothing.
      if (this.owner.has(ledger.id)) return 0;
      this.owner.set(ledger.id, LEDGER);
      this.total += ledger.usage.cost;
      if (isUnpricedUsage(ledger.usage)) this.unpriced++;
      return ledger.usage.cost;
    }
    if (e.type === "message_end" && e.message?.role === "assistant") {
      const usd = num(e.message.usage?.cost?.total);
      this.total += usd;
      if (isUnpricedUsage(e.message.usage)) this.unpriced++;
      return usd;
    }
    // A compaction's summary is a paid request of its own, which no
    // message_end reports: pi prices it on the compaction's result. A
    // compaction that ended with no result (aborted, failed) reports nothing.
    if (e.type === "compaction_end") {
      const usage = (e.result as { usage?: { cost?: { total?: unknown } } } | null | undefined)
        ?.usage;
      const usd = num(usage?.cost?.total);
      this.total += usd;
      if (isUnpricedUsage(usage)) this.unpriced++;
      return usd;
    }
    if (
      (e.type !== "tool_execution_update" && e.type !== "tool_execution_end") ||
      !isLensTool(e.toolName)
    )
      return 0;
    // A call with no id cannot be matched to its end: it is its own entry.
    const id = typeof e.toolCallId === "string" ? e.toolCallId : `\0anon${this.settled++}`;
    const prev = this.perCall.get(id) ?? 0;
    const prevUnpriced = this.perCallUnpriced.get(id) ?? 0;
    const who = this.instance.get(id) ?? `${id}\0${this.settled++}`;
    this.instance.set(id, who);
    const now = toolEventCost(e, (lensId) => this.claim(lensId, who));
    const ended = e.type === "tool_execution_end";
    const next = ended ? now.usd : Math.max(prev, now.usd);
    const nextUnpriced = ended ? now.unpriced : Math.max(prevUnpriced, now.unpriced);
    // A finished call is forgotten: the same id turning up again
    // (pi-events.jsonl appends across a continuation's processes) is a new
    // call, priced on its own, as a line-by-line sum always did.
    if (ended) {
      this.instance.delete(id);
      this.perCall.delete(id);
      this.perCallUnpriced.delete(id);
    } else {
      this.perCall.set(id, next);
      this.perCallUnpriced.set(id, nextUnpriced);
    }
    // Added in stream order, so a stream with no updates sums exactly as a
    // line-by-line sum of the prices would (float addition is not associative).
    this.total += next - prev;
    this.unpriced += nextUnpriced - prevUnpriced;
    return next - prev;
  }

  /** The running price over everything fed so far: the sum of what pi priced. */
  get totalUsd(): number {
    return this.total;
  }

  /** How many calls so far used tokens at a cost of exactly 0. */
  get unpricedCalls(): number {
    return this.unpriced;
  }

  /** What the stream cost, or null when any call in it is unpriced: the
   * dollars are then unknown, never the part that had a price. */
  get costUsd(): number | null {
    return this.unpriced > 0 ? null : this.total;
  }
}

/** What one pi `--mode json` event line costs on its own: an assistant
 * `message_end`'s price, or the children a lens tool update or end reports. Zero for any other line, or one that is not JSON. Summing it
 * over a stream that carries updates counts a call once per update — price a
 * stream with an EventCostMeter. */
export function eventLineCostUsd(line: string): number {
  return new EventCostMeter().add(line);
}

/** The round's lens ledger, beside the events in a case dir. */
export const LENS_LEDGER_FILE = "lens-ledger.jsonl";

/** What a case dir's event stream and lens ledger cost. */
export interface EventsCost {
  /** The sum of what pi priced. */
  usd: number;
  /** Calls that used tokens at a cost of exactly 0. With any, `usd` is not
   * what the stream cost: that is unknown. */
  unpricedCalls: number;
}

/** Price `caseDir`'s `pi-events.jsonl`, then its lens ledger; null when the
 * dir has no event stream. */
export function eventsCost(caseDir: string): EventsCost | null {
  const events = join(caseDir, "pi-events.jsonl");
  if (!existsSync(events)) return null;
  const meter = new EventCostMeter();
  for (const line of readFileSync(events, "utf8").split("\n")) meter.add(line);
  // The ledger after the events: a run a tool result already reported is
  // owned there and adds nothing here; a warm-up is added.
  const ledger = join(caseDir, LENS_LEDGER_FILE);
  if (existsSync(ledger))
    for (const line of readFileSync(ledger, "utf8").split("\n")) meter.add(line);
  return { usd: meter.totalUsd, unpricedCalls: meter.unpricedCalls };
}
