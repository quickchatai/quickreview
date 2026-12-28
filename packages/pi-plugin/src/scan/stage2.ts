// Scan stage 2's rules, pure:
// what a proposed row reads, which tests ride with its code, what it costs,
// how a proposal is fitted to a budget, and what the lens is told. The run
// itself is scanrun.ts's — the same hard-stopped, ledger-resumed run stage 1
// uses.
//
// Stage 2 is the scan's deep, targeted plan. The COMPANION proposes it from
// stage 1's deep-lens suggestions (its judgement is not tested; what these
// rules do with its rows is): each ROW is a file set × one deep lens × one
// tier, with a reason. Five rules bind a row, each structural here:
//
//   * A ROW MAY SPAN MODULES. Its files are any files of the tree at the scan
//     sha, whichever units own them — cross-cutting bugs (auth across views,
//     middleware and the model) live exactly between units. The row records
//     every unit it touches; a finding is filed under the unit that owns its
//     file. A folder proposal (`path`) keeps every row, its paired tests and
//     the floor under its folder.
//   * TESTS ARE PAIRED, ONLY HERE. Stage 1 never reads a test. In stage 2 a
//     test enters a row only as the pair of a code file the row names
//     (`pairTests`: same subject, same language family, nearest directory),
//     so the lens reads the contract the code is held to. A row that names a
//     test itself is refused — name the code it tests. Migrations, excluded
//     from stage 1 as well, may be named outright.
//   * ONLY A DEEP LENS, ONLY A TIER IT IS BUILT AT. A lens that needs a diff
//     or a PR body (`DIFF_ONLY_LENSES`), a lens the repo's profile switched
//     off, and a tier below the lens's `min_tier` (or other than `deep`
//     for a risk pass) are refused.
//   * PRICED FROM THE LEDGER (`priceStage2Row`). A row's price is its lines
//     at a $/kline: this lens measured at these settings when the ledger has
//     it ("measured" — the only price the preview calls a measurement);
//     else another DEEP lens measured at the same tier, effort and validator
//     setting ("borrowed" — never pass-scan, whose cheap wide rate reaches a
//     row only through a factor); else LEARNED: stage 1's measured rate at
//     the row's validator setting × the stage-2/stage-1 factor a deep lens
//     (this one first) showed at the same tier and effort with the validator
//     the OTHER way — stage 1 measured both ways is what carries the
//     skeptic's share across; else stage 1's rate scaled by `[scan]
//     unmeasured_rate_factor` ("extrapolated"). With no measured rate at all
//     there is no estimate, and the proposal is refused: run stage 1 first.
//     A price is fixed when the operator approves it: a run's own finished
//     cases never re-price that run (its hard stop stands) — the ledger rows
//     they write are what the NEXT proposal is priced from.
//   * FITTED TO A BUDGET, WHEN GIVEN ONE. Rows are kept in the companion's
//     order (most valuable first) while they fit; a row that does not fit is
//     left out and named, and a later, cheaper row may still fit. A row whose
//     every file the ledger already holds for its lens at this content is
//     `covered` — free, and not run again.
//
// A DEEP proposal (`[scan] depth = "deep"`, or the propose tool's `deep`)
// adds the FLOOR after the companion's rows: deterministic rows that put
// every `[scan] deep_lenses` lens the profile leaves on over every file stage
// 1 reads (stage 1's file rules — no tests, migrations, `[scan] exclude` or
// unreadable kinds — and only files a unit owns), grouped by owning unit and
// chunked to one case (an oversized file alone, read in line ranges). A floor
// row pairs no tests, by design: the deep dig addendum already sends its lens
// out to the callers, siblings and contract of the code it reads, and its
// chunk already fills a case. It skips every file the companion's rows name
// for the same lens and every file the ledger already holds a deep reading of
// for it at this content, and says `deep floor: <lens> over <unit>`. Floor
// rows are ordered lens-first, deliberately: every row of the first
// `deep_lenses` lens (over the units in the cut's order), then every row of
// the next — so under a budget the first-listed lens covers the whole tree
// before the next one starts, and the order of `deep_lenses` is the priority.
// They are priced and fitted like any row, after every row of the
// companion's. `MAX_STAGE2_ROWS` binds the companion's
// rows alone — the floor is bounded by the tree. A deep proposal is priced
// and covered at its depth: a standard reading never covers a deep row, and a
// price measured at the other depth is borrowed only when nothing at the
// row's own depth prices it as well — and the price says so (`across_depth`).
//
// The security family adds three rules:
//
//   * `[scan] lenses` IS AN ALLOWLIST. When it names lenses, a row (the
//     floor's too) may run only those — and stage 1 may suggest only those
//     (`stage2Lenses`, scanrun.ts). Empty, every deep lens the profile leaves
//     on.
//   * THE CHAIN LENS RUNS PER STRATEGY. A `pass-sec-exploit-chain` row names
//     its `strategy`, `forward` or `backward` (`delta` and `compose` need a
//     pull request); its coverage and price are the strategy's own
//     (`rowLensKey`), so a forward reading never covers a backward one.
//   * A SECURITY FLOOR KNOWS ITS TREE. When the floor holds a family lens,
//     `pass-sec-infra` and the chain's forward and backward rows join it only
//     when the tree shows network or IAM resources (`networkIamInventory`, or
//     the threat model's network controls) — and the rows reading a threat
//     model's entry-point files run first within each floor lens, so a budget
//     reaches the doors before the rooms.
import type { ScanDepth } from "../reviewconfig.js";
import { CHAIN_PASS, SECURITY_FAMILY } from "../passes.js";
import { SECURITY_FACTS_MAX_FILES } from "../secfacts.js";
import type { ThreatModel } from "../threatmodel.js";
import { globMatcher } from "../glob.js";
import { isSweepSkipped, isTestFile } from "../heuristics.js";
import { lensEnabled, flooredTier, type LensTuningMap } from "../lenstuning.js";
import { BASE_TIER, foldTier, RISK_TIER, tiersAtOrAbove, type PassTier } from "../types.js";
import {
  caseEstimate,
  coverKey,
  cutRanges,
  focusLine,
  planKey,
  rangeNote,
  TREE_PATHS_NOTE,
  rangesCover,
  SCAN_DEEP_LENSES,
  stage1Exclusion,
  threatModelSection,
  type FileRange,
  SCAN_PASS,
  readingKey,
  unscopedKey,
  type PromptContext,
  type ScanCaseFile,
  type ScanRate,
  type TreeFile,
  type UnreadableReason,
  underPath,
} from "./scan.js";
import type { CasePrice, HadSpent } from "./handout.js";
import { depthOf, measuredRate, rateWhere, sameTier, type LedgerEntry } from "./ledger.js";
import { assign, splitUnit, type CaseBudget, type UnitCut } from "./unitcut.js";

