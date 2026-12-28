// The prices and the stop of a scan whose dollar limit is handed out before a
// case starts (`CaseRunner.holdsCap`): on an engine that tells what a case cost
// only when it ends.
//
// A limit that is watched is one pool: a case may cost ten times what it was
// priced at, as long as the others leave it the room. One that is handed out
// gives each case a part of its own, twice its price, and ends the case there.
// So the price has to be right for every case and not only for their sum, or the
// same small files are cut off on every start, each time for money:
//   * No case is priced under what a finished one cost on average. Most of what a
//     session costs has little to do with how much it reads (what it is told, the
//     callers it looks up, its skeptic), so a short file costs many times what its
//     lines come to. The cheapest finished case is no price either: that is the
//     one with nothing to look up and nothing to report.
//   * A case that used up its part is priced at what it had spent by then, at
//     least, and is not started on that again. So each time it starts it is handed
//     more, until it is read. What it had spent goes from run to run, since a stage 2
//     run or a scan of another folder may stand between two starts.
//   * The stop leaves room for the part of the dearest case. At their sum alone a
//     run of one case would end it wherever it cost a little more than was thought.
// All of it is in the plan, so a person sees the stop before they approve it. A run
// that is watched while it goes, as every run on pi is, keeps its prices, its stop
// and its key.
import type { ScanDepth } from "../reviewconfig.js";
import { caseEstimate, SCAN_PASS, type ScanRate } from "./scan.js";
import type { ScanCaseState, ScanRun } from "./scanrun.js";

/** Nothing starts a session on less than a cent, so no case is priced under one, and
 * none is handed less. */
export const LEAST_USD = 0.01;

/** `rate` with the average finished case as the least a case is priced at. The
 * average is taken at the rate, so a rate that was scaled scales it too. A rate of
 * zero is no price, and stays none. */
export function perCase(rate: ScanRate): ScanRate {
  const average = (rate.usd_per_kline * rate.lines) / rate.cases / 1000;
  return { ...rate, usd_per_case: average > 0 ? Math.max(average, LEAST_USD) : 0 };
}

/** What one case is priced from. */
export interface CaseToPrice {
  lines: number;
  rate: ScanRate;
  /** The ledger lens it reads under, and its tier. */
  lens: string;
  tier: string;
  files: readonly { readonly path: string }[];
}

export type CasePrice = (c: CaseToPrice) => number;

/** The settings that change what a case costs. */
export interface PricedAt {
  model: string | null;
  validator: boolean;
  depth: ScanDepth;
}

const pricedAt = (s: ScanRun["settings"]): PricedAt => ({
  model: s.model ?? null,
  validator: s.validator,
  depth: s.depth ?? "standard",
});

/** A file no case has finished reading since one used up its part over it. */
export interface CutOffFile extends PricedAt {
  path: string;
  lens: string;
  tier: string;
  /** What that case had spent by then: the most of them, where there were more. */
  usd: number;
}

const keyOf = (f: Omit<CutOffFile, "usd">): string =>
  JSON.stringify([f.path, f.lens, f.tier, f.model, f.validator, f.depth]);

/** What the ledger keeps a case of `run` under: a stage 1 case names neither. */
const readAs = (run: ScanRun, c: ScanCaseState): { lens: string; tier: string } => ({
  lens: c.lens ?? SCAN_PASS,
  tier: c.tier ?? run.settings.tier,
});

/** The files that were cut off and not read since, as of the end of `run`: what the
 * runs before it left (`ScanRun.cut_off_before`), and its own. A long file is read in
 * line ranges, one case each. They count as one file here: they are alike, so what
 * one had spent prices the others, until none of them is left. */
export function cutOffFiles(run: ScanRun | null): CutOffFile[] {
  if (run === null) return [];
  const at = pricedAt(run.settings);
  const filesOf = (c: ScanCaseState): CutOffFile[] =>
    c.files.map((path) => ({ path, ...readAs(run, c), ...at, usd: c.cut_usd ?? 0 }));
  const unread = new Set(
    run.cases.filter((c) => c.status !== "done").flatMap((c) => filesOf(c).map(keyOf)),
  );
  const cut = new Map((run.cut_off_before ?? []).map((f) => [keyOf(f), f]));
  for (const f of run.cases.flatMap(filesOf)) {
    const key = keyOf(f);
    if (!unread.has(key)) cut.delete(key);
    else if (f.usd > (cut.get(key)?.usd ?? 0)) cut.set(key, f);
  }
  return [...cut.values()];
}

/** What a case over these files had spent when it used up its part, the most there
 * was. Zero: none did, at these settings. */
export type HadSpent = (c: Pick<CaseToPrice, "lens" | "tier" | "files">) => number;

export function hadSpent(cut: readonly CutOffFile[], at: PricedAt): HadSpent {
  const usd = new Map(cut.map((f) => [keyOf(f), f.usd]));
  return ({ lens, tier, files }) =>
    files.reduce((n, { path }) => Math.max(n, usd.get(keyOf({ path, lens, tier, ...at })) ?? 0), 0);
}

/** The same for a case of `run`, in the runs before it. */
export function hadSpentBefore(run: ScanRun): (c: ScanCaseState) => number {
  const had = hadSpent(run.cut_off_before ?? [], pricedAt(run.settings));
  return (c) => had({ ...readAs(run, c), files: c.files.map((path) => ({ path })) });
}

/** A case is priced by its lines, and at no less than it had spent before. */
export const handedPrice =
  (had: HadSpent): CasePrice =>
  (c) =>
    Math.max(caseEstimate(c.lines, c.rate), had(c));

/** The most a case is handed: an estimate is what cases cost on average, and one
 * that is not average has to be read as well. */
export const partOf = (price: number): number => 2 * price;

/** Where a run stops whose cases are priced at `prices`, `total` together: there,
 * or at the part of the dearest one where that is more. `most` is a budget the
 * person named, which that room never passes. */
export function handedStop(
  total: number,
  prices: readonly number[],
  most: number = Number.POSITIVE_INFINITY,
): number {
  const dearest = prices.reduce((n, p) => Math.max(n, p), 0);
  return Math.max(total, Math.min(partOf(dearest), most));
}