/** At most this many rows the companion asks for in one proposal (the deep
 * floor is not counted: it is bounded by the tree). */
export const MAX_STAGE2_ROWS = 100;
/** At most this many tests paired with one code file (the nearest win). */
export const MAX_PAIRED_PER_FILE = 3;
/** A row's reason is one line. */
export const ROW_REASON_MAX = 300;
/** The unit a file no unit of the cut owns is filed under. */
export const NO_UNIT = "(no unit)";

/** The strategies a scan runs the exploit-chain lens with: `delta` starts
 * from a PR's hop and `compose` from a round's leads, so neither has a scan
 * meaning. */
export const SCAN_CHAIN_STRATEGIES = ["forward", "backward"] as const;
export type ScanChainStrategy = (typeof SCAN_CHAIN_STRATEGIES)[number];

/** What the companion proposes for one row. */
export interface Stage2RowRequest {
  lens: string;
  files: string[];
  /** Default: the lens's floor over `[scan] tier` (`deep` for a risk pass). */
  tier?: string;
  reason: string;
  /** The exploit-chain lens only, and required there: where its search
   * starts (`SCAN_CHAIN_STRATEGIES`). */
  strategy?: string;
}

/** The lens a row's coverage and price are kept under in the ledger: the
 * lens, or `<lens>:<strategy>` for a chain row, so each strategy covers and
 * prices only itself. A finding is filed under the bare lens. */
export function rowLensKey(lens: string, strategy?: string | null): string {
  return strategy ? `${lens}:${strategy}` : lens;
}

export type PriceBasis = "measured" | "borrowed" | "learned" | "extrapolated";

export interface RowPrice {
  rate: ScanRate;
  basis: PriceBasis;
  /** The lens whose measured cost it is (this row's own when `measured`;
   * the lens the factor was learned from when `learned`). */
  from: string;
  /** `learned` only: the validator setting the stage-2 measurement was at,
   * its rate over stage 1's at that setting, and stage 1's rate at the row's
   * setting over that one (the skeptic's measured share, as a multiplier). */
  learned?: { validator: boolean; factor: number; skeptic: number };
  /** `extrapolated` only: the `[scan] unmeasured_rate_factor` applied. */
  factor?: number;
  /** The rows it stands on were read at another depth than the row's — no
   * reading at the row's own depth prices it as well. Absent otherwise. */
  across_depth?: true;
}

/** Better bases first: what `priceStage2Row` prefers at the row's own depth. */
const BASIS_RANK: Record<PriceBasis, number> = {
  measured: 0,
  borrowed: 1,
  learned: 2,
  extrapolated: 3,
};

/** Stage 1 measured at BOTH validator settings at one tier and effort —
 * `[scan]`'s own when it has both, else the first other pair (sorted) that
 * does — or null: the skeptic's share is then unmeasured. */
function stage1Pair(
  entries: readonly LedgerEntry[],
  cfg: PriceSettings,
  validator: boolean,
): { row: ScanRate; other: ScanRate } | null {
  const at = (tier: string, effort: string) => {
    const row = measuredRate(entries, { lens: SCAN_PASS, tier, effort, validator });
    const other = measuredRate(entries, { lens: SCAN_PASS, tier, effort, validator: !validator });
    return row && other ? { row, other } : null;
  };
  const own = at(cfg.tier, cfg.effort);
  if (own) return own;
  const keys = [
    ...new Set(entries.filter((e) => e.lens === SCAN_PASS).map((e) => `${e.tier}\0${e.effort}`)),
  ].sort();
  for (const k of keys) {
    const [tier, effort] = k.split("\0") as [string, string];
    const p = at(tier, effort);
    if (p) return p;
  }
  return null;
}

/** The scan settings a stage-2 price reads. */
export type PriceSettings = {
  tier: string;
  effort: string;
  validator: boolean;
  unmeasured_rate_factor: number;
};

/**
 * A stage-2 row's price at `lens`/`tier`/`effort` from the ledger (header
 * "PRICED FROM THE LEDGER"), or null when stage 1 has measured nothing. With
 * a `depth`, the price stands on readings at that depth when they price the
 * row at least as well as every reading does; otherwise it is the price over
 * every reading, marked `across_depth`.
 */
export function priceStage2Row(
  ledger: readonly LedgerEntry[],
  cfg: PriceSettings,
  lens: string,
  tier: string,
  effort: string,
  depth?: ScanDepth,
): RowPrice | null {
  // A `[scan] kinds`-filtered reading prices its lens like any other (a
  // filtered stage 1 prices stage 1): what a row borrows is the lens's cost
  // per line, not its focus (scan.ts `unscopedKey`).
  const entries = ledger.map((e) => {
    const lens = unscopedKey(e.lens);
    return lens === e.lens ? e : { ...e, lens };
  });
  const any = priceFrom(entries, cfg, lens, tier, effort);
  if (depth === undefined || any === null) return any;
  const same = priceFrom(
    entries.filter((e) => depthOf(e) === depth),
    cfg,
    lens,
    tier,
    effort,
  );
  if (same !== null && BASIS_RANK[same.basis] <= BASIS_RANK[any.basis]) return same;
  return { ...any, across_depth: true };
}

function priceFrom(
  entries: readonly LedgerEntry[],
  cfg: PriceSettings,
  lens: string,
  tier: string,
  effort: string,
): RowPrice | null {
  const validator = cfg.validator;
  const own = measuredRate(entries, { lens, tier, effort, validator });
  if (own) return { rate: own, basis: "measured", from: lens };
  // Borrowed only from another DEEP lens: pass-scan is the cheap wide pass,
  // and its rate at a matching tier/effort (a profile giving a deep lens
  // `effort = "low"` at `[scan] tier`) would price a deep row at stage 1's
  // cost unscaled — stage 1's rate reaches a row only through a factor.
  const deepAt =
    (v: boolean, same: boolean) =>
    (e: LedgerEntry): boolean =>
      (same ? e.lens === lens : e.lens !== lens && e.lens !== SCAN_PASS) &&
      sameTier(e.tier, tier) &&
      e.effort === effort &&
      e.validator === v;
  const lensesOf = (keep: (e: LedgerEntry) => boolean): string =>
    [...new Set(entries.filter((e) => keep(e) && e.cost_usd !== null).map((e) => e.lens))]
      .sort()
      .join(", ");
  const borrowed = rateWhere(entries, deepAt(validator, false));
  if (borrowed)
    return { rate: borrowed, basis: "borrowed", from: lensesOf(deepAt(validator, false)) };
  // Stage 1 at a validator setting: at `[scan]`'s tier and effort, else at
  // any (the extrapolation's fallback too).
  const stage1At = (v: boolean): ScanRate | null =>
    measuredRate(entries, { lens: SCAN_PASS, tier: cfg.tier, effort: cfg.effort, validator: v }) ??
    rateWhere(entries, (e) => e.lens === SCAN_PASS && e.validator === v);
  // Learned: a stage-2 measurement at the same tier and effort with the
  // validator the other way, carried across by the skeptic's measured share —
  // stage 1's rate at the row's setting over its rate at the other. Both
  // stage-1 rates must come from ONE tier and effort (`[scan]`'s first, else
  // the first other pair measured both ways): a ratio across tiers would be
  // the tier's price, not the skeptic's. The share is bounded by direction —
  // the skeptic adds work, so it can raise a price learned from a skeptic-off
  // measurement and lower one learned from a skeptic-on one, never the
  // reverse (two noisy stage-1 samples must not price a validated row UNDER
  // what the unvalidated lens was measured at).
  const other = !validator;
  const s1Row = stage1At(validator);
  const pair = stage1Pair(entries, cfg, validator);
  if (pair && pair.other.usd_per_kline > 0) {
    const raw = pair.row.usd_per_kline / pair.other.usd_per_kline;
    const skeptic = validator ? Math.max(raw, 1) : Math.min(raw, 1);
    for (const same of [true, false]) {
      const s2 = rateWhere(entries, deepAt(other, same));
      if (!s2) continue;
      return {
        rate: { ...s2, usd_per_kline: s2.usd_per_kline * skeptic },
        basis: "learned",
        from: lensesOf(deepAt(other, same)),
        learned: { validator: other, factor: s2.usd_per_kline / pair.other.usd_per_kline, skeptic },
      };
    }
  }
  const stage1 = s1Row ?? rateWhere(entries, (e) => e.lens === SCAN_PASS);
  if (!stage1) return null;
  return {
    rate: { ...stage1, usd_per_kline: stage1.usd_per_kline * cfg.unmeasured_rate_factor },
    basis: "extrapolated",
    from: SCAN_PASS,
    factor: cfg.unmeasured_rate_factor,
  };
}

export type Stage2RowStatus = "run" | "covered" | "over-budget";

export interface Stage2Row {
  /** `row-<n>`, in the companion's order. */
  id: string;
  lens: string;
  tier: PassTier;
  /** The lens's reasoning level (its profile `effort`, or `tier` = the
   * tier's own). Part of the price key. */
  effort: string;
  reason: string;
  /** Every unit the row's files belong to — more than one is a cross-module
   * row. */
  units: string[];
  /** The code files the companion named. */
  files: ScanCaseFile[];
  /** The tests paired with them. */
  tests: ScanCaseFile[];
  /** Tests that would have paired but did not fit the case budget. */
  unpaired: string[];
  /** A row naming ONE file too big for one case is cut into line ranges
   * (scan.ts cutRanges): one case per range still to read, each reading the
   * whole file (and the paired tests) but reporting only inside its range.
   * The named file's `lines` stays the file's; the row's is what the cases
   * read. Absent for an ordinary row. */
  ranges?: FileRange[];
  /** What the row's cases read in all — the price's basis. */
  lines: number;
  estimate_usd: number;
  price: RowPrice;
  status: Stage2RowStatus;
  /** Set when a case of the row used up this much of a limit before it finished
   * (handout.ts), so no budget this small reads it. */
  cut_off_usd?: number;
  /** A deep proposal's floor row (`floor-<n>`), not one the companion asked
   * for. Absent on the companion's rows. */
  floor?: true;
  /** The exploit-chain lens's strategy; absent on every other row. */
  strategy?: ScanChainStrategy;
}

export interface Stage2PlanInput {
  rows: readonly Stage2RowRequest[];
  cut: UnitCut;
  files: readonly TreeFile[];
  linesOf: (path: string) => number | null;
  /** Why `linesOf` answered null (`binary`, `too-big`), when the tree knows. */
  whyUnreadable?: (path: string) => UnreadableReason | null;
  /** A file's text, where a range cut looks for declaration boundaries. */
  textOf?: (path: string) => string | null;
  exclude: readonly string[];
  budget: CaseBudget;
  lenses?: LensTuningMap;
  riskPasses: readonly string[];
  /** `[scan] tier` — a row's default tier before the lens's floor. */
  defaultTier: PassTier;
  /** `coverKey`s the ledger holds for `lens` — a ledger key, its chain
   * strategy and `[scan] kinds` scope in it (scan.ts `readingKey`). */
  covered: (lens: string) => ReadonlySet<string>;
  /** `[scan] kinds`: the scope a row's coverage is read under (scan.ts
   * `readingKey`). Absent or empty: every kind. */
  kinds?: readonly string[];
  /** `path\0blob` → the ranges a still-incomplete reading by `lens` holds. */
  partial?: (lens: string) => ReadonlyMap<string, readonly { start: number; end: number }[]>;
  /** The price of a lens at a tier and effort, or null when nothing measured
   * can price it. */
  price: (lens: string, tier: PassTier, effort: string) => RowPrice | null;
  /** What one case costs at such a price. Absent: its lines at the rate
   * (`caseEstimate`). */
  casePrice?: CasePrice;
  /** What a case over these files had spent when it used up its part of a limit
   * (handout.ts). Absent: none did. */
  hadSpent?: HadSpent;
  /** Fit the runnable rows to this many dollars; null = no budget. */
  budgetUsd: number | null;
  /** A deep proposal's floor lenses (`[scan] deep_lenses`, in order); absent
   * = no floor. `covered` and `partial` must answer at the deep depth. */
  floor?: readonly string[];
  /** A folder proposal (scan.ts `scanPath`): a row names only files under
   * it, its tests are paired from under it, and the floor covers only it. */
  path?: string | null;
  /** `[scan] lenses`: when non-empty, the only lenses a row may run. */
  allow?: readonly string[];
  /** What shows the tree holds network or IAM resources (a file and what
   * it declares, or the threat model's network controls); empty or absent =
   * none, and a security floor runs no infra or chain row. */
  networkIam?: readonly string[];
  /** A threat model's entry-point files: the floor rows reading one run
   * first within their lens. Absent = no model. */
  entryPoint?: (path: string) => boolean;
}

/** What a deep proposal's floor covered and left out. */
export interface Stage2Floor {
  /** The lenses it ran rows for, in `[scan] deep_lenses` order (a chain
   * strategy as `rowLensKey` spells it), the security floor's additions
   * last. */
  lenses: string[];
  /** `[scan] deep_lenses` entries the profile switched off or `[scan]
   * lenses` leaves out — no floor rows. */
  skipped: string[];
  /** The lenses a security floor added because the tree shows network or
   * IAM resources, and what showed them (the first few). Absent: none. */
  added?: { lenses: string[]; because: string[] };
  /** File × lens pairs left out because the ledger already holds a deep
   * reading of the file by the lens at this content. */
  covered: number;
  /** File × lens pairs left out because a companion row names the file for
   * the lens. */
  named: number;
}

export type Stage2Plan =
  | {
      ok: true;
      rows: Stage2Row[];
      /** The rows that run, and their total — the hard stop, or below it where
       * the limit is handed out (handout.ts `handedStop`). */
      runnable: number;
      total_usd: number;
      /** Rows the budget left out, and what they would have cost. */
      over_budget_usd: number;
      /** The deep floor; null for a proposal without one. */
      floor: Stage2Floor | null;
    }
  | { ok: false; errors: string[] };

/** A row's effort as the ledger keys it: the lens's profile `effort`, or
 * `tier` (the tier's own reasoning level). */
export function lensEffort(lenses: LensTuningMap | undefined, lens: string): string {
  return lenses?.[lens]?.effort ?? "tier";
}

/** A risk pass runs at `deep` alone; any other lens, null. */
function riskTier(riskPasses: readonly string[], lens: string): PassTier | null {
  return riskPasses.includes(lens) ? RISK_TIER : null;
}

/** The tiers `lens` may run at in a scan: the ones its build variants exist
 * at, at or above its profile floor. */
export function lensTiers(
  lenses: LensTuningMap | undefined,
  lens: string,
  riskPasses: readonly string[],
): PassTier[] {
  const risk = riskTier(riskPasses, lens);
  if (risk !== null) return [risk];
  const floor = flooredTier(lenses, lens, BASE_TIER);
  return tiersAtOrAbove(floor);
}

/** The deep lenses stage 2 may run on this repo: stage 1's suggestible set,
 * less every lens the profile switched off, and — when `[scan] lenses`
 * (`allow`) names any — less every lens it does not name. */
export function stage2Lenses(
  lenses: LensTuningMap | undefined,
  allow: readonly string[] = [],
): string[] {
  return SCAN_DEEP_LENSES.filter(
    (l) => lensEnabled(lenses, l, true) && (allow.length === 0 || allow.includes(l)),
  );
}

// ---- network and IAM resources ----------------------------------------------------

/** Infrastructure files worth reading for network or IAM resources. */
const INFRA_FILE_RE =
  /(\.tf|\.tf\.json|\.hcl|\.ya?ml|\.json|\.template)$|(^|\/)(docker-)?compose[^/]*\.ya?ml$/i;
/** A Terraform resource of a network or IAM type. */
const TF_RESOURCE_RE =
  /^\s*resource\s+"([a-z0-9_]*(?:security_group|firewall|iam|role|policy|network|vpc|subnet|lb|load_balancer|ingress|listener|gateway)[a-z0-9_]*)"/m;
/** A Kubernetes object that exposes, isolates or grants. */
const K8S_KIND_RE =
  /^\s*kind:\s*(NetworkPolicy|Ingress|Service|Gateway|HTTPRoute|VirtualService|AuthorizationPolicy|Role|ClusterRole|RoleBinding|ClusterRoleBinding|ServiceAccount)\s*$/m;
/** A CloudFormation network or IAM resource. */
const CFN_TYPE_RE = /AWS::(EC2::SecurityGroup\w*|IAM::\w+|ElasticLoadBalancing\w*::\w+)/;
/** A compose service publishing a port. */
const COMPOSE_PORTS_RE = /^\s*ports:\s*(\[|$)/m;
const COMPOSE_FILE_RE = /(^|\/)(docker-)?compose[^/]*\.ya?ml$/i;

/**
 * What in the tree declares network or IAM resources: Terraform resources of
 * a network or IAM type, Kubernetes objects that expose, isolate or grant,
 * CloudFormation security groups and IAM, compose services publishing a
 * port — one `<path>: <what>` per file. Line parsers only; at most
 * `SECURITY_FACTS_MAX_FILES` infrastructure files are read (`capped` says
 * so). Pure over `textOf`.
 */
export function networkIamInventory(
  paths: readonly string[],
  textOf: (path: string) => string | null,
  max = SECURITY_FACTS_MAX_FILES,
): { found: string[]; capped: boolean } {
  const candidates = paths.filter((p) => INFRA_FILE_RE.test(p) && !isTestFile(p)).sort();
  const found: string[] = [];
  for (const p of candidates.slice(0, max)) {
    const text = textOf(p);
    if (text === null) continue;
    const tf = /\.(tf|hcl)$|\.tf\.json$/i.test(p) ? TF_RESOURCE_RE.exec(text) : null;
    const k8s = /\.ya?ml$/i.test(p) ? K8S_KIND_RE.exec(text) : null;
    const cfn = CFN_TYPE_RE.exec(text);
    const ports = COMPOSE_FILE_RE.test(p) && COMPOSE_PORTS_RE.test(text);
    const what = tf
      ? `Terraform ${tf[1]}`
      : k8s
        ? `Kubernetes ${k8s[1]}`
        : cfn
          ? `CloudFormation ${cfn[1]}`
          : ports
            ? "a compose service publishing a port"
            : null;
    if (what !== null) found.push(`${p}: ${what}`);
  }
  return { found, capped: candidates.length > max };
}

// ---- pairing tests -------------------------------------------------------------

const TEST_DIRS = new Set(["test", "tests", "__tests__", "spec", "specs", "testing", "main"]);
const FAMILY: Record<string, string> = {
  ts: "js",
  tsx: "js",
  js: "js",
  jsx: "js",
  mjs: "js",
  cjs: "js",
  mts: "js",
  cts: "js",
};

function ext(path: string): string {
  const base = path.slice(path.lastIndexOf("/") + 1);
  const i = base.lastIndexOf(".");
  return i <= 0 ? "" : base.slice(i + 1).toLowerCase();
}

function family(path: string): string {
  const e = ext(path);
  return FAMILY[e] ?? e;
}

function dirSegs(path: string): string[] {
  const i = path.lastIndexOf("/");
  return i < 0 ? [] : path.slice(0, i).split("/");
}

/** A code file's subject: its basename without the extension. */
function codeStem(path: string): string {
  const base = path.slice(path.lastIndexOf("/") + 1);
  const i = base.lastIndexOf(".");
  return (i <= 0 ? base : base.slice(0, i)).toLowerCase();
}

/** A test file's subject: its basename with the extension and every test
 * marker (`test_`, `_test`, `.test`, `.spec`, `Test`, …) stripped. */
function testStem(path: string): string {
  let s = path.slice(path.lastIndexOf("/") + 1);
  const i = s.lastIndexOf(".");
  if (i > 0) s = s.slice(0, i);
  s = s
    .replace(/[._-](test|spec)s?$/i, "")
    .replace(/(?<=[a-z0-9])Tests?$/, "")
    .replace(/^tests?[_-]/i, "");
  return s.toLowerCase();
}

const endsWithSegs = (a: string[], b: string[]): boolean =>
  b.length <= a.length && b.every((s, i) => a[a.length - b.length + i] === s);

/**
 * The tests in `tree` that pair with `code`: same subject, same language
 * family, and a directory that mirrors the code's once the test directories
 * (`tests/`, `__tests__/`, `src/test` vs `src/main`, …) are set aside — the
 * code's own directory, a `tests/` beside or under it, or a top-level tests
 * tree mirroring its package. The nearest (most shared leading directories)
 * win, at most `MAX_PAIRED_PER_FILE` of those `eligible` says a lens may read
 * — so a test it may not never takes a nearer one's place. A heuristic,
 * deliberately: a pair is reading context for the lens, never a claim about
 * coverage.
 */
export function pairTests(
  code: string,
  tree: readonly string[],
  eligible: (path: string) => boolean = () => true,
): string[] {
  const stem = codeStem(code);
  if (stem === "" || isTestFile(code)) return [];
  const fam = family(code);
  const cDir = dirSegs(code);
  const cNorm = cDir.filter((s) => !TEST_DIRS.has(s.toLowerCase()));
  const scored: Array<{ path: string; score: number }> = [];
  for (const t of tree) {
    if (t === code || !isTestFile(t) || family(t) !== fam || testStem(t) !== stem) continue;
    if (!eligible(t)) continue;
    const tDir = dirSegs(t);
    const tNorm = tDir.filter((s) => !TEST_DIRS.has(s.toLowerCase()));
    if (!(endsWithSegs(cNorm, tNorm) || endsWithSegs(tNorm, cNorm))) continue;
    let shared = 0;
    while (shared < cDir.length && shared < tDir.length && cDir[shared] === tDir[shared]) shared++;
    scored.push({ path: t, score: shared * 10 - Math.abs(tNorm.length - cNorm.length) });
  }
  scored.sort((a, b) => b.score - a.score || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return scored.slice(0, MAX_PAIRED_PER_FILE).map((s) => s.path);
}

// ---- the plan ------------------------------------------------------------------

const cleanPath = (p: string): string =>
  p
    .trim()
    .replace(/^`+|`+$/g, "")
    .replace(/^\.?\/+/, "");

/** A row's tier when none is named: the lens's floor over `[scan] tier`
 * (`deep` for a risk pass). */
function defaultRowTier(input: Stage2PlanInput, lens: string): PassTier {
  return riskTier(input.riskPasses, lens) ?? flooredTier(input.lenses, lens, input.defaultTier);
}

/**
 * Plan a proposal: every row checked (all-or-nothing — one bad row refuses
 * the proposal, each problem named), tests paired, units found, each row
 * priced, covered rows marked; then, for a deep proposal, the floor rows
 * after them; then the runnable rows fitted to the budget in that order.
 * Deterministic.
 */
export function planStage2(input: Stage2PlanInput): Stage2Plan {
  const errors: string[] = [];
  if (input.rows.length === 0 && input.floor === undefined)
    return { ok: false, errors: ["a stage 2 proposal needs at least one row"] };
  if (input.rows.length > MAX_STAGE2_ROWS) {
    return {
      ok: false,
      errors: [`${input.rows.length} rows — at most ${MAX_STAGE2_ROWS} in one proposal`],
    };
  }
  const excluded = globMatcher(input.exclude);
  const blobs = new Map(input.files.map((f) => [f.path, f.blob]));
  const treePaths = [...blobs.keys()].sort();
  // What a folder proposal may read: the files under its folder.
  const inside = treePaths.filter((p) => underPath(p, input.path));
  const unitOf = unitOwner(input.cut, treePaths);
  const allow = input.allow ?? [];
  const allowed = stage2Lenses(input.lenses, allow);
  const seen = new Set<string>();
  const rows: Stage2Row[] = [];

  /** One file too big for one case alone: read in line ranges. */
  const oversized = (sorted: readonly string[], lines: ReadonlyMap<string, number>): boolean =>
    sorted.length === 1 && lines.get(sorted[0]!)! > input.budget.maxLines;

  /** One row over `sorted` (checked files; `lines` holds their counts), its
   * tests paired when `pair` — or why it cannot be priced. */
  const build = (spec: {
    id: string;
    lens: string;
    strategy?: ScanChainStrategy;
    tier: PassTier;
    reason: string;
    sorted: readonly string[];
    lines: ReadonlyMap<string, number>;
    pair: boolean;
    floor: boolean;
  }): Stage2Row | string => {
    const { lens, sorted, lines } = spec;
    // Coverage and price are the chain strategy's own; coverage is also
    // the `[scan] kinds` scope's (scan.ts `readingKey`), price is not.
    const key = rowLensKey(lens, spec.strategy);
    const readKey = readingKey(lens, input.kinds ?? [], spec.strategy);
    let rowLines = sorted.reduce((n, p) => n + lines.get(p)!, 0);
    const oversize = oversized(sorted, lines);
    // Pair the tests, nearest first, while the case budget holds. A ranged
    // row's tests ride in EVERY range case, so they get at most half a case.
    const testFiles = !spec.pair
      ? 0
      : oversize
        ? input.budget.maxFiles - 1
        : input.budget.maxFiles - sorted.length;
    const testLines = oversize
      ? Math.floor(input.budget.maxLines / 2)
      : input.budget.maxLines - rowLines;
    let pairedLines = 0;
    const tests: ScanCaseFile[] = [];
    const unpaired: string[] = [];
    const taken = new Set(sorted);
    // A paired test obeys the named files' rules: never an unreadable kind
    // (generated, vendored, a lockfile), never excluded, readable as text.
    const pairable = (t: string): boolean =>
      underPath(t, input.path) && !isSweepSkipped(t) && !excluded(t) && input.linesOf(t) !== null;
    for (const code of spec.pair ? sorted : []) {
      for (const t of pairTests(code, treePaths, pairable)) {
        if (taken.has(t)) continue;
        taken.add(t);
        const n = input.linesOf(t)!;
        if (tests.length + 1 > testFiles || pairedLines + n > testLines) {
          unpaired.push(t);
          continue;
        }
        tests.push({ path: t, blob: blobs.get(t)!, lines: n });
        pairedLines += n;
      }
    }
    let ranges: FileRange[] | undefined;
    if (oversize) {
      const p = sorted[0]!;
      const done = input.partial?.(readKey).get(coverKey(p, blobs.get(p)!)) ?? [];
      ranges = cutRanges(
        lines.get(p)!,
        input.budget.maxLines - pairedLines,
        input.textOf?.(p) ?? null,
      ).filter((r) => !rangesCover(done, r.start, r.end));
      rowLines = ranges.reduce((n, r) => n + rangeCaseLines(r, pairedLines), 0);
    } else {
      rowLines += pairedLines;
    }
    const effort = lensEffort(input.lenses, lens);
    const price = input.price(key, spec.tier, effort);
    if (price === null) {
      return `no measured price for any scan lens yet — run stage 1 (its calibration run prices the scan) before proposing stage 2`;
    }
    const files = sorted.map((p) => ({ path: p, blob: blobs.get(p)!, lines: lines.get(p)! }));
    const cover = input.covered(readKey);
    const all = [...files, ...tests];
    const isCovered =
      all.every((f) => cover.has(coverKey(f.path, f.blob))) ||
      (ranges !== undefined && ranges.length === 0);
    const had = input.hadSpent?.({ lens: readKey, tier: spec.tier, files: all }) ?? 0;
    const costOf = (n: number): number =>
      input.casePrice?.({
        lines: n,
        rate: price.rate,
        lens: readKey,
        tier: spec.tier,
        files: all,
      }) ?? caseEstimate(n, price.rate);
    return {
      id: spec.id,
      lens,
      tier: spec.tier,
      effort,
      reason: spec.reason,
      units: [...new Set(all.map((f) => unitOf(f.path)))].sort(),
      files,
      tests,
      unpaired,
      ...(ranges !== undefined ? { ranges } : {}),
      lines: rowLines,
      estimate_usd: isCovered
        ? 0
        : ranges !== undefined
          ? ranges.reduce((n, r) => n + costOf(rangeCaseLines(r, pairedLines)), 0)
          : costOf(rowLines),
      price,
      status: isCovered ? "covered" : "run",
      ...(had > 0 ? { cut_off_usd: had } : {}),
      ...(spec.floor ? { floor: true as const } : {}),
      ...(spec.strategy ? { strategy: spec.strategy } : {}),
    };
  };

  input.rows.forEach((req, i) => {
    const id = `row-${i + 1}`;
    const bad = (why: string): void => void errors.push(`${id}: ${why}`);
    const lens = typeof req?.lens === "string" ? req.lens.trim() : "";
    if (lens === SCAN_PASS)
      return bad(`${SCAN_PASS} is stage 1's lens — a stage 2 row names a deep lens`);
    if (!allowed.includes(lens)) {
      return bad(
        !SCAN_DEEP_LENSES.includes(lens)
          ? `${JSON.stringify(lens)} is not a deep lens a scan can run (one of: ${allowed.join(", ")})`
          : allow.length > 0 && !allow.includes(lens)
            ? `${JSON.stringify(lens)} is not in [scan] lenses (${allow.join(", ")})`
            : `${JSON.stringify(lens)} is switched off by this repo's profile`,
      );
    }
    // The chain lens runs one strategy per row; no other lens has one.
    const said = typeof req.strategy === "string" ? req.strategy.trim() : "";
    let strategy: ScanChainStrategy | undefined;
    if (lens === CHAIN_PASS) {
      if (!(SCAN_CHAIN_STRATEGIES as readonly string[]).includes(said))
        return bad(
          `${CHAIN_PASS} needs a strategy — ${SCAN_CHAIN_STRATEGIES.join(" or ")} (delta and compose start from a pull request)` +
            (said !== "" ? `, not ${JSON.stringify(said)}` : ""),
        );
      strategy = said as ScanChainStrategy;
    } else if (said !== "") {
      return bad(`a strategy is the exploit-chain lens's alone — ${lens} takes none`);
    }
    const reason = typeof req.reason === "string" ? req.reason.trim().replace(/\s+/g, " ") : "";
    if (reason === "") return bad("no reason — say in one line what the lens should chase");
    if (reason.length > ROW_REASON_MAX)
      return bad(`the reason is ${reason.length} characters — one line, at most ${ROW_REASON_MAX}`);
    const tiers = lensTiers(input.lenses, lens, input.riskPasses);
    let tier: PassTier;
    // A request may name a tier in either spelling.
    const asked = typeof req.tier === "string" ? foldTier(req.tier) : undefined;
    if (req.tier === undefined || req.tier === null || req.tier === "") {
      tier = defaultRowTier(input, lens);
    } else if (asked !== undefined && tiers.includes(asked)) {
      tier = asked;
    } else {
      return bad(
        `${lens} cannot run at ${JSON.stringify(req.tier)} here — one of: ${tiers.join(", ")}`,
      );
    }
    const named = [
      ...new Set(
        (Array.isArray(req.files) ? req.files : [])
          .filter((p) => typeof p === "string")
          .map(cleanPath),
      ),
    ].filter((p) => p !== "");
    if (named.length === 0) return bad("no files");
    const problems: string[] = [];
    const lines = new Map<string, number>();
    for (const p of named) {
      if (!blobs.has(p)) problems.push(`${p} is not in the tree at the scan sha`);
      else if (!underPath(p, input.path))
        problems.push(`${p} is outside the scan's --path ${input.path}`);
      else if (isTestFile(p))
        problems.push(
          `${p} is a test — tests enter stage 2 only paired with the code they test; name that code`,
        );
      else if (isSweepSkipped(p))
        problems.push(`${p} is not code a lens reads (lockfile, generated, binary or prose)`);
      else if (excluded(p)) problems.push(`${p} is excluded from scans by [scan] exclude`);
      else {
        const n = input.linesOf(p);
        if (n === null) {
          const why = input.whyUnreadable?.(p) ?? null;
          problems.push(
            `${p} cannot be read as text${why === "binary" ? " (skipped: binary)" : why === "too-big" ? " (skipped: over the size cap)" : ""}`,
          );
        } else lines.set(p, n);
      }
    }
    if (problems.length > 0) return bad(problems.join("; "));
    const sorted = [...named].sort();
    const dedupe = `${rowLensKey(lens, strategy)}\0${sorted.join("\0")}`;
    if (seen.has(dedupe))
      return bad(`the same ${rowLensKey(lens, strategy)} row as an earlier one`);
    seen.add(dedupe);

    const rowLines = sorted.reduce((n, p) => n + lines.get(p)!, 0);
    // One file too big for one case is cut into line ranges; anywhere else a
    // row over one case is refused.
    const oversize = oversized(sorted, lines);
    if (!oversize && (sorted.length > input.budget.maxFiles || rowLines > input.budget.maxLines)) {
      const big = sorted.filter((p) => lines.get(p)! > input.budget.maxLines);
      return bad(
        `${sorted.length} files, ${rowLines} lines — over one case (${input.budget.maxFiles} files, ${input.budget.maxLines} lines); split it into narrower rows` +
          (big.length > 0
            ? ` (${big.join(", ")} ${big.length === 1 ? "is" : "are"} over one case alone — name ${big.length === 1 ? "it" : "each"} alone in a row and it is cut into line ranges)`
            : ""),
      );
    }
    const row = build({
      id,
      lens,
      ...(strategy ? { strategy } : {}),
      tier,
      reason,
      sorted,
      lines,
      pair: true,
      floor: false,
    });
    if (typeof row === "string") return bad(row);
    rows.push(row);
  });
  if (errors.length > 0) return { ok: false, errors };

  let floor: Stage2Floor | null = null;
  if (input.floor !== undefined) {
    const kept = input.floor.filter((l) => allowed.includes(l));
    // A security floor adds infra and the chain's forward and backward rows
    // where the tree has network or IAM resources for them to read.
    const because = input.networkIam ?? [];
    const added =
      because.length > 0 && kept.some((l) => SECURITY_FAMILY.includes(l))
        ? SECURITY_FLOOR_ADDS.filter((l) => allowed.includes(l) && !kept.includes(l))
        : [];
    // One floor entry per lens — per strategy for the chain lens.
    const entries = [...kept, ...added].flatMap(
      (lens): Array<{ lens: string; strategy?: ScanChainStrategy }> =>
        lens === CHAIN_PASS
          ? SCAN_CHAIN_STRATEGIES.map((strategy) => ({ lens, strategy }))
          : [{ lens }],
    );
    floor = {
      lenses: entries.map((e) => rowLensKey(e.lens, e.strategy)),
      skipped: input.floor.filter((l) => !allowed.includes(l)),
      ...(added.length > 0 ? { added: { lenses: added, because: because.slice(0, 5) } } : {}),
      covered: 0,
      named: 0,
    };
    // Stage 1's files: readable, not a test, a migration, an excluded glob
    // or an unreadable kind — and owned by a unit of the cut.
    const lines = new Map<string, number>();
    for (const p of inside) {
      if (stage1Exclusion(p, excluded) !== null) continue;
      const n = input.linesOf(p);
      if (n !== null) lines.set(p, n);
    }
    const owned = assign(input.cut, [...lines.keys()]).byUnit;
    const entryPoint = input.entryPoint;
    let n = 0;
    for (const { lens, strategy } of entries) {
      const key = rowLensKey(lens, strategy);
      const named = new Set(
        rows
          .filter((r) => !r.floor && rowLensKey(r.lens, r.strategy) === key)
          .flatMap((r) => r.files.map((f) => f.path)),
      );
      const cover = input.covered(readingKey(lens, input.kinds ?? [], strategy));
      const tier = defaultRowTier(input, lens);
      const lensRows: Stage2Row[] = [];
      for (const u of input.cut.units) {
        const files: string[] = [];
        for (const p of owned.get(u.name) ?? []) {
          if (named.has(p)) floor.named++;
          else if (cover.has(coverKey(p, blobs.get(p)!))) floor.covered++;
          else files.push(p);
        }
        if (files.length === 0) continue;
        for (const chunk of splitUnit(u.name, files, (p) => lines.get(p)!, input.budget)) {
          const row = build({
            id: "",
            lens,
            ...(strategy ? { strategy } : {}),
            tier,
            reason: `deep floor: ${key} over ${u.name}`,
            sorted: [...chunk.files].sort(),
            lines,
            pair: false,
            floor: true,
          });
          if (typeof row === "string")
            return { ok: false, errors: [`floor-${n + lensRows.length + 1}: ${row}`] };
          lensRows.push(row);
        }
      }
      // A threat model's entry points first, the cut's order kept otherwise.
      const ranked = entryPoint
        ? [
            ...lensRows.filter((r) => r.files.some((f) => entryPoint(f.path))),
            ...lensRows.filter((r) => !r.files.some((f) => entryPoint(f.path))),
          ]
        : lensRows;
      for (const row of ranked) rows.push({ ...row, id: `floor-${++n}` });
    }
    if (rows.length === 0) {
      return {
        ok: false,
        errors: [
          floor.lenses.length === 0
            ? `no row and no floor: every [scan] deep_lenses lens (${input.floor.join(", ")}) is switched off by this repo's profile or outside [scan] lenses`
            : floor.covered > 0
              ? "nothing left for the floor: the ledger already holds a deep reading of every file by every floor lens at this content"
              : `no row and no floor: stage 1 reads no file a unit of the cut owns${input.path ? ` under ${input.path}` : ""}`,
        ],
      };
    }
  }

  let total = 0;
  let over = 0;
  for (const r of rows) {
    if (r.status !== "run") continue;
    if (
      input.budgetUsd !== null &&
      (total + r.estimate_usd > input.budgetUsd + 1e-9 ||
        (r.cut_off_usd ?? 0) >= input.budgetUsd - 1e-9)
    ) {
      r.status = "over-budget";
      over += r.estimate_usd;
      continue;
    }
    total += r.estimate_usd;
  }
  const runnable = rows.filter((r) => r.status === "run").length;
  return { ok: true, rows, runnable, total_usd: total, over_budget_usd: over, floor };
}

/** The unit owning each tree path under `cut` (NO_UNIT for none). */
export function unitOwner(cut: UnitCut, paths: readonly string[]): (path: string) => string {
  const owner = new Map<string, string>();
  for (const [unit, ps] of assign(cut, paths).byUnit) for (const p of ps) owner.set(p, unit);
  return (p) => owner.get(p) ?? NO_UNIT;
}

// ---- the prompt ----------------------------------------------------------------

/** The lenses a security floor adds where the tree has network or IAM
 * resources (the chain lens as its forward and backward rows). */
export const SECURITY_FLOOR_ADDS: readonly string[] = ["pass-sec-infra", CHAIN_PASS];

/** The cases one row runs as: the row itself, or — a row over a file too
 * big for one case — one per range, `<row>#<i>`, each the ranged file plus
 * the paired tests. */
export function stage2Cases(
  row: Stage2Row,
): Array<{ id: string; part: number; parts: number; files: ScanCaseFile[]; lines: number }> {
  if (row.ranges === undefined)
    return [
      { id: row.id, part: 1, parts: 1, files: [...row.files, ...row.tests], lines: row.lines },
    ];
  const code = row.files[0]!;
  const tests = row.tests.reduce((n, t) => n + t.lines, 0);
  return row.ranges.map((r, i) => ({
    id: `${row.id}#${i + 1}`,
    part: i + 1,
    parts: row.ranges!.length,
    files: [{ ...code, lines: rangeCaseLines(r, 0), range: r }, ...row.tests],
    lines: rangeCaseLines(r, tests),
  }));
}

/** Stage-1 leads a stage-2 case carries at most. */
export const STAGE2_MAX_LEADS = 8;
/** A lead's reason is cut to this many characters. */
const LEAD_MAX_CHARS = 300;

/** A stage-1 suggestion as a stage-2 case reads it: which files, and what to
 * chase there. */
export interface Stage2Lead {
  files: string[];
  reason: string;
}

/**
 * The stage-1 suggestions a stage-2 row's cases carry: those naming the
 * row's lens and at least one of its code files, newest first (by `at`), one
 * per reason, at most `STAGE2_MAX_LEADS`. Each keeps only the row's files it
 * names; its reason is flattened to one line and capped. The companion's row reason is one line; what stage 1 saw in these
 * files is otherwise never in front of the lens. Pure.
 */
export function stage2Leads(
  row: Pick<Stage2Row, "lens" | "files">,
  suggestions: ReadonlyArray<{
    lens: string;
    files: readonly string[];
    reason: string;
    at?: string;
  }>,
): Stage2Lead[] {
  const mine = new Set(row.files.map((f) => f.path));
  const seen = new Set<string>();
  const out: Stage2Lead[] = [];
  const newest = [...suggestions].sort((a, b) => (b.at ?? "").localeCompare(a.at ?? ""));
  for (const s of newest) {
    if (s.lens !== row.lens) continue;
    const files = s.files.filter((f) => mine.has(f));
    // Model-written: one line, capped, so a lead can never pass for a
    // header or a findings block in the task string.
    const flat = s.reason.replace(/\s+/g, " ").trim();
    const reason = flat.length > LEAD_MAX_CHARS ? `${flat.slice(0, LEAD_MAX_CHARS - 1)}…` : flat;
    if (files.length === 0 || reason === "" || seen.has(reason)) continue;
    seen.add(reason);
    out.push({ files, reason });
    if (out.length >= STAGE2_MAX_LEADS) break;
  }
  return out;
}

/** What a strategy line tells the chain lens in a scan. */
const STRATEGY_NOTE: Readonly<Record<ScanChainStrategy, string>> = {
  forward:
    "start from each persona at the entry points in these files and follow what each grant reaches, to a goal or a dead end",
  backward:
    "start from the goals these files hold (where authority is granted, the tenant key, secrets, code-exec sinks) and find every writer that reaches each, back to an entry point",
};

/** The threat model's parts a family lens's scan case quotes: the controls
 * (what would defeat a finding) for every one, and the chain lens's
 * starting points besides. */
function threatModelParts(row: Pick<Stage2Row, "lens">): Parameters<typeof threatModelSection>[1] {
  if (row.lens === CHAIN_PASS) return ["personas", "crownJewels", "entryPoints", "controls"];
  return ["controls"];
}

/** The stage-2 task string for one row — or, for a ranged row, for the one
 * case whose `files` (from `stage2Cases`) are given. `leads` are what stage 1
 * pointed this lens at in the row's files (`stage2Leads`). A chain row says
 * its `Strategy:`; a security-family row quotes the threat model's controls
 * (the chain's personas, crown jewels and entry points too) as claims to
 * check, never proof — and nothing when there is no model. */
export function stage2CasePrompt(
  row: Stage2Row,
  ctx: PromptContext,
  caseFiles?: readonly ScanCaseFile[],
  leads: readonly Stage2Lead[] = [],
  threatModel: ThreatModel | null = null,
): string {
  const list = (fs: readonly ScanCaseFile[]): string =>
    fs.map((f) => focusLine(f, ctx.root)).join("\n");
  const code = caseFiles ? caseFiles.slice(0, row.files.length) : row.files;
  const model = SECURITY_FAMILY.includes(row.lens)
    ? threatModelSection(threatModel, threatModelParts(row))
    : [];
  return [
    `SCAN CASE ${ctx.caseId} — stage 2, ${row.id}: ${row.lens}${row.units.length > 1 ? ` across units ${row.units.join(", ")}` : ` in unit ${row.units[0]}`}.`,
    `Scan sha: ${ctx.sha}`,
    `Tree root (the repository at the scan sha, read-only): ${ctx.root}`,
    TREE_PATHS_NOTE,
    "",
    ...(row.strategy ? [`Strategy: ${row.strategy} — ${STRATEGY_NOTE[row.strategy]}.`, ""] : []),
    `Why this case: ${row.reason}`,
    ...(row.floor
      ? [
          leads.length > 0
            ? "This row is the deep scan's floor: every file is read with this lens whether or not a first look pointed here."
            : "This row is the deep scan's floor: every file is read with this lens whether or not a first look pointed here, so nobody names a shape for you — find it in the focus files yourself.",
        ]
      : []),
    ...(leads.length > 0
      ? [
          "",
          `What the first look pointed this lens at in these files (${leads.length} — leads to check first, not findings, and not the limit of your reading):`,
          ...leads.map((l) => `- ${l.files.map((f) => `\`${f}\``).join(", ")}: ${l.reason}`),
        ]
      : []),
    "",
    `Focus files (${code.length} — read each in full; they are one case because the problem may live between them):`,
    list(code),
    ...rangeNote(code),
    ...(row.tests.length > 0
      ? [
          "",
          `Their tests (${row.tests.length} — read them for the contract the code is held to; a missing test is not a finding):`,
          list(row.tests),
        ]
      : []),
    ...(model.length > 0 ? ["", ...model] : []),
    "",
    `Answer with the findings block headed \`FINDINGS ${row.lens} SCAN ${ctx.caseId} @${ctx.sha}\` (or NONE).`,
  ].join("\n");
}

/** The lines one range case reads: the range, and the paired tests that
 * ride in every range case — the row's total, its price and its cases all
 * count it this one way. */
function rangeCaseLines(r: FileRange, pairedLines: number): number {
  return r.end - r.start + 1 + pairedLines;
}

/** The key a stage-2 start must quote: the runnable rows, the sha, the
 * validator setting and the cap. */
export function stage2Key(parts: unknown): string {
  return planKey({ stage: 2, parts });
}
