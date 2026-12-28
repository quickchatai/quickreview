// Scan stage 1's run: preview, start, status, stop — the stateful
// half behind the companion's `scan_*` tools. The rules are scan.ts's; the
// records are ledger.ts's and findings.ts's; every effect goes through a port.
//
// Four promises, each structural:
//   * NOTHING RUNS UNSEEN. `start` must quote the key `preview` handed out; a
//     plan, sha, price or setting that moved since is refused, so the
//     operator always saw the cases and the price of what runs.
//   * THE FIRST SCAN CALIBRATES. With no measured price for this lens at
//     these settings, a preview offers only the CALIBRATION run — one case
//     from each of `[scan] calibration_units` units spread across the size
//     range, stopped hard at `calibration_max_usd`. Its cases are real stage-1
//     work (their findings and ledger rows count); what it adds is the price.
//     Every later preview is priced from the ledger's actual costs.
//   * HARD STOP AT THE ESTIMATE. The run's cap is the estimate the operator
//     approved (the calibration cap, for a calibration run). A case starts
//     only while what is spent, plus the estimates of the cases in flight,
//     plus its own estimate stays within the cap; the moment spending reaches
//     the cap — read LIVE, from the running cost the case runner reports as
//     each case goes, not only when a case ends — every case still in flight
//     is aborted and the run ends `capped`. A case that failed or was aborted
//     counts what it spent (its estimate when the runner cannot say), so
//     failures can never carry a run past the cap. A case runner that learns a
//     case's cost only when it ends (`CaseRunner.holdsCap`) cannot be watched:
//     there the cap is HANDED OUT before a case starts, so the parts never add
//     up to more than it, and what a case did not spend comes back when it
//     ends. A part holds one case, not the pool, so such a run has its own
//     prices and its own stop (handout.ts). What was not read stays
//     out of the ledger, so the next preview prices exactly the rest — and
//     runs it first: stage-1 and delta cases are ordered coverage-first
//     (scan.ts readTier: never read or cut short, then changed — stalest
//     reading first — then the rest), so the stop never starves the same
//     tail run after run. Stage-2 rows keep the proposal's order.
//     A person may take the stop away (`ScanRouted.spendLimit`): the run's
//     cap is then null, never a number that stands for "none". Nothing stops
//     it at a price, so the first scan needs no calibration run and reads its
//     whole plan, with an estimate once something is measured. The key covers
//     that too: a key shown under a stop never starts a run without one.
//   * STOP AND RESUME BY THE LEDGER. `stop` aborts in-flight cases and starts
//     no more. A run the companion was not there to finish (a TUI quit, an
//     expired login) reads as `interrupted` — unless another process sharing
//     the state home holds the driver lease for it (scanlease.ts: the
//     companion, or a `qcr scan` driver), when it reads as running and no
//     second run starts beside it. Either way, only FINISHED cases wrote
//     ledger rows, so starting again reads only what is left.
//
// A delta re-scan is the same run over the files whose content
// changed since the last scan (scan.ts changedSince) AND every file no
// complete reading covers at its content — never read, cut short, unreadable
// before (the plan's `owed`, read unread-first): priced from the ledger like
// any stage-1 preview — so never before calibration — and
// stopped hard at its estimate. Deep passes never ride a delta; stage 2 runs
// only when asked. Every run, delta or not, ends by RECONCILING the findings
// store (findings.ts): exact matches were already recognised case by case;
// what a re-read file no longer reports is fixed, or handed to the companion
// as a match question when a fresh finding might be the same one.
//
// DEPTH (`[scan] depth`, profile over config.toml): a deep run builds the
// agents deep (scanbuild.ts — the deep suggest and dig addenda), lifts stage
// 1's suggestion cap to `SCAN_DEEP_MAX_SUGGESTIONS`, writes `depth: "deep"` on
// its ledger rows and reads coverage at its depth: a file the ledger holds
// only a standard reading of is read again by a deep run (ledger.ts). It is
// priced from readings at its depth, or — when none prices it — from readings
// at the other depth, and the preview says so (`rate_across_depth`, a row's
// `across_depth`). A stage-2 proposal records the depth it was made at — the
// propose call's `deep`, else `[scan] depth` — and a start re-plans and
// builds at that depth; a deep one adds the floor (stage2.ts). The depth is
// part of a deep plan's key, so a key never starts a run at another depth.
//
// A FOLDER SCAN (`path`, scan.ts `scanPath`) plans the files under one
// folder alone: stage 1's cases, a delta's basis and a stage-2 proposal's
// rows and floor all stay inside it. The path is part of the key, so a key
// a preview of one folder handed out never starts a run over another, and a
// path that names no folder of the tree at the sha is refused as a usage
// error before anything is planned or priced. A folder run reconciles the
// findings like any run: only the files it re-read settle theirs, and a file
// gone from the tree settles its findings only inside the folder.
//
// Where a case runs: background pi subagents inside the companion (the case
// runner port), from the scan agent build — `pass-scan`, and the validator
// when `[scan] validator` is on, both built with the scan-mode anchor
// addendum. The tree they read is the reviewed checkout AT THE CHOSEN SHA,
// materialised read-only by the source port; the sha is recorded on every
// ledger row and finding.
//
// Stage 2 is the same run over a different plan: the companion
// PROPOSES rows (file set × deep lens × tier, cost — stage2.ts's rules),
// optionally fitted to a budget; the proposal is stored, and its key starts
// it — quoted by the companion on the operator's word, or by the TUI's click
// through the start channel (stage2request.ts). One case per row, the same
// hard stop at the approved estimate, the same ledger (keyed by the row's
// lens), the same findings store (filed under the unit owning each file).
//
// THE SECURITY FAMILY (`[scan] lenses`, `kinds`, `threat_model` and
// `[security] fold`):
//   * `[scan] lenses` bounds what stage 1 may suggest and stage 2 may run
//     (stage2.ts `stage2Lenses`); `[scan] kinds` drops, after parsing and
//     counted, every candidate of another kind (scan.ts `kindKept`) — a
//     security-only scan does not rest on prompt text alone. A security-
//     family lens's findings are security findings whatever kind it wrote
//     (`sqli`, none at all), so they are kept under a security `kinds`.
//     A filtered reading keeps its ledger rows under its own key (scan.ts
//     `readingKey`: stage 1's `pass-scan:kinds=…`, a stage-2 row's
//     `<lens>[:<strategy>]:kinds=…` when the filter drops anything the lens
//     could report): its own coverage and delta basis, so a security scan
//     and a general scan never mark each other's files read, and reconcile
//     lets it settle only the findings of a kind it keeps (scan.ts
//     `readingCovers`). A newer reading of other content under any key of
//     the lens supersedes the others' coverage (ledger.ts `coveredBy`), so
//     content that comes back after one settled a finding is read again.
//   * With `[security] fold` on, the skeptic's verdict on a SECURITY
//     candidate (severity.ts `isSecurityFinding`, the one rule PR rounds
//     and the scan share) it could not settle — the
//     word `unverifiable`, a `[same-principal]` or `[contrived-concurrency]`
//     class whose reason cites no `path:line`, or no mention at all — is
//     stored `needs-review`, its doubt kept as the proof gap, never
//     `doubtful`. The engine maps it, so a skeptic that ignores the
//     `scan-security-needs-review` addendum still cannot bury one.
//   * THE THREAT MODEL. A run reads the repository's `.qcr/threat-model.md`
//     from the tree at the scan sha, else the install profile's, else — when
//     `[scan] threat_model` is not `off` — the DRAFT this scan's stage 0
//     wrote. Its hash is part of every plan key, so editing the model
//     re-plans; stage 1 quotes the entries naming each case's files, a
//     security row of stage 2 its controls, and the deep floor reads its
//     entry-point files first.
//   * STAGE 0 (`proposeThreatModel` / `startThreatModel`) drafts that model
//     when `[scan] threat_model` is `always`, or `auto` with neither the
//     repository's nor the profile's: one case of the scan-only
//     `pass-sec-threat-model` lens, given the route inventory
//     (secfacts.ts), under the same key, lease and hard stop (`[scan]
//     calibration_max_usd` — it has no estimate before its first run). Its
//     draft goes to the state home only — `scan/threat-model.draft.md` and
//     `scan/threat-model.json` — never to the scanned tree: a person copies
//     it to `.qcr/threat-model.md` after reading it.
//     It is part of the scan, not an extra: while it is DUE (`auto` with no
//     model and no draft yet; `always` with no draft written at the scan
//     sha), a stage-1 or delta preview that would read anything carries its
//     proposal (`threat_model_stage`), a stage-1 start is refused naming it,
//     and `start` with stage 0's key starts stage 0 — so every entry point
//     that previews and starts a scan (`qcr scan`, the tools, the guided
//     /qcr-scan) drafts the model first, at the price it showed. Once the
//     draft is written the next preview is stage 1, reading it — unless a
//     repository or profile model exists (`always`): then the draft is a
//     revision for a person to adopt, and scans keep reading that model.
//
// ONE MODEL PER SCAN. A host that resolves the scan's model hands the route
// to every verb that plans or starts (`ScanRouted`): the plan shows it, the
// key covers it (a key shown under one model never starts a run under
// another), a start with no route is refused in the route's own words, and
// the run records it (`settings.model`). The runner resolves nothing and
// hands nothing to a case: the host that resolved the route also builds each
// case's host, on that one route. A host that names no model (the
// companion's tools) plans, keys and runs as before, and a stage-2 proposal
// keyed under a model is refused to it in words that say where it starts.
//
// Persistence: `<state home>/scan/run.json` (the current run and a short
// history), `scan/suggestions.json` (stage 1's deep-lens suggestions, the
// input to stage 2), `scan/stage2.json` (the latest stage-2 proposal),
// beside the ledger and the findings store — and the TUI's stop request
// and its answer (`scan/stop.json`, `scan/stop-result.json` —
// scanreport.ts, which also owns the run record's name and parser).
import { createHash } from "node:crypto";
import { posix } from "node:path";
import { globMatcherOrNothing } from "../glob.js";
import { VALIDATE_PASS } from "../include.js";
import type { LensTuningMap } from "../lenstuning.js";
import { SECURITY_FAMILY } from "../passes.js";
import { renderSecurityFacts, treeRouteInventory } from "../secfacts.js";
import { isSecurityFinding } from "../severity.js";
import {
  parseThreatModel,
  REPO_THREAT_MODEL_PATH,
  resolveThreatModel,
  threatModelEntryGlob,
  type ThreatModel,
} from "../threatmodel.js";
import { higherTier, type PassTier } from "../types.js";
import type { ScanConfig, ScanDepth } from "../reviewconfig.js";
import {
  RouteRefused,
  routeNoticeLines,
  type EngineName,
  type ModelRoute,
  type ProviderCredential,
  type RouteResult,
  type RouteSurface,
} from "../modelroute.js";
import { billedKey } from "../plankey.js";
import { NO_DOLLAR_LIMIT, scanSpentUsd, usd } from "../pricing.js";
import type { CaseOutcome, CaseRunner, Refusal, StateFs } from "./scanports.js";
import {
  FindingsStore,
  settled,
  type FindingDoubt,
  type ReconcileResult,
  type ReportedFinding,
  type Validity,
} from "./findings.js";
import {
  cutOffFiles,
  hadSpent,
  hadSpentBefore,
  handedPrice,
  handedStop,
  LEAST_USD,
  partOf,
  perCase,
  type CutOffFile,
  type HadSpent,
} from "./handout.js";
import {
  casesFor,
  coveredBy,
  lastScanned,
  Ledger,
  measuredRate,
  pricedUnder,
  newestRead,
  partialRanges,
  readings,
  untoldInLedger,
  type LedgerEntry,
  type RateKey,
} from "./ledger.js";
import {
  anchoredLines,
  calibrationCases,
  changedSince,
  coverKey,
  evidenceQuotesAnchor,
  findingFingerprint,
  isStage1Lens,
  kindKept,
  readingKey,
  normalizeCode,
  parseScanAnswer,
  parseValidatorAnswer,
  pathProblem,
  planKey,
  planStage1,
  scanPath,
  scanCasePrompt,
  scanValidatorPrompt,
  scenarioIsAnchored,
  survivorSource,
  threatModelSection,
  TREE_PATHS_NOTE,
  drainLanes,
  SCAN_DEEP_MAX_SUGGESTIONS,
  SCAN_PASS,
  stage1LensKey,
  underPath,
  type ExclusionReason,
  type PromptContext,
  type ScanCandidate,
  type ScanCasePlan,
  type ScanRate,
  type ScanSuggestion,
  type SkippedFile,
  type TreeFile,
  type UnreadableReason,
} from "./scan.js";
import {
  networkIamInventory,
  planStage2,
  priceStage2Row,
  rowLensKey,
  stage2Cases,
  stage2CasePrompt,
  stage2Leads,
  stage2Key,
  stage2Lenses,
  unitOwner,
  type Stage2Row,
  type Stage2RowRequest,
} from "./stage2.js";
import {
  keptRows,
  parseStage2File,
  parseStartRequest,
  parseStartResult,
  proposalDepth,
  STAGE2_FILE,
  STAGE2_RESULT_FILE,
  STAGE2_START_FILE,
  STAGE2_VERSION,
  type Stage2StartResult,
  type StoredStage2Proposal,
} from "./stage2request.js";
import type { UnitCut } from "./unitcut.js";
import { LEASE_RENEW_MS, type LeaseRecord, type ScanLease } from "./scanlease.js";
import {
  isDoubted,
  parseRunFile,
  parseStopRequest,
  parseStopResult,
  RUN_FILE,
  RUN_VERSION,
  SCAN_STOP_FILE,
  SCAN_STOP_RESULT_FILE,
  type ScanStopResult,
} from "./scanreport.js";

// ---- did the lens read? ------------------------------------------------------------

/**
 * Why a lens's answer is not a reading of its case, or null when it is. A
 * lens can answer NONE without opening a file; such an answer must not
 * record the files as read in the ledger, nor price the lens.
 *
 * `reads` is what the case runner saw the lens's file-read calls name
 * (`CaseOutcome.reads`); absent means the runner cannot tell, and unknown is
 * never judged as zero. A reading needs at least one focus file opened at
 * its path under the tree root. The runner reports each read resolved to the
 * file it opened, so a relative read counts exactly when it resolved inside
 * the tree: the lens runs outside the tree (first-party cwd), and a relative
 * `api/x.py` opened the app root's copy — another repository — which is no
 * reading of the case. A read left relative (a runner that cannot resolve)
 * is never credited, and a read of some other file (a CLAUDE.md, a caller)
 * is context, not the case. Pure.
 */
export function unreadFocus(
  reads: readonly string[] | undefined,
  focus: readonly string[],
  root: string,
): string | null {
  if (reads === undefined) return null;
  if (openedFocus(reads, focus, root)!.size > 0) return null;
  const n = focus.length;
  return `the lens read none of its ${n} focus file${n === 1 ? "" : "s"} (${reads.length} file-read call${reads.length === 1 ? "" : "s"} in all)`;
}

/**
 * The focus files a lens opened, by the same reading `unreadFocus` makes: a
 * read resolved inside the tree root naming the file. Null when the runner
 * cannot tell (`reads` absent). A focus file the lens never opened is no
 * reading of THAT file, whatever it read of the others: it gets no ledger
 * row, so it is read again and a reconcile never settles its findings fixed
 * from a reading that never happened. Pure.
 */
export function openedFocus(
  reads: readonly string[] | undefined,
  focus: readonly string[],
  root: string,
): Set<string> | null {
  if (reads === undefined) return null;
  const base = posix.normalize(`${root}/`);
  const opened = new Set(
    reads
      // pi strips one leading `@` from a path argument (its `stripAtPrefix`),
      // so `@/tree/x.py` opened `/tree/x.py`.
      .map((r) => (r.startsWith("@") ? r.slice(1) : r))
      .filter((r) => r.startsWith("/"))
      .map((r) => posix.normalize(r))
      .filter((r) => r.startsWith(base))
      .map((r) => r.slice(base.length)),
  );
  return new Set(focus.filter((f) => opened.has(posix.normalize(f))));
}

// ---- ports ---------------------------------------------------------------------

/** The repository at one sha, materialised where the lenses read it. */
export interface ScanTree {
  sha: string;
  /** Absolute path of the materialised tree — what the lens is told. */
  root: string;
  files: TreeFile[];
  read(path: string): string | null;
  lines(path: string): number | null;
  /** Why `read` answers null for a listed file (`binary`, `too-big`), or
   * null when it reads. Optional: a tree without it reports `unreadable`. */
  whyUnreadable?(path: string): UnreadableReason | null;
}

/** The reviewed checkout as a source of trees (READ-ONLY). */
export interface ScanSource {
  readonly location: string;
  /** The full commit sha `ref` names, or null (unknown ref, no checkout). */
  resolve(ref: string): string | null;
  /** The tree at `sha`, materialised; earlier trees other than `keep` may be
   * removed to bound the disk. */
  open(
    sha: string,
    keep: readonly string[],
  ): { ok: true; tree: ScanTree } | { ok: false; reason: string };
  /** The files (and content hashes) at `sha`, listed without materialising
   * anything, or null when git cannot list them — a delta's baseline. */
  list(sha: string): TreeFile[] | null;
}

/** The resolved settings a scan runs with: `config.toml [scan]` under the
 * profile's `[scan]` (the profile wins). The validator — the skeptic — has
 * no tier of its own: it runs at the tier of the lens it judges. */
export interface ScanSettings {
  scan: ScanConfig;
  /** The profile's per-lens tuning — which deep lenses stage 2 may run, at
   * which tiers and effort. */
  lenses?: LensTuningMap;
  /** `[models] risk_passes` — built at `deep` only. */
  riskPasses?: readonly string[];
  /** `[security] fold` after the profile: a security candidate the skeptic
   * could not settle is stored `needs-review`. Absent = off. */
  fold?: boolean;
  /** The install profile's `threat-model.md` (profiles.ts
   * `loadProfileThreatModel`); absent or null = none. The repository's own,
   * read from the tree at the scan sha, wins over it. */
  profileThreatModel?: string | null;
}

// ---- the scan's model ------------------------------------------------------------

/**
 * One scan's model, as its host resolved it before anything was planned
 * (packages/pi-plugin/src/modelroute.ts `resolveRoute`). A scan has one: the
 * host resolves it once for a preview and once for the start that quotes the
 * preview's key, and every case's host is handed that same route, so two
 * cases of one scan never run on two models. The runner resolves nothing: it
 * shows the route, keys the plan on it and records it on the run.
 */
export interface ScanRouted {
  /** The route, why there is none, or null: the host could not find out (a
   * sandbox that did not answer). Unknown is never taken for a route. */
  result: RouteResult | null;
  /** Who is speaking: how the lines name the way to change the model. */
  surface: RouteSurface;
  /** Why there is no route, in the host's words: it knows the agent dir, the
   * providers' names and the budget. Omitted: the refusal's plain sentence. */
  refusal?: string;
  /** The way to sign in where this answer was read, when it is not the
   * surface's own: a sandboxed scan reads the companion's login, which
   * `qcr login` never touches. Omitted: `qcr login`, or pi's `/login`. */
  login?: string;
  /** Each tier's spec as it will run on this route: the tier's own when the
   * config pins it to a model, else the route's at the tier's level. */
  tiers?: Readonly<Record<PassTier, string>>;
  /** Lines for the plan under the model line. */
  notes?: readonly string[];
  /** The engine the cases run on when it is not pi: named in the lines that
   * say "pi" otherwise. */
  engine?: EngineName;
  /** The model's lines in the host's own words, in place of the route's
   * (`routeNoticeLines` speaks of pi's credentials), or of the line that says
   * there is none. */
  modelLines?: readonly string[];
  /** How the engine is signed in, which says who pays, in its own words. */
  signIn?: string;
  /** No dollar limit: nothing stops a run at a price. */
  spendLimit?: "none";
  /** On an engine's flat plan: what a run does when the plan starts to bill. It ends
   * there ("stop"), or goes on and is billed ("go"). */
  whenBilled?: "stop" | "go";
  /** How the engine holds a dollar limit, when it is not to the cent: said
   * beside every stop. */
  capNote?: string;
}

/** A credential as a plan carries it: what kind it is and where pi found it.
 * Never a value, and never the label of an environment source. */
interface ScanModelCredential {
  kind: ProviderCredential["kind"];
  origin: ProviderCredential["origin"];
  subscription: boolean;
}

/** The route as a plan's `model` object: the review preview's own shape. */
export interface ScanModel {
  spec: string;
  provider: string;
  id: string;
  provider_name: string;
  source: ModelRoute["source"];
  pick: ModelRoute["pick"];
  pi_default: string | null;
  custom: boolean;
  moved_from: string | null;
  priced: boolean;
  ask: boolean;
  credential: ScanModelCredential;
}

/** What a plan says of the scan's model. Every field is absent when the host
 * named no model (a host that runs each case on its own choice). */
export interface ScanModelView {
  /** The model every case runs on; null: none resolves, or it is unknown,
   * and a start is refused. */
  model?: ScanModel | null;
  /** The host could not find the model out (a sandbox that did not answer):
   * `model` is null because nothing was read, not because pi has no
   * credential. Present, and true, only then. */
  model_unknown?: true;
  /** Every other usable provider with the model it would run, best first.
   * Empty when there is none; absent when the model is unknown, since no
   * provider was read. */
  alternatives?: Array<{
    spec: string;
    provider: string;
    provider_name: string;
    priced: boolean;
    credential: ScanModelCredential;
  }>;
  /** Each tier's spec as it will run. */
  tiers?: Readonly<Record<PassTier, string>>;
  /** The model in words: which, why, and how to change it; then the host's
   * notes. Text for a person, left out of the structured result. */
  model_lines?: string[];
  /** The engine the cases run on, and how it is signed in. Absent: pi. */
  engine?: EngineName & { sign_in?: string };
  /** On an engine: the host's notes, which `model_lines` ends with, for a reader of the
   * structured result. Absent: there are none. */
  notes?: readonly string[];
  /** The run has no dollar limit (its `cap_usd` is null). Absent: it has. */
  spend_limit?: "none";
  /** On an engine's flat plan (`ScanRouted.whenBilled`). */
  when_billed?: "stop" | "go";
  /** How the engine holds the limit. Absent: to the cent, or there is none. */
  cap_note?: string;
}

const credentialOf = (c: ProviderCredential): ScanModelCredential => ({
  kind: c.kind,
  origin: c.origin,
  subscription: c.subscription,
});

/** What one plan takes from the scan's route. */
interface PlannedModel {
  /** The plan's fields about the model. */
  view: ScanModelView;
  /** The route's spec, or null: no route was given, or none resolves. */
  spec: string | null;
  /** The model's part of a plan key: empty when no route was given, so a
   * scan whose host names no model keys exactly as before. */
  key: {
    model?: string;
    tiers?: Readonly<Record<PassTier, string>>;
    /** `billedKey` (plankey.ts). */
    when_billed?: "go";
  };
  /** Why nothing may start: a route was asked for and there is none. */
  blocker: string | null;
  /** The run is started with no dollar limit. */
  noLimit: boolean;
}

/** A cap as a plan key covers it: in millionths, or null where there is none. */
const capKey = (cap: number | null): number | null => (cap === null ? null : Math.round(cap * 1e6));

/** Read the host's answer about the model into what a plan shows and keys. */
function plannedModel(routed: ScanRouted | undefined): PlannedModel {
  if (routed === undefined) return { view: {}, spec: null, key: {}, blocker: null, noLimit: false };
  const notes = routed.notes ?? [];
  const noLimit = routed.spendLimit === "none";
  const run: ScanModelView = {
    ...(routed.engine !== undefined
      ? {
          engine: {
            id: routed.engine.id,
            name: routed.engine.name,
            version: routed.engine.version,
            ...(routed.signIn !== undefined ? { sign_in: routed.signIn } : {}),
          },
          ...(notes.length > 0 ? { notes } : {}),
          ...(routed.whenBilled !== undefined ? { when_billed: routed.whenBilled } : {}),
        }
      : {}),
    ...(noLimit
      ? { spend_limit: "none" as const }
      : routed.capNote !== undefined
        ? { cap_note: routed.capNote }
        : {}),
  };
  const r = routed.result;
  if (r !== null && r.ok) {
    const route = r.route;
    const tiers = routed.tiers !== undefined ? { tiers: routed.tiers } : {};
    return {
      view: {
        model: {
          spec: route.spec,
          provider: route.provider,
          id: route.modelId,
          provider_name: route.providerName,
          source: route.source,
          pick: route.pick,
          pi_default: route.piDefaultId,
          custom: route.custom,
          moved_from: route.movedFrom,
          priced: route.priced,
          ask: route.ask,
          credential: credentialOf(route.credential),
        },
        alternatives: route.alternatives.map((a) => ({
          spec: a.spec,
          provider: a.provider,
          provider_name: a.providerName,
          priced: a.priced,
          credential: credentialOf(a.credential),
        })),
        ...tiers,
        ...run,
        model_lines: [...(routed.modelLines ?? routeNoticeLines(route, routed.surface)), ...notes],
      },
      spec: route.spec,
      key: {
        model: route.spec,
        ...tiers,
        ...billedKey(routed, noLimit),
      },
      blocker: null,
      noLimit,
    };
  }
  // An unknown route: the plan is still shown, and nothing starts. Nothing
  // was read, so the plan says so and names no provider, not even "none".
  if (r === null) {
    const why = routed.refusal ?? "it could not be read";
    return {
      view: {
        model: null,
        model_unknown: true,
        ...run,
        model_lines: [...(routed.modelLines ?? [`model: unknown (${why})`]), ...notes],
      },
      spec: null,
      key: {},
      blocker: `the scan's model is unknown (${why}): nothing starts until it is known`,
      noLimit,
    };
  }
  // No route: the same, in the route's words.
  const plain = new RouteRefused(r.refusal).message;
  const login = routed.login ?? (routed.surface === "plugin" ? "/login" : "qcr login");
  const head = `model: none (${
    r.refusal.code === "no-credential" ? `no model credential: ${login}` : plain
  })`;
  return {
    view: {
      model: null,
      alternatives: [],
      ...run,
      model_lines: [...(routed.modelLines ?? [head]), ...notes],
    },
    spec: null,
    key: {},
    blocker: routed.refusal ?? plain,
    noLimit,
  };
}

/** A start's refusal when its host named a route and there is none: said in
 * the route's own words, before anything is planned. */
function refusedModel(routed: ScanRouted | undefined): Refusal | null {
  const blocker = plannedModel(routed).blocker;
  return blocker === null ? null : { ok: false, errors: [blocker] };
}

export interface ScanPorts {
  state: StateFs;
  clock: () => Date;
  /** Runs one case as background subagents, from the scan agent build. */
  cases: CaseRunner;
  source: ScanSource;
  /** The SAVED unit cut (the engine's), or why there is none. */
  savedCut: () => { ok: true; cut: UnitCut } | Refusal;
  settings: () => { ok: true; settings: ScanSettings } | Refusal;
  /** (Re)build the scan agents where `cases` reads them. */
  buildAgents: (settings: ScanSettings) => { ok: true } | Refusal;
  /** After the run's reconcile: close the tickets of promoted findings it
   * found fixed (triage.ts `closeFixed`). Absent: nothing closes. */
  closeFixedTickets?: () => Promise<{ closed: readonly unknown[]; problems: readonly string[] }>;
  /** The driver lease shared with other processes over this state home
   * (scanlease.ts). Absent: this runner knows only its own run, and any
   * other run recorded as running reads as interrupted. */
  lease?: ScanLease;
  log?: (line: string) => void;
}

// ---- records -------------------------------------------------------------------

export { RUN_FILE, RUN_VERSION };
export const SUGGESTIONS_FILE = "scan/suggestions.json";
/** Under the state home: every case's event stream, one directory per run
 * (`caserunner.ts` `transcriptFile`). */
export const SCAN_TRANSCRIPTS_DIR = "scan/transcripts";
/** Summaries of finished runs kept beside the current one. */
export const RUN_HISTORY = 20;

export type ScanMode = "calibration" | "stage1" | "delta" | "stage2" | "threat-model";

/** Stage 0's lens (agents/scan/pass-sec-threat-model.md): scan-only, a leaf. */
export const THREAT_MODEL_PASS = "pass-sec-threat-model";
/** Under the state home: the threat-model stage's draft, and its record. */
export const THREAT_MODEL_DRAFT_FILE = "scan/threat-model.draft.md";
export const THREAT_MODEL_RECORD_FILE = "scan/threat-model.json";
/** The one case a threat-model run reads. */
export const THREAT_MODEL_CASE = "threat-model";
export type ScanCaseStatus = "pending" | "running" | "done" | "failed" | "stopped" | "skipped";
export type ScanRunState = "running" | "complete" | "partial" | "stopped" | "capped";

export interface ScanCaseState {
  id: string;
  unit: string;
  part: number;
  parts: number;
  files: string[];
  /** A file read in line ranges: the range this case reports inside. */
  ranges?: Array<{ path: string; start: number; end: number; total: number }>;
  lines: number;
  estimate_usd: number | null;
  status: ScanCaseStatus;
  /** Stage 1 plus the validator; null when the runner could not price it. */
  cost_usd: number | null;
  /** Set when a limit was handed out to the case before it started and nobody
   * told what it spent: what it was handed, all of which counts as spent. */
  handed_usd?: number;
  /** Set when the case used up its part of a limit that was handed out: that part,
   * or what it had spent by then where that is more. It costs more than that, so
   * the next plan that reads it prices it at no less (handout.ts). */
  cut_usd?: number;
  findings: number;
  /** Findings the validator doubted — kept, marked "may not be valid". */
  doubted: number;
  /** Findings the skeptic confirmed / found likely (absent on records
   * written before the tiers). */
  confirmed?: number;
  likely?: number;
  /** Security findings stored `needs-review` (`[security] fold`); counted
   * here, never in `doubted`. Absent: none. */
  needs_review?: number;
  /** Candidates of a kind `[scan] kinds` does not keep, dropped after
   * parsing. Absent: none. */
  off_kind?: number;
  /** Answer items that could not be read or anchored. */
  dropped: number;
  /** The lens's file-read calls, counted; absent when the runner could not
   * tell. */
  reads?: number;
  /** Focus files the lens never opened — no coverage, read again. Absent
   * when it opened every one, or the runner could not tell. */
  unopened?: string[];
  /** The case's and its validator's event streams, relative to
   * `SCAN_TRANSCRIPTS_DIR`; absent when none was kept. */
  transcript?: string;
  validator_transcript?: string;
  suggestions: ScanSuggestion[];
  error: string | null;
  started_at: string | null;
  finished_at: string | null;
  /** Stage 2: the row's lens, tier, reason and every unit it spans. */
  lens?: string;
  tier?: PassTier;
  reason?: string;
  units?: string[];
}

export interface ScanRun {
  id: string;
  mode: ScanMode;
  sha: string;
  /** A folder scan's folder (scan.ts `scanPath`); absent for the whole repo. */
  path?: string;
  plan_key: string;
  started_at: string;
  finished_at: string | null;
  state: ScanRunState;
  /** The hard stop: the approved estimate, or the calibration cap. A limit that is
   * handed out can stop above the estimate (handout.ts), as its preview said.
   * Null: the run was started with no dollar limit. */
  cap_usd: number | null;
  estimate_usd: number | null;
  /** Priced cost, plus the estimate of every case that finished unpriced (or
   * what it was handed, `handed_usd`). */
  spent_usd: number;
  unpriced_cases: number;
  settings: {
    tier: PassTier;
    effort: string;
    validator: boolean;
    validate_tier: PassTier | null;
    /** `"deep"` for a deep run; absent = standard. */
    depth?: ScanDepth;
    /** The model the scan's host resolved for it (`provider/id`): the one
     * route every case's host was handed. Absent: its host named none. */
    model?: string;
  };
  cases: ScanCaseState[];
  /** What earlier runs' cases had spent when they used up their part, over files no
   * case has finished since (handout.ts). Absent: there are none. */
  cut_off_before?: CutOffFile[];
  problems: string[];
  /** What the run's end did to the stored findings; null until it
   * ran, or when it could not. */
  matching?: ReconcileResult | null;
  /** Tickets of promoted findings this run's end closed as fixed. */
  tickets_closed?: number;
  /** The threat model the run's cases read: where from and its hash.
   * Absent: none. */
  threat_model?: { source: ThreatModel["source"]; hash: string };
}

export interface ScanRunSummary {
  id: string;
  mode: ScanMode;
  sha: string;
  state: ScanRunState | "interrupted";
  started_at: string;
  finished_at: string | null;
  cases_done: number;
  cases: number;
  findings: number;
  spent_usd: number;
  /** What the run spent is not known, since nobody told the cost of a case.
   * Under a limit that was handed out, `spent_usd` counts such a case at all it
   * was handed; with no limit it leaves the case out, and is no figure to show. */
  cost_unknown?: true;
  /** The run had no dollar limit. Absent: it had one. */
  spend_limit?: "none";
}

export interface RunFile {
  version: number;
  current: ScanRun | null;
  history: ScanRunSummary[];
}

export interface StoredSuggestion extends ScanSuggestion {
  unit: string;
  sha: string;
  run: string;
  at: string;
}

// ---- views ---------------------------------------------------------------------

export interface ScanPreview extends ScanModelView {
  key: string;
  mode: ScanMode;
  sha: string;
  /** A folder scan's folder; null for the whole repo. */
  path: string | null;
  cases: Array<ScanCasePlan & { estimate_usd: number | null }>;
  files: number;
  lines: number;
  /** Null for a calibration run: that is what it measures. Null too for a run
   * with no dollar limit while nothing is measured. */
  estimate_usd: number | null;
  /** The run would stop hard here. Null: it has no dollar limit. */
  cap_usd: number | null;
  rate: ScanRate | null;
  /** The run's depth (`[scan] depth`). */
  depth: ScanDepth;
  /** The rate stands on readings at the other depth: nothing at this depth
   * is priced at these settings yet. */
  rate_across_depth: boolean;
  /** Priced cases the rate stands on, and how many calibration wants. */
  calibration: { measured: number; wanted: number };
  /** Stage-1 cases a calibration run leaves for the next one (0 for any
   * other run, which reads every case it plans). */
  remaining_cases: number;
  excluded: Record<ExclusionReason, number>;
  covered: number;
  unassigned: string[];
  unreadable: number;
  /** The unreadable files by path and reason — `skipped: binary` is said,
   * never silently absent. */
  skipped: SkippedFile[];
  settings: ScanRun["settings"] & { exclude: string[]; concurrency: number };
  /** A delta: the last scan's sha it compares against, and how many of its
   * files are unchanged since but still owed a complete reading (never read,
   * cut short, unreadable before). Null for a full preview. `owed_shallow`
   * (a deep delta only): how many of those a complete standard reading covers
   * at this content — owed only because no deep reading does. */
  delta: { since: string; owed: number; owed_shallow?: number } | null;
  /** Set when there is nothing to read but the findings still owe a
   * reconcile: why. The run reads no case and only settles them. */
  reconcile_only?: string;
  /** Why a start would be refused whatever the key. */
  blockers: string[];
  /** The threat model the cases would read (where from, its hash — part of
   * the key). Absent: none. */
  threat_model?: { source: ThreatModel["source"]; hash: string };
  /** Stage 0 is due before this scan (`[scan] threat_model`, see the module
   * header): its proposal. A stage-1 start is refused while it is set;
   * `start` with ITS key starts stage 0, and the next preview is stage 1.
   * Absent: nothing to draft first. */
  threat_model_stage?: ThreatModelPreview;
  /** Why the repository's `.qcr/threat-model.md`, listed in the tree, could
   * not be read (`too-big`, `binary`, `empty`, …): the scan reads no model
   * in its place but the profile's, and never drafts over it under `auto`.
   * Absent: none listed, or it was read. */
  threat_model_problem?: string;
}

/** What `proposeThreatModel` answers: whether stage 0 would run and why, what
 * it would read, its price and the key a start must quote. */
export interface ThreatModelPreview {
  key: string;
  mode: "threat-model";
  sha: string;
  /** Why it runs (`[scan] threat_model` and what exists), or why not. */
  why: string;
  /** The repository's or the profile's model it would revise (`always`), or
   * null — none exists. A draft never counts as one. */
  existing: { source: ThreatModel["source"]; hash: string } | null;
  /** What the last finished threat-model run cost here, or null: none has
   * run, so there is no estimate. */
  estimate_usd: number | null;
  /** The hard stop: `[scan] calibration_max_usd`, or the estimate when
   * the last run cost more. Null: the run has no dollar limit. */
  cap_usd: number | null;
  tier: PassTier;
  /** The route inventory the lens is handed (secfacts.ts), rendered. */
  inventory: string;
  /** Why a start would be refused whatever the key. */
  blockers: string[];
}

/** What every plan reads first (`ScanRunner.prerequisites`). */
interface PlanPrerequisites {
  ok: true;
  settings: ScanSettings;
  cut: UnitCut;
  sha: string;
  tree: ScanTree;
  entries: LedgerEntry[];
}

export interface ScanStatus {
  ok: boolean;
  problems: string[];
  run: (ScanRun & { display: ScanRunState | "interrupted" }) | null;
  active: boolean;
  history: ScanRunSummary[];
  /** `files`: distinct paths stage 1 read; `deep_files`: distinct file × lens
   * pairs stage 2 read; `unpriced_cases`: cases whose cost nobody told, which
   * `cost_usd` leaves out. Absent: none. */
  ledger: {
    files: number;
    deep_files: number;
    cost_usd: number;
    unpriced_cases?: number;
  } | null;
}

/** What `proposeStage2` answers. */
export type Stage2Proposal = StoredStage2Proposal;

const EPS = 1e-9;
const clean = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** A folder scan's `path` read against the tree at `sha`: the normalised
 * folder (null for the whole repo), or a usage refusal — absolute, above the
 * root, or no folder of the tree. */
function scopeOf(
  raw: string | null | undefined,
  tree: Pick<ScanTree, "files">,
  sha: string,
): { ok: true; path: string | null } | Refusal {
  if (raw === undefined || raw === null) return { ok: true, path: null };
  const p = scanPath(raw);
  if (!p.ok) return { ok: false, errors: [p.why], usage: true };
  const problem = pathProblem(p.path, tree.files, sha);
  return problem === null ? p : { ok: false, errors: [problem], usage: true };
}

/** ` under <path>` for a folder scan's messages. */
const inPath = (path: string | null): string => (path === null ? "" : ` under ${path}`);

/** The refusal while another process holds the driver lease. */
const heldElsewhere = (l: LeaseRecord): string =>
  l.run === null
    ? `a scan is starting in another process (pid ${l.pid} on ${l.host}) — wait for it, then check the status`
    : `scan ${l.run} is running in another process (pid ${l.pid} on ${l.host}) — stop it there or wait for it`;
/** The validator's variant at the tier of the lens it judges — never raised:
 * the scan validator is the skeptic, at the same tier. */
const validatorAgent = (tier: PassTier): string => `${VALIDATE_PASS}--${tier}`;

/** Why a candidate the skeptic's answer never mentioned is doubtful. */
export const UNMENTIONED_REASON =
  "the skeptic listed it neither as a survivor nor under DOUBTED — kept, not upheld";

/** A finding on its way to the store, with the skeptic's judgement. */
interface KeptFinding {
  cand: ScanCandidate;
  code: string;
  quoted: boolean;
  validity: Validity | null;
  scenario: string | null;
  doubt: FindingDoubt | null;
}

/** The doubt classes a security candidate keeps only with a citation. */
const CITED_CLASSES: readonly string[] = ["same-principal", "contrived-concurrency"];

/**
 * The tier a skeptic's doubt on a candidate stores, under `[security] fold`:
 * `needs-review` for a SECURITY candidate it could not settle — the word
 * `unverifiable`, a same-principal or contrived-concurrency class whose
 * reason cites no `path:line`, or no mention at all (`doubt` null) — else
 * `doubtful`. With fold off, or for any other candidate, always `doubtful`.
 * Pure.
 */
export function doubtTier(
  cand: Pick<ScanCandidate, "kind">,
  lens: string,
  doubt: Pick<FindingDoubt, "word" | "reason" | "class"> | null,
  fold: boolean,
): "needs-review" | "doubtful" {
  if (!fold || !isSecurityFinding(cand.kind, lens)) return "doubtful";
  if (doubt === null || doubt.word === "unverifiable") return "needs-review";
  const cls = doubt.class ?? null;
  if (cls !== null && CITED_CLASSES.includes(cls) && !scenarioIsAnchored(doubt.reason))
    return "needs-review";
  return "doubtful";
}

/** One case of a run, whatever the stage: what it reads, with which lens at
 * which tier and effort, what it is told, and where its findings are filed. */
interface CaseJob {
  plan: ScanCasePlan & { estimate_usd: number | null };
  lens: string;
  tier: PassTier;
  effort: string;
  prompt: (ctx: PromptContext) => string;
  /** The validator's view of the case, e.g. `stage 1, unit app`. */
  label: string;
  /** The unit a finding at `path` is filed under. */
  unitOf: (path: string) => string;
  /** Stage 1 reads and stores deep-lens suggestions; stage 2 does not. */
  suggestions: boolean;
  /** Stage 1: the deep lenses its SUGGEST block may name. Absent: every
   * deep lens (`SCAN_DEEP_LENSES`). */
  deepLenses?: readonly string[];
  /** Stage 2: why the row, and every unit it spans. */
  reason?: string;
  units?: string[];
  /** Stage 2: the budget its rows were fitted to. No plan under it hands the case
   * more. Absent: none was named. */
  budgetUsd?: number;
  /** Where the case's ledger rows are kept (scan.ts `readingKey`): the
   * lens, a chain row's `<lens>:<strategy>`, either with the `:kinds=…`
   * scope of a `[scan] kinds` filter that dropped anything the lens could
   * report — stage 1's `pass-scan:kinds=…` among them. Absent: `lens`. */
  ledgerLens?: string;
  /** Stage 0: the case writes the threat-model draft, never findings. */
  threatModel?: true;
}

/** What one case was handed of the run's dollar limit, when its runner holds
 * the limit itself (`CaseRunner.holdsCap`). */
interface CasePart {
  readonly usd: number;
  /** The case ended because it had nothing left of it. */
  used: boolean;
}

type Stage2Planned =
  | {
      ok: true;
      proposal: StoredStage2Proposal;
      tree: ScanTree;
      settings: ScanSettings;
      cut: UnitCut;
      threatModel: ThreatModel | null;
      model: PlannedModel;
      /** What each case of these rows is priced at. */
      prices: (rows: readonly Stage2Row[]) => Map<string, number>;
    }
  | Refusal;

interface Planned {
  preview: ScanPreview;
  tree: ScanTree;
  settings: ScanSettings;
  threatModel: ThreatModel | null;
}

/** A threat model as a run record and a preview name it. */
const modelRef = (
  tm: ThreatModel | null,
): { threat_model?: { source: ThreatModel["source"]; hash: string } } =>
  tm === null ? {} : { threat_model: { source: tm.source, hash: tm.hash } };

/** The stage-0 key's view of the draft record: a digest of its text (sha,
 * hash, run, time), or null when there is none. */
function draftKey(record: string | null): string | null {
  return record === null ? null : createHash("sha256").update(record).digest("hex");
}

/** The model's part of a plan key: absent when there is none, so a scan with
 * no threat model keys exactly as before. */
const modelKey = (tm: ThreatModel | null): { threat_model?: string } =>
  tm === null ? {} : { threat_model: tm.hash };

/** The run record, read totally: an unreadable file is the error beside an
 * empty record, never a throw (the portrait and the re-tune read it too). */
export function readRunFile(state: StateFs): { file: RunFile; error: string | null } {
  const empty: RunFile = { version: RUN_VERSION, current: null, history: [] };
  let text: string | null;
  try {
    text = state.read(RUN_FILE);
  } catch (err) {
    return { file: empty, error: `${RUN_FILE} in ${state.location} cannot be read: ${clean(err)}` };
  }
  if (text === null) return { file: empty, error: null };
  try {
    return { file: parseRunFile(text), error: null };
  } catch (err) {
    return {
      file: empty,
      error: `${RUN_FILE} in ${state.location} is not a scan record this version reads (${clean(err)}) — nothing will overwrite it; move it aside to scan again`,
    };
  }
}

export function runSummary(run: ScanRun, state: ScanRunSummary["state"]): ScanRunSummary {
  return {
    id: run.id,
    mode: run.mode,
    sha: run.sha,
    state,
    started_at: run.started_at,
    finished_at: run.finished_at,
    cases_done: run.cases.filter((c) => c.status === "done").length,
    cases: run.cases.length,
    findings: run.cases.reduce((n, c) => n + c.findings, 0),
    spent_usd: run.spent_usd,
    ...(scanSpentUsd(run) === null || run.cases.some((c) => c.handed_usd !== undefined)
      ? { cost_unknown: true as const }
      : {}),
    ...(run.cap_usd === null ? { spend_limit: "none" as const } : {}),
  };
}

/**
 * The scan runs that finished — complete, partial, stopped or capped —
 * newest first (what a portrait refresh and a re-tune stand on). A
 * run still `running` in the file is either live or was interrupted; neither
 * is a scan whose findings are settled.
 */
export function finishedRuns(state: StateFs): { runs: ScanRunSummary[]; error: string | null } {
  const { file, error } = readRunFile(state);
  const out: ScanRunSummary[] = [];
  if (file.current && file.current.state !== "running")
    out.push(runSummary(file.current, file.current.state));
  for (const h of file.history) {
    if (h.state !== "running" && h.state !== "interrupted" && !out.some((r) => r.id === h.id))
      out.push(h);
  }
  out.sort((a, b) => (b.finished_at ?? b.started_at).localeCompare(a.finished_at ?? a.started_at));
  return { runs: out, error };
}

// ---- stage 0: the threat model's prompt and answer --------------------------------

/** The header a threat-model answer starts with. */
export const THREAT_MODEL_ANSWER = "THREAT MODEL";

/** The `##` sections a draft is written in — threatmodel.ts reads them. */
export const THREAT_MODEL_SECTIONS = [
  "Entry points",
  "Personas",
  "Crown jewels",
  "Controls",
  "Sinks",
  "Network controls",
  "Data isolation",
  "Token lifetimes",
] as const;

/** Stage 0's task string: the tree, the route inventory the lens starts from,
 * the model it revises (`always` over an existing one) quoted as data, and
 * the answer's shape. */
export function threatModelCasePrompt(
  ctx: PromptContext,
  inventory: string,
  existing: ThreatModel | null,
): string {
  const revise = threatModelSection(existing, [
    "entryPoints",
    "personas",
    "crownJewels",
    "controls",
    "sinks",
    "network",
    "dataIsolation",
    "tokenLifetimes",
  ]);
  return [
    `SCAN CASE ${ctx.caseId} — stage 0, the threat model.`,
    `Scan sha: ${ctx.sha}`,
    `Tree root (the repository at the scan sha, read-only): ${ctx.root}`,
    TREE_PATHS_NOTE,
    "",
    ...(inventory !== ""
      ? [inventory, ""]
      : ["No route inventory could be read: find the entry points yourself.", ""]),
    ...(revise.length > 0
      ? [
          "The current model, to revise — keep what the code still shows, correct what it does not:",
          ...revise,
          "",
        ]
      : []),
    `Answer with a line \`${THREAT_MODEL_ANSWER} ${ctx.caseId} @${ctx.sha}\`, then the threat model as Markdown in these \`##\` sections, in this order: ${THREAT_MODEL_SECTIONS.join(", ")}. Every entry is one list item that starts with the backticked repo-relative path or glob it is about.`,
  ].join("\n");
}

/**
 * Read stage 0's answer: the Markdown after the `THREAT MODEL` line (a
 * surrounding code fence taken off), or why it is none — no header, or no
 * entry in any section threatmodel.ts reads. Pure.
 */
export function parseThreatModelAnswer(
  output: string,
): { ok: true; text: string } | { ok: false; reason: string } {
  const lines = output.split(/\r?\n/);
  const at = lines.findIndex((l) => l.trim().replace(/[`*]/g, "").startsWith(THREAT_MODEL_ANSWER));
  if (at < 0) return { ok: false, reason: `the answer carried no \`${THREAT_MODEL_ANSWER}\` line` };
  let body = lines.slice(at + 1);
  while (body.length > 0 && body[0]!.trim() === "") body.shift();
  while (body.length > 0 && body[body.length - 1]!.trim() === "") body.pop();
  if (
    body.length >= 2 &&
    /^\s*(```|~~~)/.test(body[0]!) &&
    /^\s*(```|~~~)\s*$/.test(body[body.length - 1]!)
  )
    body = body.slice(1, -1);
  const text = `${body.join("\n").trim()}\n`;
  const tm = parseThreatModel(text, "draft");
  const entries =
    tm.entryPoints.length +
    tm.personas.length +
    tm.crownJewels.length +
    tm.controls.length +
    tm.sinks.length +
    tm.network.length +
    tm.dataIsolation.length +
    tm.tokenLifetimes.length;
  if (entries === 0)
    return {
      ok: false,
      reason: `the answer named no entry under any threat-model section (${THREAT_MODEL_SECTIONS.join(", ")})`,
    };
  return { ok: true, text };
}

/** The draft file: a comment that says it is a DRAFT and how a person makes
 * it the repository's, then the model's text. */
function draftFileText(text: string, run: Pick<ScanRun, "id" | "sha">, at: string): string {
  return (
    `<!-- DRAFT threat model, written by the scan's threat-model stage (${run.id}, at ${run.sha.slice(0, 12)}, ${at}). ` +
    `No person has reviewed it. Read it, correct it, and copy it to ${REPO_THREAT_MODEL_PATH} in the repository to make it the repository's. -->\n\n` +
    text
  );
}

export class ScanRunner {
  private active: {
    id: string;
    sha: string;
    abort: AbortController;
    done: Promise<void>;
    /** Put why it is stopped on its record. */
    note: (reason: string) => void;
  } | null = null;
  private starting = false;
  /** The commit a start still planning has opened: its tree is kept, like
   * the active run's, from a preview or proposal planned meanwhile. */
  private startingSha: string | null = null;
  private consuming = false;
  /** Renews the driver lease from a start's claim to its run's end. */
  private renewTimer: ReturnType<typeof setInterval> | null = null;
  /** The run the lease is renewed for (null while a start plans). */
  private leaseRun: string | null = null;
  /** Runs whose driver lease was lost: stopped, and never written again —
   * the run record is the new holder's. */
  private readonly fenced = new Set<string>();
  private readonly ledger: Ledger;
  private readonly findings: FindingsStore;

  constructor(private readonly ports: ScanPorts) {
    this.ledger = new Ledger(ports.state);
    this.findings = new FindingsStore(ports.state);
  }

  // -- the run file --

  private load(): { file: RunFile; error: string | null } {
    return readRunFile(this.ports.state);
  }

  private store(file: RunFile): void {
    // A run that lost the lease owns the record no more.
    if (file.current !== null && this.fenced.has(file.current.id)) return;
    this.ports.state.write(RUN_FILE, `${JSON.stringify(file, null, 1)}\n`);
  }

  private summary(run: ScanRun, state: ScanRunSummary["state"]): ScanRunSummary {
    return runSummary(run, state);
  }

  /** A run's limit is handed out before its cases start (handout.ts). */
  private get handsOut(): boolean {
    return this.ports.cases.holdsCap === true;
  }

  /** What a case at these settings had spent when it used up its part of a limit
   * that was handed out. A runner that is watched hands out none. */
  private hadSpent(model: PlannedModel, validator: boolean, depth: ScanDepth): HadSpent {
    const cut = this.handsOut ? cutOffFiles(this.load().file.current) : [];
    return hadSpent(cut, { model: model.spec, validator, depth });
  }

  // -- the plan --

  /** What every plan reads first: the settings, the saved cut, the commit
   * `ref` names (default HEAD), its tree and the ledger. Opening a tree
   * prunes the others, never the active run's nor a planning start's;
   * `claim` (a start planning) marks this one as the starting start's. */
  private prerequisites(ref: string | undefined, claim: boolean): PlanPrerequisites | Refusal {
    const other = this.ports.lease?.other();
    if (other) return { ok: false, errors: [heldElsewhere(other)] };
    const s = this.ports.settings();
    if (!s.ok) return s;
    const cut = this.ports.savedCut();
    if (!cut.ok) return cut;
    const wanted = (ref ?? "").trim() || "HEAD";
    const sha = this.ports.source.resolve(wanted);
    if (sha === null)
      return {
        ok: false,
        errors: [`${JSON.stringify(wanted)} names no commit in ${this.ports.source.location}`],
      };
    if (claim) this.startingSha = sha;
    const keep = [this.active?.sha, this.startingSha].filter(
      (k): k is string => k !== undefined && k !== null,
    );
    const opened = this.ports.source.open(sha, keep);
    if (!opened.ok)
      return {
        ok: false,
        errors: [`cannot read the tree at ${sha.slice(0, 12)}: ${opened.reason}`],
      };
    const { entries, error } = this.ledger.load();
    if (error !== null) return { ok: false, errors: [error] };
    return { ok: true, settings: s.settings, cut: cut.cut, sha, tree: opened.tree, entries };
  }

  private async plan(
    ref: string | undefined,
    delta = false,
    claim = false,
    rawPath?: string | null,
    routed?: ScanRouted,
  ): Promise<{ ok: true; planned: Planned } | Refusal> {
    const pre = this.prerequisites(ref, claim);
    if (!pre.ok) return pre;
    const { sha, tree, entries, settings } = pre;
    const model = plannedModel(routed);
    const scoped = scopeOf(rawPath, tree, sha);
    if (!scoped.ok) return scoped;
    const path = scoped.path;
    const cfg = settings.scan;
    const depth = cfg.depth;
    // Stage 1's ledger lens: a `[scan] kinds`-filtered reading is its own
    // coverage, price and delta basis (scan.ts `stage1LensKey`).
    const s1 = stage1LensKey(cfg.kinds);
    // A delta compares against the last scan: each file's newest content the
    // ledger read, and the tree that scan read (listed, not materialised).
    let basis: { since: string; read: Map<string, string>; baseline: Map<string, string> } | null =
      null;
    if (delta) {
      const last = lastScanned(entries, s1);
      if (last === null)
        return {
          ok: false,
          errors: ["no stage-1 scan to re-scan against — preview and run a full scan first"],
        };
      const listed = this.ports.source.list(last.sha);
      if (listed === null) {
        return {
          ok: false,
          errors: [
            `cannot list the tree the last scan read (${last.sha.slice(0, 12)}) — a delta cannot tell which files are new`,
          ],
        };
      }
      basis = {
        since: last.sha,
        read: newestRead(entries, s1),
        baseline: new Map(listed.map((f) => [f.path, f.blob])),
      };
    }
    const plan = planStage1({
      cut: pre.cut,
      files: tree.files,
      linesOf: (p) => tree.lines(p),
      whyUnreadable: (p) => tree.whyUnreadable?.(p) ?? null,
      // Coverage at the run's depth: a deep run reads again what only a
      // standard reading covers.
      covered: coveredBy(entries, s1, depth),
      partial: partialRanges(entries, s1, depth),
      // Coverage first: never-read and cut-short files run before changed
      // ones, so the hard stop never starves the same tail run after run.
      history: new Map(
        [...readings(entries, s1, depth)].map(([path, r]) => [
          path,
          { blob: r.blob, complete: r.complete, at: r.newest.at },
        ]),
      ),
      textOf: (p) => tree.read(p),
      exclude: cfg.exclude,
      budget: { maxFiles: cfg.case_max_files, maxLines: cfg.case_max_lines },
      ...(basis ? { delta: basis } : {}),
      path,
    });
    const key: RateKey = {
      lens: s1,
      tier: cfg.tier,
      effort: cfg.effort,
      validator: cfg.validator,
    };
    // Priced at the run's depth; from readings at the other depth only when
    // none at this one is priced yet (and the preview says so).
    // From this scan's model's rows only: another model's rate would size an
    // estimate and a hard cap for a model that never ran.
    const priced = pricedUnder(entries, model.spec);
    const own = measuredRate(priced, { ...key, depth });
    const measuredAt = own ?? measuredRate(priced, key);
    const rate = measuredAt !== null && this.handsOut ? perCase(measuredAt) : measuredAt;
    const casePrice = handedPrice(this.hadSpent(model, cfg.validator, depth));
    const tally = casesFor(priced, key);
    const measured = rate?.cases ?? 0;
    // A scan whose host named a route and found none shows its plan and
    // starts nothing.
    const blockers: string[] = model.blocker !== null ? [model.blocker] : [];
    // Calibrated once `calibration_units` priced cases stand behind the rate —
    // or every case there is, on a repo smaller than that.
    const calibrated =
      rate !== null && measured >= Math.min(cfg.calibration_units, measured + plan.cases.length);
    let mode: ScanMode;
    let cases: Array<ScanCasePlan & { estimate_usd: number | null }>;
    let cap: number | null;
    let estimate: number | null;
    // Each case at the measured rate, and their sum: nothing where nothing is
    // measured yet.
    const atRate = (): typeof cases =>
      plan.cases.map((c) => ({
        ...c,
        estimate_usd:
          rate === null
            ? null
            : casePrice({ lines: c.lines, rate, lens: SCAN_PASS, tier: cfg.tier, files: c.files }),
      }));
    const sumOf = (cs: typeof cases): number | null =>
      rate === null ? null : cs.reduce((n, c) => n + (c.estimate_usd ?? 0), 0);
    // Where a run of them stops: at the estimate.
    const stopOf = (cs: typeof cases): number | null => {
      if (model.noLimit) return null;
      const sum = sumOf(cs) ?? 0;
      return this.handsOut
        ? handedStop(
            sum,
            cs.map((c) => c.estimate_usd ?? 0),
          )
        : sum;
    };
    if (delta) {
      // Priced like stage 1 — a delta never calibrates, and never guesses.
      mode = "delta";
      // With no dollar limit there is no stop to size, so none is missing.
      if (rate === null && !model.noLimit) {
        blockers.push(
          "no measured price for stage 1 at these settings — run the calibration (an ordinary preview) before a delta re-scan",
        );
      }
      cases = atRate();
      estimate = sumOf(cases);
      cap = stopOf(cases);
    } else if (calibrated || model.noLimit) {
      // A calibration run measures the price a stop is set from. With no stop
      // to set, the whole plan is read at once; its cost prices the next scan.
      mode = "stage1";
      cases = atRate();
      estimate = sumOf(cases);
      cap = stopOf(cases);
    } else {
      mode = "calibration";
      if (tally.cases > 0 && tally.priced === 0) {
        blockers.push(
          `${tally.cases} stage-1 case(s) finished at these settings but the case runner priced none of them — ` +
            `a scan cannot be estimated, so none is started (check that ${routed?.engine !== undefined ? `${routed.engine.name} says what a case costs, or scan without a dollar limit: --spend-limit none` : "the companion's pi reports usage cost"})`,
        );
      }
      cases = calibrationCases(plan.cases, Math.max(1, cfg.calibration_units - measured)).map(
        (c) => ({ ...c, estimate_usd: null }),
      );
      estimate = null;
      cap = cfg.calibration_max_usd;
    }
    // Nothing to read, but the findings still owe a reconcile — a reported
    // file deleted since, or a run that ended before its own reconcile: the
    // run reads nothing and only settles them, so emptiness is no blocker.
    const reconcileOnly = cases.length === 0 ? this.reconcileOwed(tree, path) : null;
    if (cases.length === 0 && reconcileOnly === null) {
      blockers.push(
        delta
          ? `nothing changed to read${inPath(path)} at ${sha.slice(0, 12)} since the last scan (${basis!.since.slice(0, 12)}), and the ledger covers every other file at its content`
          : plan.covered > 0
            ? `nothing left to read${inPath(path)} at ${sha.slice(0, 12)}: the ledger already covers every stage-1 file at this content`
            : `nothing to read${inPath(path)}: no unit of the saved cut owns a readable, non-excluded file`,
      );
    }
    // A deep delta owes an unchanged file a standard reading already covers
    // only because no deep one does: counted apart, so the preview says so.
    const owedShallow = (b: NonNullable<typeof basis>): { owed_shallow?: number } => {
      if (depth !== "deep") return {};
      const standard = coveredBy(entries, s1, "standard");
      const seen = new Set<string>();
      for (const c of plan.cases)
        for (const f of c.files)
          if (!changedSince(f, b) && standard.has(coverKey(f.path, f.blob))) seen.add(f.path);
      return { owed_shallow: seen.size };
    };
    const runSettings: ScanRun["settings"] = {
      tier: cfg.tier,
      effort: cfg.effort,
      validator: cfg.validator,
      validate_tier: cfg.validator ? cfg.tier : null,
      ...(depth === "deep" ? { depth } : {}),
      // The scan's model: in the key through these settings, so a key shown
      // under one model never starts a scan under another.
      ...(model.spec !== null ? { model: model.spec } : {}),
    };
    const threatModel = this.threatModelFor(tree, settings);
    const modelProblem = threatModel?.source === "repo" ? null : this.repoModelProblem(tree);
    const preview: ScanPreview = {
      key: planKey({
        mode,
        sha,
        // Absent for the whole repo, so a whole-repo key is what it was.
        ...(path !== null ? { path } : {}),
        cases: cases.map((c) => [
          c.id,
          c.files.map(
            (f) => `${f.path}@${f.blob}${f.range ? `:${f.range.start}-${f.range.end}` : ""}`,
          ),
        ]),
        settings: runSettings,
        // So does a tier the config moved to another model, or level.
        ...(model.key.tiers !== undefined ? { tiers: model.key.tiers } : {}),
        ...(model.key.when_billed !== undefined ? { when_billed: model.key.when_billed } : {}),
        cap: capKey(cap),
        // Editing the threat model the cases quote re-plans.
        ...modelKey(threatModel),
        // So does changing what the reading keeps: its rows land under
        // another ledger lens.
        ...(s1 !== SCAN_PASS ? { focus: s1 } : {}),
      }),
      mode,
      sha,
      path,
      cases,
      files: cases.reduce((n, c) => n + c.files.length, 0),
      lines: cases.reduce((n, c) => n + c.lines, 0),
      estimate_usd: estimate,
      cap_usd: cap,
      rate,
      depth,
      rate_across_depth: own === null && rate !== null,
      calibration: { measured, wanted: cfg.calibration_units },
      remaining_cases: mode === "calibration" ? plan.cases.length - cases.length : 0,
      excluded: plan.excluded,
      covered: plan.covered,
      unassigned: plan.unassigned,
      unreadable: plan.unreadable,
      skipped: plan.skipped,
      settings: { ...runSettings, exclude: cfg.exclude, concurrency: cfg.concurrency },
      delta: basis ? { since: basis.since, owed: plan.owed, ...owedShallow(basis) } : null,
      ...(reconcileOnly !== null ? { reconcile_only: reconcileOnly } : {}),
      blockers,
      ...modelRef(threatModel),
      ...(modelProblem !== null ? { threat_model_problem: modelProblem } : {}),
      ...model.view,
    };
    // Stage 0 first, when it is due and this scan would read anything.
    const stage0 =
      cases.length > 0 && blockers.length === 0
        ? this.dueThreatModel(pre, threatModel, routed)
        : null;
    if (stage0 !== null) preview.threat_model_stage = stage0;
    return { ok: true, planned: { preview, tree, settings, threatModel } };
  }

  /** Stage 0's proposal when the scan at `pre` must draft its threat model
   * first, else null: `[scan] threat_model` is `off`, or a model it would
   * read is there — the repository's or the profile's (`auto`), the draft
   * (`auto`), or a draft written at this very sha (`always`). */
  private dueThreatModel(
    pre: PlanPrerequisites,
    threatModel: ThreatModel | null,
    routed?: ScanRouted,
  ): ThreatModelPreview | null {
    const mode = pre.settings.scan.threat_model;
    if (mode === "off") return null;
    if (mode === "auto" && threatModel !== null) return null;
    if (mode === "always" && this.draftedAt() === pre.sha) return null;
    const p = this.planThreatModelFrom(pre, routed);
    return p.preview.blockers.length > 0 ? null : p.preview;
  }

  /** The sha the last stored draft was written at (`THREAT_MODEL_RECORD_FILE`),
   * or null: none, or unreadable (said in the log) — then it is drafted again
   * rather than assumed current. */
  private draftedAt(): string | null {
    const text = this.draftRecordText();
    if (text === null) return null;
    try {
      const sha = (JSON.parse(text) as { sha?: unknown }).sha;
      return typeof sha === "string" ? sha : null;
    } catch (err) {
      this.ports.log?.(`setup: ${THREAT_MODEL_RECORD_FILE} cannot be read: ${clean(err)}`);
      return null;
    }
  }

  /** The stored draft's record as written (`THREAT_MODEL_RECORD_FILE`: its
   * sha, hash, run and time), or null: none, or unreadable (said in the log). */
  private draftRecordText(): string | null {
    try {
      return this.ports.state.read(THREAT_MODEL_RECORD_FILE);
    } catch (err) {
      this.ports.log?.(`setup: ${THREAT_MODEL_RECORD_FILE} cannot be read: ${clean(err)}`);
      return null;
    }
  }

  // -- the threat model --

  /** The repository's or the profile's threat model — the repository's
   * `.qcr/threat-model.md` read from the tree at the scan sha winning — or
   * null. Never the draft: that is a model no person has read. */
  /** Why the repository's model is listed in the tree but cannot be read —
   * the tree's own reason (`too-big`, `binary`), `empty`, or the read's
   * error — or null: not listed, or readable. Honest-unknown: a model that
   * is there is never reported missing. */
  private repoModelProblem(tree: ScanTree): string | null {
    if (!tree.files.some((f) => f.path === REPO_THREAT_MODEL_PATH)) return null;
    let text: string | null;
    try {
      text = tree.read(REPO_THREAT_MODEL_PATH);
    } catch (err) {
      return `unreadable: ${clean(err)}`;
    }
    if (text === null) return tree.whyUnreadable?.(REPO_THREAT_MODEL_PATH) ?? "unreadable";
    return text.trim() === "" ? "empty" : null;
  }

  private ratifiedThreatModel(tree: ScanTree, settings: ScanSettings): ThreatModel | null {
    return resolveThreatModel({
      readRepo: () => tree.read(REPO_THREAT_MODEL_PATH),
      readProfile: () => settings.profileThreatModel ?? null,
    });
  }

  /** The threat model a run's cases read: the repository's, else the
   * profile's, else — unless `[scan] threat_model = "off"` — the draft stage
   * 0 left in the state home, labelled DRAFT wherever it is quoted. A draft
   * that cannot be read is none (said in the log), never a guess. */
  private threatModelFor(tree: ScanTree, settings: ScanSettings): ThreatModel | null {
    const ratified = this.ratifiedThreatModel(tree, settings);
    if (ratified !== null || settings.scan.threat_model === "off") return ratified;
    // The repository HAS a model the tree cannot hand over: the draft never
    // stands in for the one a person wrote.
    const problem = this.repoModelProblem(tree);
    if (problem !== null) {
      this.ports.log?.(
        `setup: the repository's ${REPO_THREAT_MODEL_PATH} is present but cannot be read (${problem}) — the scan reads no threat model`,
      );
      return null;
    }
    let text: string | null;
    try {
      text = this.ports.state.read(THREAT_MODEL_DRAFT_FILE);
    } catch (err) {
      this.ports.log?.(`setup: ${THREAT_MODEL_DRAFT_FILE} cannot be read: ${clean(err)}`);
      return null;
    }
    return text === null || text.trim() === "" ? null : parseThreatModel(text, "draft");
  }

  /** Why a run that reads nothing must still run, or null: an open finding
   * on a file the tree no longer holds (outside the pending match question,
   * which waits for the companion's answer), or a last run that ended before
   * its own reconcile (interrupted, or its reconcile failed). A folder run
   * owes the gone files inside its folder only: it settles no other
   * (findings.ts reconcile `scope`). */
  private reconcileOwed(tree: ScanTree, path: string | null): string | null {
    const last = this.load().file.current;
    // A threat-model run reads no findings, so it owes no reconcile.
    if (
      last !== null &&
      last.mode !== "threat-model" &&
      last.id !== this.active?.id &&
      last.matching == null
    )
      return `the last run (${last.id}) ended before its findings were reconciled`;
    const { findings, error } = this.findings.load();
    if (error !== null) return null;
    const asked = new Set(
      (this.findings.question().question?.unreported ?? []).map((f) => f.fingerprint),
    );
    const paths = new Set(tree.files.map((f) => f.path));
    const gone = findings.filter(
      (f) =>
        !settled(f) && !asked.has(f.fingerprint) && !paths.has(f.path) && underPath(f.path, path),
    ).length;
    return gone > 0 ? `${gone} open finding(s) on file(s) no longer in the tree` : null;
  }

  // -- the four verbs --

  /** What a scan would read and cost now at `sha` (default the checkout's
   * HEAD), and the key a start must quote. */
  async preview(
    args: {
      sha?: string;
      delta?: boolean;
      path?: string | null;
      /** The scan's model, when its host resolved one. */
      model?: ScanRouted;
    } = {},
  ): Promise<{ ok: true; preview: ScanPreview } | Refusal> {
    const p = await this.plan(args.sha, args.delta === true, false, args.path, args.model);
    return p.ok ? { ok: true, preview: p.planned.preview } : p;
  }

  /** Start the previewed run in the background. Returns once it is recorded. */
  async start(args: {
    key?: unknown;
    sha?: string;
    delta?: boolean;
    path?: string | null;
    /** The scan's model, resolved again for this start: the key holds only
     * when it is the model the preview showed. */
    model?: ScanRouted;
  }): Promise<{ ok: true; run: ScanRun } | Refusal> {
    const busy = this.refuseBusy();
    if (busy !== null) return busy;
    if (typeof args.key !== "string" || args.key === "") {
      return {
        ok: false,
        errors: [
          "no preview key — preview the scan, show the operator the cost, then start with its key",
        ],
      };
    }
    const noModel = refusedModel(args.model);
    if (noModel !== null) return noModel;
    const routed = args.model;
    const key = args.key;
    // Stage 0's key starts stage 0: the key a preview's `threat_model_stage`
    // (or `proposeThreatModel`) handed out. Keys of the two plans never meet
    // (stage 0's carries its stage). Stage 0 reads the whole repository, so
    // a `path` does not scope it.
    if (this.isThreatModelKey(key, args.sha, routed))
      return this.startThreatModel({
        key,
        ...(args.sha !== undefined ? { sha: args.sha } : {}),
        ...(routed !== undefined ? { model: routed } : {}),
      });
    return this.holdingStart(() =>
      this.startPlanned(key, args.sha, args.delta === true, args.path, routed),
    );
  }

  /** Is `key` the key stage 0 plans at `ref` now? Never under
   * `[scan] threat_model = "off"`, and never on a plan that cannot be made. */
  private isThreatModelKey(
    key: string,
    ref: string | undefined,
    routed: ScanRouted | undefined,
  ): boolean {
    const s = this.ports.settings();
    if (!s.ok || s.settings.scan.threat_model === "off") return false;
    const p = this.planThreatModel(ref, false, routed);
    return p.ok && p.preview.key === key;
  }

  /** Why no start may begin now: a run is active, or another start is still
   * planning. Two starts in parallel (a model may issue tool calls
   * concurrently) must not both pass the active check while the first is
   * still planning: that would run — and pay for — the same scan twice. */
  private refuseBusy(): Refusal | null {
    if (this.active)
      return {
        ok: false,
        errors: [`scan ${this.active.id} is still running — stop it or wait for it`],
      };
    if (this.starting)
      return {
        ok: false,
        errors: ["a scan is already starting — wait for it, then check scan_status"],
      };
    return null;
  }

  /** Hold the starting slot across a start's planning and launch. */
  private async holdingStart<T extends { ok: boolean }>(
    body: () => Promise<T | Refusal>,
  ): Promise<T | Refusal> {
    // The lease is claimed before planning, so of two processes starting at
    // once only one plans and runs.
    const lease = this.ports.lease;
    if (lease && !lease.claim(null)) {
      const other = lease.other();
      return {
        ok: false,
        errors: [
          other
            ? heldElsewhere(other)
            : `the scan driver lease could not be claimed${lease.lastError ? `: ${lease.lastError}` : ""}`,
        ],
      };
    }
    this.starting = true;
    if (lease) this.renewLease(null);
    let started = false;
    try {
      const r = await body();
      started = r.ok;
      return r;
    } finally {
      this.starting = false;
      this.startingSha = null;
      if (!started && !this.active) {
        this.stopRenewing();
        lease?.release();
      }
    }
  }

  /** Still holding the lease a start claimed, right before it launches? A
   * planning that blocked past the lease's life may have lost it. */
  private leaseLost(): Refusal | null {
    const lease = this.ports.lease;
    if (!lease || lease.renew(null)) return null;
    const other = lease.other();
    return {
      ok: false,
      errors: [
        `the scan driver lease was lost while the start planned${other ? ` (${heldElsewhere(other)})` : ""} — preview again`,
      ],
    };
  }

  /** Renew the lease for `run` every LEASE_RENEW_MS until stopRenewing. */
  private renewLease(run: string | null): void {
    this.leaseRun = run;
    if (this.renewTimer) return;
    const timer = setInterval(() => this.renewTick(), LEASE_RENEW_MS);
    timer.unref?.();
    this.renewTimer = timer;
  }

  private stopRenewing(): void {
    if (this.renewTimer) clearInterval(this.renewTimer);
    this.renewTimer = null;
    this.leaseRun = null;
  }

  /** One renewal. A lease found lost (this process was suspended past its
   * life, and another took it over) stops the run it was held for: its
   * in-flight cases are aborted and it writes the run record no more. */
  private renewTick(): void {
    const lease = this.ports.lease;
    if (!lease || lease.renew(this.leaseRun)) return;
    const other = lease.other();
    const why = `the scan driver lease was lost${other ? ` — ${heldElsewhere(other)}` : ""}`;
    const active = this.active;
    this.stopRenewing();
    if (active && !this.fenced.has(active.id)) {
      this.ports.log?.(
        `setup: ${why}; stopping scan ${active.id}, which no longer owns the run record`,
      );
      this.fenced.add(active.id);
      active.abort.abort();
    } else this.ports.log?.(`setup: ${why}`);
  }

  private async startPlanned(
    key: string,
    sha: string | undefined,
    delta: boolean,
    path: string | null | undefined,
    routed: ScanRouted | undefined,
  ): Promise<{ ok: true; run: ScanRun } | Refusal> {
    const args = { key, sha };
    const p = await this.plan(args.sha, delta, true, path, routed);
    if (!p.ok) return p;
    const { preview, tree, settings, threatModel } = p.planned;
    const stage0 = preview.threat_model_stage;
    if (stage0 !== undefined) {
      return {
        ok: false,
        errors: [
          `the threat model is drafted first (stage 0 — ${stage0.why}): start it with key ${stage0.key}, ` +
            `${stage0.cap_usd === null ? `with ${NO_DOLLAR_LIMIT}` : `stopped hard at ${usd(stage0.cap_usd)}`}, then preview again; [scan] threat_model = "off" scans without one`,
        ],
      };
    }
    if (args.key !== preview.key) {
      return {
        ok: false,
        errors: [
          `the plan changed since that preview (key ${args.key}, now ${preview.key}) — preview again and show the operator the new cost`,
        ],
      };
    }
    if (preview.blockers.length > 0) return { ok: false, errors: preview.blockers };
    const { file, error } = this.load();
    if (error !== null) return { ok: false, errors: [error] };
    const built = this.ports.buildAgents(settings);
    if (!built.ok)
      return {
        ok: false,
        errors: built.errors.map((e) => `the scan agents could not be built: ${e}`),
      };

    const cfg = settings.scan;
    // Stage 1 points stage 2 only at lenses stage 2 may run here: on in the
    // profile and inside `[scan] lenses`.
    const deepLenses = stage2Lenses(settings.lenses, cfg.lenses);
    const s1 = stage1LensKey(cfg.kinds);
    const jobs: CaseJob[] = preview.cases.map((c) => ({
      plan: c,
      lens: SCAN_PASS,
      ...(s1 !== SCAN_PASS ? { ledgerLens: s1 } : {}),
      tier: cfg.tier,
      effort: cfg.effort,
      prompt: (ctx) => scanCasePrompt(c, ctx, deepLenses, threatModel),
      label: `stage 1, unit ${c.unit}`,
      unitOf: () => c.unit,
      suggestions: true,
      deepLenses,
    }));
    const lost = this.leaseLost();
    if (lost !== null) return lost;
    const run = this.launch(
      file,
      {
        mode: preview.mode,
        sha: preview.sha,
        ...(preview.path !== null ? { path: preview.path } : {}),
        plan_key: preview.key,
        cap_usd: preview.cap_usd,
        estimate_usd: preview.estimate_usd,
        settings: {
          tier: preview.settings.tier,
          effort: preview.settings.effort,
          validator: preview.settings.validator,
          validate_tier: preview.settings.validate_tier,
          ...(preview.settings.depth ? { depth: preview.settings.depth } : {}),
          ...(preview.settings.model !== undefined ? { model: preview.settings.model } : {}),
        },
        ...modelRef(threatModel),
      },
      jobs,
      tree,
      settings,
    );
    return { ok: true, run };
  }

  /** Record a new run as current and drive its cases in the background. */
  private launch(
    file: RunFile,
    head: Pick<
      ScanRun,
      | "mode"
      | "sha"
      | "path"
      | "plan_key"
      | "cap_usd"
      | "estimate_usd"
      | "settings"
      | "threat_model"
    >,
    jobs: CaseJob[],
    tree: ScanTree,
    settings: ScanSettings,
    onAccepted?: (run: ScanRun) => void,
  ): ScanRun {
    const now = this.ports.clock();
    const run: ScanRun = {
      id: `scan-${now
        .toISOString()
        .replace(/[-:]/g, "")
        .replace(/\.\d+Z$/, "Z")}`,
      ...head,
      started_at: now.toISOString(),
      finished_at: null,
      state: "running",
      spent_usd: 0,
      unpriced_cases: 0,
      cases: jobs.map(({ plan: c, ...job }) => ({
        id: c.id,
        unit: c.unit,
        part: c.part,
        parts: c.parts,
        files: c.files.map((f) => f.path),
        ...(c.files.some((f) => f.range)
          ? { ranges: c.files.filter((f) => f.range).map((f) => ({ path: f.path, ...f.range! })) }
          : {}),
        lines: c.lines,
        estimate_usd: c.estimate_usd,
        status: "pending" as const,
        cost_usd: null,
        findings: 0,
        doubted: 0,
        dropped: 0,
        suggestions: [],
        error: null,
        started_at: null,
        finished_at: null,
        ...(head.mode === "stage2"
          ? {
              lens: job.ledgerLens ?? job.lens,
              tier: job.tier,
              reason: job.reason,
              units: job.units,
            }
          : head.mode === "threat-model"
            ? { lens: job.lens, tier: job.tier }
            : {}),
      })),
      problems: [],
      matching: null,
    };
    const cut = cutOffFiles(file.current);
    if (cut.length > 0) run.cut_off_before = cut;
    // A run left `running` by a companion that is gone was interrupted.
    if (file.current !== null) {
      const prev = file.current;
      file.history = [
        this.summary(prev, prev.state === "running" ? "interrupted" : prev.state),
        ...file.history,
      ].slice(0, RUN_HISTORY);
    }
    file.current = run;
    this.store(file);
    try {
      onAccepted?.(run);
    } catch (err) {
      const reason = `the scan was not launched: its acceptance checkpoint failed (${clean(err)})`;
      run.problems.push(reason);
      const at = this.ports.clock().toISOString();
      for (const c of run.cases) {
        c.status = "stopped";
        c.error = reason;
        c.finished_at = at;
      }
      this.settle(file, run, "partial");
      throw err;
    }

    const abort = new AbortController();
    // Publish the handle before a case can synchronously request stop().
    const done = Promise.resolve()
      .then(() => this.drive(file, run, jobs, tree, settings, abort))
      .catch((err: unknown) => {
        // Belt: drive() records its own failures; this catches a bug in it.
        run.problems.push(`the scan stopped on an internal error: ${clean(err)}`);
        // Cases the failed drive never reached are over with the run.
        const at = this.ports.clock().toISOString();
        for (const c of run.cases) {
          if (c.status !== "pending" && c.status !== "running") continue;
          c.status = "stopped";
          c.finished_at = at;
        }
        this.settle(file, run, "partial");
        this.ports.log?.(`setup: scan ${run.id} failed: ${clean(err)}`);
      })
      .finally(() => {
        if (this.active?.id === run.id) this.active = null;
      });
    const note = (reason: string): void => {
      if (run.problems.includes(reason)) return;
      run.problems.push(reason);
      this.store(file);
    };
    this.active = { id: run.id, sha: run.sha, abort, done, note };
    this.holdLease(run.id);
    return run;
  }

  /** Hold the driver lease for `run` while it is driven: renewed on the
   * start's timer, given up when it ends. */
  private holdLease(run: string): void {
    const lease = this.ports.lease;
    if (!lease) return;
    lease.renew(run);
    this.renewLease(run);
    void this.active?.done.finally(() => {
      if (this.active || this.starting) return;
      this.stopRenewing();
      if (!this.fenced.has(run)) lease.release();
    });
  }

  /** The latest run, the history and the ledger's totals. */
  status(): ScanStatus {
    const { file, error } = this.load();
    const problems = error === null ? [] : [error];
    const ledger = this.ledger.load();
    if (ledger.error !== null) problems.push(ledger.error);
    const run = file.current;
    const untold = untoldInLedger(ledger.entries);
    return {
      ok: problems.length === 0,
      problems,
      run:
        run === null
          ? null
          : {
              ...run,
              display:
                run.state === "running" &&
                this.active?.id !== run.id &&
                this.ports.lease?.other()?.run !== run.id
                  ? "interrupted"
                  : run.state,
            },
      active: this.active !== null,
      history: file.history,
      ledger:
        ledger.error !== null
          ? null
          : {
              // Distinct files (and file × lens pairs): a file read at two
              // contents, two depths or in ranges is still one file.
              files: new Set(ledger.entries.filter((e) => isStage1Lens(e.lens)).map((e) => e.path))
                .size,
              deep_files: new Set(
                ledger.entries
                  .filter((e) => !isStage1Lens(e.lens))
                  .map((e) => `${e.lens}\0${e.path}`),
              ).size,
              cost_usd: ledger.entries.reduce((n, e) => n + (e.cost_usd ?? 0), 0),
              ...(untold > 0 ? { unpriced_cases: untold } : {}),
            },
    };
  }

  /** Stop the running scan: in-flight cases are aborted, pending ones never
   * start; what finished stays in the ledger, so a later start resumes.
   * `reason`, when nobody asked for the stop: it joins the run's problems, so
   * whoever reads the run finds why it ended. */
  stop(reason?: string): { ok: true; id: string } | Refusal {
    const active = this.active;
    if (!active) return { ok: false, errors: ["no scan is running in this companion"] };
    // A record that cannot be written now is no reason to run on.
    if (reason !== undefined) this.note(reason);
    active.abort.abort();
    return { ok: true, id: active.id };
  }

  /** Put a line on the running scan's record, once, where whoever reads the run
   * finds it. Nothing when none runs. */
  note(line: string): void {
    try {
      this.active?.note(line);
    } catch (err) {
      this.ports.log?.(`setup: this could not be recorded (${clean(err)}): ${line}`);
    }
  }

  /** Resolves when no scan is running (tests; a clean shutdown). */
  async idle(): Promise<void> {
    await this.active?.done;
  }

  /** Stage 1's stored deep-lens suggestions (stage 2's input). */
  suggestions(): { suggestions: StoredSuggestion[]; error: string | null } {
    try {
      const text = this.ports.state.read(SUGGESTIONS_FILE);
      if (text === null) return { suggestions: [], error: null };
      const raw = JSON.parse(text) as { version?: unknown; suggestions?: unknown };
      if (raw.version !== RUN_VERSION || !Array.isArray(raw.suggestions))
        throw new Error("not a version-1 suggestions file");
      const bad = raw.suggestions.findIndex(
        (x) =>
          typeof x !== "object" ||
          x === null ||
          typeof (x as StoredSuggestion).unit !== "string" ||
          typeof (x as StoredSuggestion).sha !== "string" ||
          typeof (x as StoredSuggestion).run !== "string" ||
          typeof (x as StoredSuggestion).at !== "string",
      );
      if (bad !== -1) throw new Error(`suggestion ${bad} is not a stored suggestion`);
      return { suggestions: raw.suggestions as StoredSuggestion[], error: null };
    } catch (err) {
      return { suggestions: [], error: `${SUGGESTIONS_FILE} cannot be read: ${clean(err)}` };
    }
  }

  // -- stage 2 --

  /** The latest stored stage-2 proposal, none, or why it cannot be read. */
  stage2Proposal(): { proposal: StoredStage2Proposal | null; error: string | null } {
    try {
      const text = this.ports.state.read(STAGE2_FILE);
      return { proposal: text === null ? null : parseStage2File(text).proposal, error: null };
    } catch (err) {
      return { proposal: null, error: `${STAGE2_FILE} cannot be read: ${clean(err)}` };
    }
  }

  /** Plan the companion's rows at `deep` (true / false), or at `[scan] depth`
   * when it is undefined; the settings returned carry that depth, so the
   * build and the run are at it too. */
  private async planStage2(
    request: Stage2RowRequest[],
    budgetUsd: number | null,
    ref: string | undefined,
    deep: boolean | undefined,
    claim = false,
    rawPath?: string | null,
    routed?: ScanRouted,
  ): Promise<Stage2Planned> {
    const pre = this.prerequisites(ref, claim);
    if (!pre.ok) return pre;
    const { sha, tree, entries } = pre;
    const model = plannedModel(routed);
    const scoped = scopeOf(rawPath, tree, sha);
    if (!scoped.ok) return scoped;
    const path = scoped.path;
    const depth: ScanDepth =
      deep === undefined ? pre.settings.scan.depth : deep ? "deep" : "standard";
    const settings: ScanSettings = { ...pre.settings, scan: { ...pre.settings.scan, depth } };
    const cfg = settings.scan;
    const threatModel = this.threatModelFor(tree, settings);
    // A security floor reads the tree for network and IAM resources (and the
    // threat model's network controls) before infra and the chain join it.
    const securityFloor =
      depth === "deep" && cfg.deep_lenses.some((l) => SECURITY_FAMILY.includes(l));
    const networkIam = securityFloor
      ? [
          ...networkIamInventory(
            tree.files.map((f) => f.path),
            (q) => tree.read(q),
          ).found,
          ...(threatModel !== null && threatModel.network.length > 0
            ? [`the threat model's network controls (${threatModel.network.length})`]
            : []),
        ]
      : [];
    const entryGlobs =
      threatModel === null
        ? []
        : threatModel.entryPoints.map(threatModelEntryGlob).filter((g): g is string => g !== null);
    const had = this.hadSpent(model, cfg.validator, depth);
    const casePrice = handedPrice(had);
    const plan = planStage2({
      rows: request,
      cut: pre.cut,
      files: tree.files,
      linesOf: (p) => tree.lines(p),
      whyUnreadable: (p) => tree.whyUnreadable?.(p) ?? null,
      textOf: (p) => tree.read(p),
      exclude: cfg.exclude,
      budget: { maxFiles: cfg.case_max_files, maxLines: cfg.case_max_lines },
      lenses: settings.lenses,
      riskPasses: settings.riskPasses ?? [],
      defaultTier: cfg.tier,
      covered: (lens) => coveredBy(entries, lens, depth),
      partial: (lens) => partialRanges(entries, lens, depth),
      kinds: cfg.kinds,
      price: (lens, tier, effort) => {
        const p = priceStage2Row(pricedUnder(entries, model.spec), cfg, lens, tier, effort, depth);
        return p !== null && this.handsOut ? { ...p, rate: perCase(p.rate) } : p;
      },
      casePrice,
      hadSpent: had,
      budgetUsd,
      ...(depth === "deep" ? { floor: cfg.deep_lenses } : {}),
      path,
      allow: cfg.lenses,
      networkIam,
      ...(entryGlobs.length > 0 ? { entryPoint: globMatcherOrNothing(entryGlobs) } : {}),
    });
    if (!plan.ok) return { ok: false, errors: plan.errors };
    const runnable = plan.rows.filter((r) => r.status === "run");
    const prices = (rows: readonly Stage2Row[]): Map<string, number> =>
      new Map(
        rows.flatMap((row) =>
          stage2Cases(row).map((c) => [
            c.id,
            casePrice({
              lines: c.lines,
              rate: row.price.rate,
              lens: readingKey(row.lens, cfg.kinds, row.strategy),
              tier: row.tier,
              files: c.files,
            }),
          ]),
        ),
      );
    // The rows' total is the stop; with no dollar limit it is an estimate only.
    const cap = model.noLimit
      ? null
      : this.handsOut
        ? handedStop(plan.total_usd, [...prices(runnable).values()], budgetUsd ?? undefined)
        : plan.total_usd;
    const key = stage2Key({
      sha,
      // Absent for the whole repo, so a whole-repo key is what it was.
      ...(path !== null ? { path } : {}),
      rows: runnable.map((r) => [
        r.id,
        // The ledger key, `[scan] kinds` scope and all: changing the kinds
        // re-plans, so a start never records under a scope it was not
        // planned (and covered) at.
        readingKey(r.lens, cfg.kinds, r.strategy),
        r.tier,
        r.effort,
        [...r.files, ...r.tests].map((f) => `${f.path}@${f.blob}`),
        ...(r.ranges ? [r.ranges.map((x) => `${x.start}-${x.end}`)] : []),
      ]),
      validator: cfg.validator,
      cap: capKey(cap),
      ...(depth === "deep" ? { depth } : {}),
      // Editing the threat model the security rows quote re-plans.
      ...modelKey(threatModel),
      // The scan's model, and each tier's spec on it: a proposal shown under
      // one model never starts under another. Absent when the host named no
      // model, so such a proposal keys as before.
      ...model.key,
    });
    const proposal: StoredStage2Proposal = {
      key,
      sha,
      at: this.ports.clock().toISOString(),
      request,
      budget_usd: budgetUsd,
      rows: plan.rows,
      cap_usd: cap,
      runnable: plan.runnable,
      over_budget_usd: plan.over_budget_usd,
      validator: cfg.validator,
      depth,
      floor: plan.floor,
      ...(path !== null ? { path } : {}),
      ...(model.key.model !== undefined ? { model: model.key.model } : {}),
    };
    return { ok: true, proposal, tree, settings, cut: pre.cut, threatModel, model, prices };
  }

  /**
   * Plan and STORE a stage-2 proposal from the companion's rows: checked,
   * tests paired, priced from the ledger, fitted to `budget_usd` when given.
   * `deep` (true / false) sets its depth, else `[scan] depth`; a deep one adds
   * the floor after the companion's rows, which may then be none.
   * Runs nothing. The stored proposal replaces the previous one — it is what
   * the TUI shows and what a start's key must name.
   */
  async proposeStage2(args: {
    rows?: unknown;
    budget_usd?: unknown;
    sha?: string;
    deep?: unknown;
    /** A folder proposal: rows and floor only under it. */
    path?: string | null;
    /** The scan's model, when its host resolved one. It is part of the key,
     * never of the stored proposal: a start resolves it again. */
    model?: ScanRouted;
    /** What a start has to repeat (`StoredStage2Proposal.start_flags`). */
    startFlags?: string;
  }): Promise<({ ok: true; proposal: Stage2Proposal } & ScanModelView) | Refusal> {
    const rows = args.rows ?? [];
    if (!Array.isArray(rows))
      return { ok: false, errors: ["`rows` must be a list of { lens, files, tier?, reason }"] };
    if (args.deep !== undefined && args.deep !== null && typeof args.deep !== "boolean")
      return { ok: false, errors: ["`deep` must be true or false (or left out)"] };
    const deep = typeof args.deep === "boolean" ? args.deep : undefined;
    const request: Stage2RowRequest[] = [];
    for (const [i, r] of rows.entries()) {
      if (typeof r !== "object" || r === null || Array.isArray(r))
        return { ok: false, errors: [`row-${i + 1}: not a { lens, files, tier?, reason } object`] };
      const o = r as Record<string, unknown>;
      request.push({
        lens: typeof o.lens === "string" ? o.lens : "",
        files: Array.isArray(o.files)
          ? o.files.filter((f): f is string => typeof f === "string")
          : typeof o.files === "string"
            ? o.files.split(",")
            : [],
        ...(typeof o.tier === "string" && o.tier.trim() !== "" ? { tier: o.tier.trim() } : {}),
        reason: typeof o.reason === "string" ? o.reason : "",
        ...(typeof o.strategy === "string" && o.strategy.trim() !== ""
          ? { strategy: o.strategy.trim() }
          : {}),
      });
    }
    let budget: number | null = null;
    if (args.budget_usd !== undefined && args.budget_usd !== null) {
      if (
        typeof args.budget_usd !== "number" ||
        !Number.isFinite(args.budget_usd) ||
        args.budget_usd <= 0
      ) {
        return {
          ok: false,
          errors: ["`budget_usd` must be a positive number of dollars (or left out)"],
        };
      }
      budget = args.budget_usd;
    }
    const p = await this.planStage2(request, budget, args.sha, deep, false, args.path, args.model);
    if (!p.ok) return p;
    if (args.startFlags !== undefined) p.proposal.start_flags = args.startFlags;
    try {
      this.ports.state.write(
        STAGE2_FILE,
        `${JSON.stringify({ version: STAGE2_VERSION, proposal: p.proposal }, null, 1)}\n`,
      );
    } catch (err) {
      return { ok: false, errors: [`the proposal could not be stored: ${clean(err)}`] };
    }
    return { ok: true, proposal: p.proposal, ...p.model.view };
  }

  /**
   * Start the stored stage-2 proposal whose key is quoted — on the
   * operator's word (the companion) or their click (the TUI, through
   * `consumeStage2Request`). Re-planned first: a proposal that moved since it
   * was shown is refused. Hard stop at its estimate — or, when `rows` keeps
   * only some of its runnable rows (the TUI's plan pane), exactly
   * those rows, stopped hard at their total. A limit that is handed out can stop
   * above that total, never above the proposal's own stop (handout.ts).
   */
  async startStage2(
    args: {
      key?: unknown;
      rows?: unknown;
      /** The scan's model, resolved for this start: the key holds only when
       * it is the model the proposal was made under. */
      model?: ScanRouted;
    },
    onAccepted?: (run: ScanRun) => void,
  ): Promise<{ ok: true; run: ScanRun } | Refusal> {
    const busy = this.refuseBusy();
    if (busy !== null) return busy;
    const noModel = refusedModel(args.model);
    if (noModel !== null) return noModel;
    const routed = args.model;
    if (typeof args.key !== "string" || args.key === "") {
      return {
        ok: false,
        errors: [
          "no proposal key — propose stage 2, show the operator the rows and the cost, then start with its key",
        ],
      };
    }
    let keep: string[] | undefined;
    if (args.rows !== undefined && args.rows !== null) {
      if (
        !Array.isArray(args.rows) ||
        !args.rows.every((r): r is string => typeof r === "string")
      ) {
        return {
          ok: false,
          errors: ["`rows` must be a list of row ids from the proposal (`row-<n>` / `floor-<n>`)"],
        };
      }
      keep = args.rows;
    }
    const key = args.key;
    return this.holdingStart(() => this.startStage2Planned(key, keep, onAccepted, routed));
  }

  private async startStage2Planned(
    key: string,
    keep: readonly string[] | undefined,
    onAccepted?: (run: ScanRun) => void,
    routed?: ScanRouted,
  ): Promise<{ ok: true; run: ScanRun } | Refusal> {
    const stored = this.stage2Proposal();
    if (stored.error !== null) return { ok: false, errors: [stored.error] };
    if (stored.proposal === null)
      return { ok: false, errors: ["no stage 2 proposal — propose one first"] };
    if (stored.proposal.key !== key) {
      return {
        ok: false,
        errors: [
          `${key} is not the latest stage 2 proposal (that is ${stored.proposal.key}) — show the operator the latest one`,
        ],
      };
    }
    // Its key covers a model: a start that names none cannot hold it.
    if (routed === undefined && stored.proposal.model !== undefined) {
      // The app's flags are not there in pi, so only `qcr` can repeat them.
      const flags =
        stored.proposal.start_flags ?? ` (or /qcr-scan stage2 start --key ${key} in pi)`;
      return {
        ok: false,
        errors: [
          `${key} was proposed under ${stored.proposal.model}, and this start names no model — start it where it was proposed, ` +
            `under the same model: qcr scan stage2 start --key ${key}${flags}`,
        ],
      };
    }
    // At the depth it was made at, whatever `[scan] depth` says now.
    const p = await this.planStage2(
      stored.proposal.request,
      stored.proposal.budget_usd,
      stored.proposal.sha,
      proposalDepth(stored.proposal) === "deep",
      true,
      stored.proposal.path ?? null,
      routed,
    );
    if (!p.ok) return p;
    if (p.proposal.key !== key) {
      return {
        ok: false,
        errors: [
          `the plan changed since the proposal (key ${key}, now ${p.proposal.key}: a file, a price or the settings moved) — propose again and show the operator the new cost`,
        ],
      };
    }
    if (!p.proposal.rows.some((r) => r.status === "run")) {
      return {
        ok: false,
        errors: ["nothing to run: every row is covered by the ledger or over the budget"],
      };
    }
    const kept = keptRows(p.proposal.rows, keep);
    if (!kept.ok) return kept;
    const rows = kept.rows;
    const total = rows.reduce((n, r) => n + r.estimate_usd, 0);
    const handed = this.handsOut ? p.prices(rows) : null;
    const cap =
      p.proposal.cap_usd === null || kept.cap_usd === null
        ? p.proposal.cap_usd
        : handed !== null
          ? handedStop(total, [...handed.values()], p.proposal.budget_usd ?? undefined)
          : kept.cap_usd;
    const { file, error } = this.load();
    if (error !== null) return { ok: false, errors: [error] };
    const built = this.ports.buildAgents(p.settings);
    if (!built.ok)
      return {
        ok: false,
        errors: built.errors.map((e) => `the scan agents could not be built: ${e}`),
      };
    const unitOf = unitOwner(
      p.cut,
      p.tree.files.map((f) => f.path),
    );
    // What stage 1 pointed each row's lens at in its files rides the case's
    // prompt. An unreadable suggestions file is a problem on the run, never a
    // refused start: the leads are help, not the plan.
    const leadSource = this.suggestions();
    const leadsOf = (row: Stage2Row) => stage2Leads(row, leadSource.suggestions);
    const ledgerKey = (row: Stage2Row): string =>
      readingKey(row.lens, p.settings.scan.kinds, row.strategy);
    // One case per row — or, for a row over a file too big for one case, one
    // per line range (`<row>#<i>`), its estimate the range's share.
    const jobs: CaseJob[] = rows.flatMap((row: Stage2Row) =>
      stage2Cases(row).map((c) => ({
        plan: {
          unit: row.units.join("+"),
          id: c.id,
          part: c.part,
          parts: c.parts,
          files: c.files,
          lines: c.lines,
          estimate_usd:
            handed?.get(c.id) ??
            (row.lines > 0 ? (row.estimate_usd * c.lines) / row.lines : row.estimate_usd),
        },
        lens: row.lens,
        tier: row.tier,
        effort: row.effort,
        prompt: (ctx: PromptContext) =>
          stage2CasePrompt(row, ctx, c.files, leadsOf(row), p.threatModel),
        label: `stage 2, ${c.id} (${rowLensKey(row.lens, row.strategy)})`,
        unitOf,
        suggestions: false,
        reason: row.reason,
        units: row.units,
        ...(p.proposal.budget_usd !== null ? { budgetUsd: p.proposal.budget_usd } : {}),
        // The plan's own coverage key (stage2.ts planStage2): the chain
        // strategy's, and the `[scan] kinds` scope's when it dropped
        // anything the lens could report — so a filtered reading's silence
        // is never coverage for (nor a settlement by) an unfiltered one.
        ...(ledgerKey(row) !== row.lens ? { ledgerLens: ledgerKey(row) } : {}),
      })),
    );
    const cfg = p.settings.scan;
    const top = rows.reduce<PassTier>((t, r) => higherTier(t, r.tier), rows[0]!.tier);
    const lost = this.leaseLost();
    if (lost !== null) return lost;
    const run = this.launch(
      file,
      {
        mode: "stage2",
        sha: p.proposal.sha,
        plan_key: key,
        cap_usd: cap,
        // The stop is the rows' total, and the total is there without a stop.
        estimate_usd: handed !== null || cap === null ? total : cap,
        settings: {
          tier: top,
          effort: "per row",
          validator: cfg.validator,
          validate_tier: cfg.validator ? top : null,
          ...(cfg.depth === "deep" ? { depth: cfg.depth } : {}),
          ...(p.model.spec !== null ? { model: p.model.spec } : {}),
        },
        ...modelRef(p.threatModel),
        // The approved proposal's folder, as stage 1 records its preview's.
        ...(p.proposal.path !== undefined ? { path: p.proposal.path } : {}),
      },
      jobs,
      p.tree,
      p.settings,
      onAccepted,
    );
    if (leadSource.error !== null) {
      run.problems.push(`stage-1 leads not carried into the cases: ${leadSource.error}`);
      this.store(file);
    }
    return { ok: true, run };
  }

  /**
   * Answer the TUI's start request, if there is one not yet answered: start
   * the proposal it names and write the outcome to `STAGE2_RESULT_FILE`.
   * Resolves null when there is nothing to answer. The companion's scan belt
   * polls this; one request is answered once.
   */
  async consumeStage2Request(): Promise<Stage2StartResult | null> {
    if (this.consuming) return null;
    this.consuming = true;
    try {
      let text: string | null;
      try {
        text = this.ports.state.read(STAGE2_START_FILE);
      } catch (err) {
        this.ports.log?.(`setup: ${STAGE2_START_FILE} cannot be read: ${clean(err)}`);
        return null;
      }
      const req = text === null ? null : parseStartRequest(text);
      if (req === null) return null;
      let prev: string | null = null;
      try {
        prev = this.ports.state.read(STAGE2_RESULT_FILE);
      } catch {
        // Unreadable: answer again rather than never.
      }
      if (prev !== null && parseStartResult(prev)?.request === req.id) return null;
      const acceptedFile = `scan/stage2-starts/${encodeURIComponent(req.id)}.json`;
      let accepted: Stage2StartResult | null = null;
      try {
        const saved = this.ports.state.read(acceptedFile);
        if (saved !== null) {
          accepted = parseStartResult(saved);
          if (
            accepted === null ||
            accepted.request !== req.id ||
            accepted.key !== req.key ||
            !accepted.ok
          )
            throw new Error("the accepted start record does not match this request");
        }
      } catch (err) {
        this.ports.log?.(`setup: accepted stage 2 start cannot be read: ${clean(err)}`);
        return null;
      }
      let result: Stage2StartResult;
      if (accepted !== null) result = accepted;
      else {
        try {
          const r = await this.startStage2(
            {
              key: req.key,
              ...(req.rows !== undefined ? { rows: req.rows } : {}),
            },
            (run) => {
              accepted = {
                request: req.id,
                key: req.key,
                at: this.ports.clock().toISOString(),
                ok: true,
                run: run.id,
                errors: [],
              };
              // A successful start is recoverable before the first paid case.
              this.ports.state.write(acceptedFile, `${JSON.stringify(accepted)}\n`);
            },
          );
          result = accepted ?? {
            request: req.id,
            key: req.key,
            at: this.ports.clock().toISOString(),
            ok: r.ok,
            run: r.ok ? r.run.id : null,
            errors: r.ok ? [] : r.errors,
          };
        } catch (err) {
          result = {
            request: req.id,
            key: req.key,
            at: this.ports.clock().toISOString(),
            ok: false,
            run: null,
            errors: [`the start was not launched: ${clean(err)}`],
          };
        }
      }
      try {
        this.ports.state.write(STAGE2_RESULT_FILE, `${JSON.stringify(result)}\n`);
      } catch (err) {
        this.ports.log?.(`setup: the stage 2 start result could not be written: ${clean(err)}`);
      }
      this.ports.log?.(
        `setup: the TUI asked to start stage 2 (${req.key}): ${result.ok ? `started ${result.run}` : result.errors.join("; ")}`,
      );
      return result;
    } finally {
      this.consuming = false;
    }
  }

  // -- stage 0: the threat model --

  /** Plan stage 0 at `ref`: whether it runs and why, what it reads, its
   * price and the key a start must quote. */
  private planThreatModel(
    ref: string | undefined,
    claim = false,
    routed?: ScanRouted,
  ):
    | {
        ok: true;
        preview: ThreatModelPreview;
        tree: ScanTree;
        settings: ScanSettings;
        existing: ThreatModel | null;
        model: PlannedModel;
      }
    | Refusal {
    const pre = this.prerequisites(ref, claim);
    return pre.ok ? this.planThreatModelFrom(pre, routed) : pre;
  }

  /** `planThreatModel` over prerequisites already read. */
  private planThreatModelFrom(
    pre: PlanPrerequisites,
    routed?: ScanRouted,
  ): {
    ok: true;
    preview: ThreatModelPreview;
    tree: ScanTree;
    settings: ScanSettings;
    existing: ThreatModel | null;
    model: PlannedModel;
  } {
    const { sha, tree, settings } = pre;
    const cfg = settings.scan;
    const model = plannedModel(routed);
    const existing = this.ratifiedThreatModel(tree, settings);
    const problem = existing?.source === "repo" ? null : this.repoModelProblem(tree);
    const blockers: string[] = [];
    let why: string;
    if (cfg.threat_model === "off") {
      why = "[scan] threat_model is off: the scan never drafts a threat model";
      blockers.push(why);
    } else if (cfg.threat_model === "auto" && existing !== null) {
      why = `[scan] threat_model is auto and ${existing.source === "repo" ? `the repository's ${REPO_THREAT_MODEL_PATH}` : "the install profile's threat-model.md"} exists — the scan reads it; set threat_model = "always" to draft a revision`;
      blockers.push(why);
    } else if (cfg.threat_model === "auto" && problem !== null) {
      // Present but unreadable is not absent: never drafted over silently.
      why = `the repository's ${REPO_THREAT_MODEL_PATH} is present but cannot be read (${problem}) — fix it, or set threat_model = "always" to draft one anyway`;
      blockers.push(why);
    } else {
      why =
        cfg.threat_model === "always"
          ? `[scan] threat_model is always: a draft is written every time it is asked for${existing !== null ? ", revising the existing model" : ""}${problem !== null ? ` (the repository's ${REPO_THREAT_MODEL_PATH} is present but cannot be read: ${problem})` : ""}`
          : `[scan] threat_model is auto and neither the repository's ${REPO_THREAT_MODEL_PATH} nor the install profile's threat-model.md exists`;
    }
    // The routes a person would start a threat model from: read from the
    // tree by line parsers (secfacts.ts), never by a model.
    const io = {
      readHead: (q: string) => tree.read(q),
      readBase: () => null,
      listHead: () => tree.files.map((f) => f.path),
    };
    const inventory = renderSecurityFacts(treeRouteInventory(io));
    // Priced from the last threat-model run that finished here; none means
    // no estimate, and the cap holds it as it holds a calibration run.
    const { file } = this.load();
    const runs = [
      ...(file.current ? [this.summary(file.current, file.current.state)] : []),
      ...file.history,
    ];
    const last = runs.find((r) => r.mode === "threat-model" && r.state === "complete");
    // One whose cost nobody told is no price: a zero, which every surface says
    // is not known.
    const estimate = last === undefined ? null : last.cost_unknown ? 0 : last.spent_usd;
    // Never stopped below what the last one cost.
    const cap = model.noLimit ? null : Math.max(cfg.calibration_max_usd, estimate ?? 0);
    const preview: ThreatModelPreview = {
      key: planKey({
        stage: 0,
        sha,
        tier: cfg.tier,
        cap: capKey(cap),
        existing: existing?.hash ?? null,
        inventory: createHash("sha256").update(inventory).digest("hex"),
        // The draft on record: a stage 0 that ran writes a new one, so the
        // key it was started with is spent — a retried or repeated start
        // never pays for the same draft twice. A fresh proposal still keys
        // a deliberate re-draft.
        draft: draftKey(this.draftRecordText()),
        // The scan's model, as stage 1's key carries it.
        ...model.key,
      }),
      mode: "threat-model",
      sha,
      why,
      existing: existing === null ? null : { source: existing.source, hash: existing.hash },
      estimate_usd: estimate,
      cap_usd: cap,
      tier: cfg.tier,
      inventory,
      // A stage 0 its own settings rule out says only that; else a route
      // that was asked for and is not there stops it.
      blockers: blockers.length === 0 && model.blocker !== null ? [model.blocker] : blockers,
    };
    return { ok: true, preview, tree, settings, existing, model };
  }

  /**
   * What drafting a threat model (stage 0) would read and cost at `sha`, and
   * the key a start must quote — or, in `blockers`, why it would not run:
   * `[scan] threat_model = "off"`, or `auto` with the repository's or the
   * profile's model already there. Runs nothing, stores nothing.
   */
  async proposeThreatModel(
    args: {
      sha?: string;
      /** The scan's model, when its host resolved one: answered beside the
       * proposal, and part of its key. */
      model?: ScanRouted;
    } = {},
  ): Promise<({ ok: true; preview: ThreatModelPreview } & ScanModelView) | Refusal> {
    const p = this.planThreatModel(args.sha, false, args.model);
    return p.ok ? { ok: true, preview: p.preview, ...p.model.view } : p;
  }

  /**
   * Start the proposed threat-model run in the background: one case of
   * `pass-sec-threat-model`, stopped hard at `[scan] calibration_max_usd`.
   * Re-planned first; a key that no longer matches is refused. Its draft
   * lands in the state home only (`THREAT_MODEL_DRAFT_FILE`,
   * `THREAT_MODEL_RECORD_FILE`).
   */
  async startThreatModel(args: {
    key?: unknown;
    sha?: string;
    /** The scan's model, resolved for this start. */
    model?: ScanRouted;
  }): Promise<{ ok: true; run: ScanRun } | Refusal> {
    const busy = this.refuseBusy();
    if (busy !== null) return busy;
    const noModel = refusedModel(args.model);
    if (noModel !== null) return noModel;
    const routed = args.model;
    if (typeof args.key !== "string" || args.key === "") {
      return {
        ok: false,
        errors: [
          "no proposal key — propose the threat model, show the operator the cost, then start with its key",
        ],
      };
    }
    const key = args.key;
    return this.holdingStart(async () => {
      const p = this.planThreatModel(args.sha, true, routed);
      if (!p.ok) return p;
      const { preview, tree, settings, existing, model } = p;
      if (preview.key !== key) {
        return {
          ok: false,
          errors: [
            `the plan changed since that proposal (key ${key}, now ${preview.key}) — propose again and show the operator the new cost`,
          ],
        };
      }
      if (preview.blockers.length > 0) return { ok: false, errors: preview.blockers };
      const { file, error } = this.load();
      if (error !== null) return { ok: false, errors: [error] };
      const built = this.ports.buildAgents(settings);
      if (!built.ok)
        return {
          ok: false,
          errors: built.errors.map((e) => `the scan agents could not be built: ${e}`),
        };
      const job: CaseJob = {
        plan: {
          unit: "(repository)",
          id: THREAT_MODEL_CASE,
          part: 1,
          parts: 1,
          files: [],
          lines: 0,
          estimate_usd: preview.estimate_usd,
        },
        lens: THREAT_MODEL_PASS,
        tier: preview.tier,
        effort: "tier",
        prompt: (ctx) => threatModelCasePrompt(ctx, preview.inventory, existing),
        label: "stage 0, the threat model",
        unitOf: () => "(repository)",
        suggestions: false,
        threatModel: true,
      };
      const lost = this.leaseLost();
      if (lost !== null) return lost;
      const run = this.launch(
        file,
        {
          mode: "threat-model",
          sha: preview.sha,
          plan_key: preview.key,
          cap_usd: preview.cap_usd,
          estimate_usd: preview.estimate_usd,
          settings: {
            tier: preview.tier,
            effort: "tier",
            validator: false,
            validate_tier: null,
            ...(model.spec !== null ? { model: model.spec } : {}),
          },
        },
        [job],
        tree,
        settings,
      );
      return { ok: true as const, run };
    });
  }

  /** Stage 0's one case: the lens drafts the threat model; a draft that
   * parses into at least one entry is written to the state home — never to
   * the scanned tree. Resolves with what it cost, like `runCase`. */
  private async runThreatModelCase(
    file: RunFile,
    run: ScanRun,
    job: CaseJob,
    tree: ScanTree,
    signal: AbortSignal,
    onCost: (spentSoFar: number) => void,
    part?: CasePart,
  ): Promise<number> {
    const plan = job.plan;
    const c = run.cases.find((x) => x.id === plan.id)!;
    if (signal.aborted) {
      c.status = "stopped";
      return 0;
    }
    c.status = "running";
    c.started_at = this.ports.clock().toISOString();
    this.store(file);
    const ctx = { root: tree.root, sha: run.sha, caseId: `${run.id}/${plan.id}` };
    let seen = 0;
    const outcome = await this.runOne(
      {
        id: ctx.caseId,
        unit: plan.unit,
        agent: `${job.lens}--${job.tier}`,
        files: [],
        prompt: job.prompt(ctx),
        ...(part !== undefined ? { budget_usd: part.usd } : {}),
      },
      signal,
      (v) => {
        seen = Math.max(seen, v);
        onCost(seen);
      },
    );
    const cost = outcome.cost_usd === undefined ? null : outcome.cost_usd;
    if (outcome.transcript !== undefined) c.transcript = outcome.transcript;
    if (outcome.ok && outcome.reads !== undefined) c.reads = outcome.reads.length;
    const finish = (status: ScanCaseStatus, err: string | null): number => {
      c.status = status;
      c.error = err;
      c.cost_usd = cost;
      c.finished_at = this.ports.clock().toISOString();
      if (cost === null) {
        run.unpriced_cases++;
        if (part !== undefined) c.handed_usd = part.usd;
      }
      return cost ?? Math.max(seen, part?.usd ?? plan.estimate_usd ?? 0);
    };
    if (!outcome.ok) {
      if (outcome.capped === true && part !== undefined) this.usedUp(run, job, part, cost);
      return finish(signal.aborted ? "stopped" : "failed", outcome.reason);
    }
    const draft = parseThreatModelAnswer(outcome.output);
    if (!draft.ok) return finish("failed", draft.reason);
    if (!this.fenced.has(run.id)) this.renewTick();
    if (this.fenced.has(run.id)) return finish("stopped", "the scan driver lease was lost");
    const at = this.ports.clock().toISOString();
    const text = draftFileText(draft.text, run, at);
    try {
      this.ports.state.write(THREAT_MODEL_DRAFT_FILE, text);
      const tm = parseThreatModel(text, "draft");
      this.ports.state.write(
        THREAT_MODEL_RECORD_FILE,
        `${JSON.stringify({ version: 1, sha: run.sha, source: tm.source, hash: tm.hash, run: run.id, at }, null, 1)}\n`,
      );
      run.threat_model = { source: tm.source, hash: tm.hash };
    } catch (err) {
      return finish("failed", `the draft could not be stored: ${clean(err)}`);
    }
    return finish("done", null);
  }

  /** A case spent all it was handed of the run's limit: said on the run, once,
   * since the run then ends at its stop however much of the limit is left. A case
   * with no estimate was handed all there was, and is so again. One that was handed
   * a whole budget gets no more under it, and no later plan offers it there. */
  private usedUp(run: ScanRun, job: CaseJob, part: CasePart, cost: number | null): void {
    if (part.used) return;
    part.used = true;
    const noLimit = "; --spend-limit none runs without a limit";
    run.problems.push(
      `case ${job.plan.id} used up its part of the dollar limit (${usd(part.usd)}) before it finished. ` +
        (job.plan.estimate_usd === null || job.threatModel === true
          ? `[scan] calibration_max_usd sets that limit${noLimit}`
          : job.budgetUsd !== undefined && Math.max(cost ?? 0, part.usd) >= job.budgetUsd - EPS
            ? `The budget of ${usd(job.budgetUsd)} hands it no more: propose it again with a larger budget, or with none`
            : `The next plan that reads it prices it at no less, and hands it more${noLimit}`),
    );
  }

  /** The last stop answered, kept so a redelivered request whose result
   * write failed is answered again as it was, not as a refusal about a scan
   * that has since stopped. */
  private lastStopResult: ScanStopResult | null = null;

  /**
   * Answer the TUI's stop request (scanreport.ts), if there is one
   * not yet answered: stop the run it names when that is the run in flight
   * here, and write the outcome to `SCAN_STOP_RESULT_FILE`. A request naming
   * another run — or arriving when nothing runs in this companion (a run
   * recorded as running that nobody is driving is already interrupted) — is
   * refused, never aimed at whatever runs now. Answered once.
   */
  consumeStopRequest(): ScanStopResult | null {
    let text: string | null;
    try {
      text = this.ports.state.read(SCAN_STOP_FILE);
    } catch (err) {
      this.ports.log?.(`setup: ${SCAN_STOP_FILE} cannot be read: ${clean(err)}`);
      return null;
    }
    const req = text === null ? null : parseStopRequest(text);
    if (req === null) return null;
    let prev: string | null = null;
    try {
      prev = this.ports.state.read(SCAN_STOP_RESULT_FILE);
    } catch {
      // Unreadable: answer again rather than never.
    }
    if (prev !== null && parseStopResult(prev)?.request === req.id) return null;
    // Another process drives that run: the stop is its holder's to answer.
    if (this.active?.id !== req.run && this.ports.lease?.other()?.run === req.run) return null;
    const again = this.lastStopResult?.request === req.id ? this.lastStopResult : null;
    const inFlight = this.active?.id ?? null;
    const errors: string[] = [];
    if (again) {
      // Already applied: only the result write is retried below.
    } else if (!this.active)
      errors.push(
        `no scan is running in this companion — ${req.run} is not in flight, so there is nothing to stop (the ledger resumes it when started again)`,
      );
    else if (this.active.id !== req.run)
      errors.push(
        `the scan in flight is ${this.active.id}, not ${req.run} — look at the report again`,
      );
    else this.stop();
    const result: ScanStopResult = again ?? {
      request: req.id,
      run: req.run,
      at: this.ports.clock().toISOString(),
      ok: errors.length === 0,
      errors,
      in_flight: inFlight,
    };
    this.lastStopResult = result;
    try {
      this.ports.state.write(SCAN_STOP_RESULT_FILE, `${JSON.stringify(result)}\n`);
    } catch (err) {
      this.ports.log?.(`setup: the scan stop result could not be written: ${clean(err)}`);
    }
    this.ports.log?.(
      `setup: the TUI asked to stop ${req.run}: ${result.ok ? "stopped" : errors.join("; ")}`,
    );
    return result;
  }

  // -- the background run --

  private async drive(
    file: RunFile,
    run: ScanRun,
    jobs: readonly CaseJob[],
    tree: ScanTree,
    settings: ScanSettings,
    abort: AbortController,
  ): Promise<void> {
    const signal = abort.signal;
    let capHit = false;
    let reserved = 0;
    let next = 0;
    // What each in-flight case has spent SO FAR, as its runner reports it.
    // The hard stop reads these live: a case never runs on past the cap just
    // because it has not finished yet.
    const live = new Map<string, number>();
    const liveTotal = (): number => [...live.values()].reduce((n, v) => n + v, 0);
    // Null: the run was started with no dollar limit, and nothing below stops
    // it at a price.
    const cap = run.cap_usd;
    // A runner that learns a case's cost only when it ends holds the limit
    // itself: each case is told beforehand what it may spend, and there is
    // nothing to read live.
    const handsOut = cap !== null && cap > EPS && this.handsOut;
    const onCost = (caseId: string, spentSoFar: number): void => {
      live.set(caseId, spentSoFar);
      if (cap === null || handsOut) return;
      if (
        !signal.aborted &&
        (cap > EPS ? run.spent_usd + liveTotal() >= cap - EPS : run.spent_usd + liveTotal() > EPS)
      ) {
        capHit = true;
        abort.abort();
      }
    };
    // May a case with this estimate start? Within the cap counting what is in
    // flight; a case with no estimate (calibration) only while the cap is not
    // yet reached. A zero cap is a run whose plan was priced at zero: its estimate was
    // measured on a model pi has no price for (pi stamps such calls at 0, which
    // is not free, and every surface says "no dollar stop", pricing.ts
    // `scanRanUnpriced`). It admits cases only while nothing has been spent,
    // and stops on the first real spending.
    let unknownSpend = false;
    const within = (extra: number): boolean =>
      cap === null ||
      (!unknownSpend &&
        ((cap <= EPS && run.spent_usd + reserved <= EPS) ||
          (cap > EPS &&
            (extra > 0
              ? run.spent_usd + reserved + extra <= cap + EPS
              : run.spent_usd + reserved < cap - EPS))));
    // What a case is handed before it starts, or null: too little is free now.
    // What is spent and what is handed out never add up to more than the cap.
    // A case with an estimate gets a whole part (`partOf`). It is not started on
    // less while another runs, which may give some back: cut off at what was free
    // just then, it would be paid for and thrown away. When none runs it gets
    // what is left, as long as that is what it is priced at, and more than it used
    // up before.
    // One without could spend anything, so it gets all there is and runs alone,
    // while that is enough to start a session on.
    // So does the threat model, whatever the last one cost: it is the only case
    // of its run, so a smaller part would stop it below the stop its preview
    // named and leave the rest to nobody.
    let running = 0;
    const cutBefore = hadSpentBefore(run);
    const handOut = (limit: number, job: CaseJob): number | null => {
      const free = limit - run.spent_usd - reserved;
      const estimate = job.threatModel ? null : job.plan.estimate_usd;
      if (estimate !== null && estimate > 0) {
        if (free >= partOf(estimate) - EPS) return Math.min(free, partOf(estimate));
        const had = cutBefore(run.cases.find((c) => c.id === job.plan.id)!);
        return running === 0 && free >= estimate - EPS && free > had + EPS ? free : null;
      }
      return running === 0 && free >= LEAST_USD - EPS ? free : null;
    };
    // Lanes with a case too little is free for: a case that ends may give money
    // back, and wakes them to look again.
    let waiting: Array<() => void> = [];
    const caseEnds = (): Promise<void> => new Promise((wake) => waiting.push(wake));
    let partUsedUp = false;
    const lane = async (): Promise<void> => {
      while (next < jobs.length && !signal.aborted) {
        const job = jobs[next]!;
        const plan = job.plan;
        const est = plan.estimate_usd ?? 0;
        let part: CasePart | undefined;
        if (cap !== null && handsOut) {
          const handed = handOut(cap, job);
          if (handed === null) {
            if (running > 0) {
              await caseEnds();
              continue;
            }
            capHit = true;
            return;
          }
          part = { usd: handed, used: false };
        } else if (!within(est)) {
          capHit = true;
          return;
        }
        next++;
        running++;
        const held = part?.usd ?? est;
        reserved += held;
        live.set(plan.id, 0);
        const report = (v: number): void => onCost(plan.id, v);
        let spent: number;
        try {
          spent = job.threatModel
            ? await this.runThreatModelCase(file, run, job, tree, signal, report, part)
            : await this.runCase(file, run, job, tree, settings, signal, report, part);
          run.spent_usd += spent;
        } catch (err) {
          // The run is over: no lane woken below starts another case.
          abort.abort();
          throw err;
        } finally {
          live.delete(plan.id);
          reserved -= held;
          running--;
          const woken = waiting;
          waiting = [];
          for (const wake of woken) wake();
        }
        if (part?.used === true) partUsedUp = true;
        // A case with no estimate (calibration) that ended with no total price
        // (a live report is only a floor) spent an UNKNOWN amount — never read
        // as free. Under
        // a cap, nothing more starts: the hard stop cannot be held blind.
        // (A case that was handed its money counts as all of it instead.)
        const done = run.cases.find((x) => x.id === plan.id);
        if (
          cap !== null &&
          cap > EPS &&
          !handsOut &&
          !signal.aborted &&
          plan.estimate_usd === null &&
          done?.started_at != null &&
          done.cost_usd === null &&
          !unknownSpend
        ) {
          unknownSpend = true;
          capHit = true;
          abort.abort();
          run.problems.push(
            `case ${plan.id} ended with no total price — what it spent is unknown, so no further case starts (the cap cannot be held without prices)`,
          );
        }
        this.store(file);
        // The hard stop: once spending reaches the cap, nothing in flight may
        // add to it.
        if (
          cap !== null &&
          cap > EPS &&
          run.spent_usd >= cap - EPS &&
          !signal.aborted &&
          run.cases.some((c) => c.status === "running")
        ) {
          capHit = true;
          abort.abort();
        }
      }
    };
    const lanes = Math.max(1, Math.min(settings.scan.concurrency, jobs.length));
    await drainLanes(lanes, lane, abort);

    // Never started: `skipped` when the cap kept it out, `stopped` when a stop did.
    for (const c of run.cases)
      if (c.status === "pending") c.status = capHit ? "skipped" : "stopped";
    // A run that lost its lease settles nothing: the findings are the new
    // holder's to reconcile. A threat-model run read no findings to settle.
    if (!this.fenced.has(run.id) && run.mode !== "threat-model") {
      this.reconcile(run, tree);
      await this.closeFixedTickets(run);
    }
    const allDone = run.cases.every((c) => c.status === "done");
    this.settle(
      file,
      run,
      allDone
        ? "complete"
        : capHit
          ? "capped"
          : signal.aborted
            ? "stopped"
            : partUsedUp
              ? "capped"
              : "partial",
    );
  }

  /** One case, start to finish. Resolves with what it cost (its estimate
   * when the runner could not price it); a runner failure is an outcome, so
   * it rejects only when the run record cannot be written. */
  private async runCase(
    file: RunFile,
    run: ScanRun,
    job: CaseJob,
    tree: ScanTree,
    settings: ScanSettings,
    signal: AbortSignal,
    onCost: (spentSoFar: number) => void = () => {},
    part?: CasePart,
  ): Promise<number> {
    const plan = job.plan;
    const c = run.cases.find((x) => x.id === plan.id)!;
    if (signal.aborted) {
      c.status = "stopped";
      return 0;
    }
    c.status = "running";
    c.started_at = this.ports.clock().toISOString();
    this.store(file);
    const ctx = { root: tree.root, sha: run.sha, caseId: `${run.id}/${plan.id}` };

    // What the case has spent: every call's cost, a FAILED call's included
    // (it spent money too). Null once any call could not say.
    let cost: number | null = 0;
    // The most the runner has reported so far — the floor of what an
    // unpriced case is counted at.
    let seen = 0;
    const addCost = (o: CaseOutcome): void => {
      const spent = o.cost_usd === undefined ? null : o.cost_usd;
      cost = cost === null || spent === null ? null : cost + spent;
    };
    const report =
      (base: number) =>
      (v: number): void => {
        seen = Math.max(seen, base + v);
        onCost(seen);
      };
    const outcome = await this.runOne(
      {
        id: ctx.caseId,
        unit: plan.unit,
        agent: `${job.lens}--${job.tier}`,
        files: c.files,
        prompt: job.prompt(ctx),
        ...(part !== undefined ? { budget_usd: part.usd } : {}),
      },
      signal,
      report(0),
    );
    addCost(outcome);
    if (outcome.transcript !== undefined) c.transcript = outcome.transcript;
    if (outcome.ok && outcome.reads !== undefined) c.reads = outcome.reads.length;
    const finish = (status: ScanCaseStatus, error: string | null): number => {
      c.status = status;
      c.error = error;
      c.cost_usd = cost;
      c.finished_at = this.ports.clock().toISOString();
      if (cost === null) {
        run.unpriced_cases++;
        if (part !== undefined) c.handed_usd = part.usd;
      }
      if (part?.used === true) c.cut_usd = Math.max(cost ?? 0, part.usd);
      // Unpriced: counted at its estimate, or at all it was handed (or what
      // the runner saw it spend, if more) — never as free.
      return cost ?? Math.max(seen, part?.usd ?? plan.estimate_usd ?? 0);
    };
    if (!outcome.ok) {
      if (outcome.capped === true && part !== undefined) this.usedUp(run, job, part, cost);
      return finish(signal.aborted ? "stopped" : "failed", outcome.reason);
    }
    // A lens that opened none of its files did not read the case, whatever it
    // answered: never coverage (no ledger row, so it is read again), never a
    // price sample (the rate comes from ledger rows), and its findings are
    // not stored — they were not drawn from the code. Said on the run, the
    // way a failed validator is, so a cheap empty lens cannot pass as a
    // quiet one.
    const unread = unreadFocus(
      outcome.reads,
      plan.files.map((f) => f.path),
      tree.root,
    );
    if (unread !== null) {
      run.problems.push(
        `case ${plan.id}: ${job.lens} — ${unread}; not a reading (not coverage, not a price sample) — it will be read again`,
      );
      return finish("failed", unread);
    }
    // Opened some of its files and not others: the others are not read.
    const focusPaths = [...new Set(plan.files.map((f) => f.path))];
    const opened = openedFocus(outcome.reads, focusPaths, tree.root);
    const unopened = opened === null ? [] : focusPaths.filter((p) => !opened.has(p));
    if (unopened.length > 0) {
      c.unopened = unopened;
      run.problems.push(
        `case ${plan.id}: ${job.lens} opened ${focusPaths.length - unopened.length} of its ${focusPaths.length} focus files — not opened: ${unopened.join(", ")}; those are not coverage and will be read again`,
      );
    }

    const inTree = new Set(tree.files.map((f) => f.path));
    // A file read in line ranges: this case reports only inside its range —
    // the neighbouring ranges are other cases' (scan.ts cutRanges).
    const rangeOf = new Map(plan.files.filter((f) => f.range).map((f) => [f.path, f.range!]));
    const outside = (cand: ScanCandidate): boolean => {
      const r = rangeOf.get(cand.path);
      return r !== undefined && (cand.end < r.start || cand.start > r.end);
    };
    const deep = settings.scan.depth === "deep";
    const answer = parseScanAnswer(outcome.output, {
      root: tree.root,
      ...(job.deepLenses !== undefined ? { deepLenses: job.deepLenses } : {}),
      ...(deep && job.suggestions ? { maxSuggestions: SCAN_DEEP_MAX_SUGGESTIONS } : {}),
    });
    // Only findings or an explicit NONE is a reading. Prose with neither (a
    // tool error told in words, a broken grammar) is not "nothing found",
    // and must never enter the ledger as clean coverage — that reading is
    // what settles earlier findings fixed.
    if (answer.candidates.length === 0 && !answer.none) {
      return finish("failed", "the lens answered with no finding and no NONE line");
    }
    let dropped = answer.dropped + answer.suggestions_dropped;
    // `[scan] kinds`: a candidate of another kind is dropped here, after the
    // answer counted as a reading, and counted apart — a scan for security
    // keeps security findings whatever the lens wrote: a security-family
    // lens's findings are kept whatever kind it spelled (scan.ts `kindKept`).
    const kinds = settings.scan.kinds;
    let offKind = 0;
    const keepKind = (cand: ScanCandidate): boolean => {
      if (kindKept(cand.kind, job.lens, kinds)) return true;
      offKind++;
      return false;
    };
    const candidates = answer.candidates.filter(keepKind);
    const noteOffKind = (): void => {
      if (offKind === 0) return;
      c.off_kind = offKind;
      this.ports.log?.(
        `setup: case ${plan.id}: ${offKind} candidate(s) of a kind outside [scan] kinds (${kinds.join(", ")}) dropped`,
      );
    };
    const fold = settings.fold === true;
    // A candidate — a lens's or a skeptic's survivor — stands on the code at
    // its anchor: null when it falls outside the case's range or its lines
    // are not in the tree (dropped).
    const anchor = (cand: ScanCandidate): { code: string; quoted: boolean } | null => {
      if (outside(cand)) return null;
      // A focus file the lens never opened was not read: nothing it reports
      // there was drawn from the code, whatever else the lens opened.
      if (opened !== null && focusPaths.includes(cand.path) && !opened.has(cand.path)) return null;
      const text = inTree.has(cand.path) ? tree.read(cand.path) : null;
      const lines = text === null ? null : anchoredLines(text, cand.start, cand.end);
      if (lines === null) return null;
      return { code: normalizeCode(lines), quoted: evidenceQuotesAnchor(cand.evidence, lines) };
    };
    const anchored: Array<{ cand: ScanCandidate; code: string; quoted: boolean }> = [];
    for (const cand of candidates) {
      const at = anchor(cand);
      if (at === null) dropped++;
      else anchored.push({ cand, ...at });
    }

    if (candidates.length > 0 && anchored.length === 0) {
      c.dropped = dropped;
      noteOffKind();
      return finish("failed", "none of the reported findings could be anchored to this case");
    }

    // The validator, when this scan runs one, is the skeptic: at the tier of
    // the lens it judges, it sorts every
    // candidate into a validity tier — and kills none. A survivor is
    // `confirmed` (a traced scenario) or `likely`; a DOUBTED line, a KILLED
    // line and a candidate its answer never mentions are all kept `doubtful`,
    // so no kill path of the frozen validator can make a finding vanish. A
    // validator that failed judges nothing: its findings are kept with no
    // tier (unknown), never a guessed one.
    let validated = false;
    let validatorOpened: Set<string> | null = null;
    let kept: KeptFinding[] = anchored.map((a) => ({
      ...a,
      validity: null,
      scenario: null,
      doubt: null,
    }));
    if (part !== undefined && cost === null && !signal.aborted) {
      // Nobody told what the lens cost. It may have been the whole part, so all
      // of it counts as spent and there is nothing to hand a validator. The
      // reading stands all the same: read again, it would end like this again.
      if (settings.scan.validator && anchored.length > 0)
        run.problems.push(
          `case ${plan.id}: nobody told what its lens cost, so all of its part of the dollar limit (${usd(part.usd)}) counts as spent and no validator ran — ` +
            "its findings are kept unvalidated; --spend-limit none runs without a limit",
        );
    } else if (settings.scan.validator && anchored.length > 0) {
      // The validator gets what the case has left of its part. With nothing
      // left it cannot run, and the case is read again: a stop between the two
      // calls does the same.
      const left = part === undefined ? null : part.usd - (cost ?? part.usd);
      if (part !== undefined && left !== null && left <= EPS && !signal.aborted) {
        this.usedUp(run, job, part, cost);
        return finish(
          "failed",
          `its part of the dollar limit (${usd(part.usd)}) was used up before its validator ran`,
        );
      }
      const v = await this.runOne(
        {
          id: `${ctx.caseId}/validate`,
          unit: plan.unit,
          agent: validatorAgent(job.tier),
          files: c.files,
          prompt: scanValidatorPrompt(
            plan,
            anchored.map((a) => a.cand),
            ctx,
            job.lens,
            job.label,
          ),
          ...(left !== null ? { budget_usd: left } : {}),
        },
        signal,
        report(cost ?? seen),
      );
      addCost(v);
      if (v.transcript !== undefined) c.validator_transcript = v.transcript;
      if (!v.ok && signal.aborted) return finish("stopped", v.reason);
      if (!v.ok && v.capped === true && part !== undefined) {
        this.usedUp(run, job, part, cost);
        return finish("failed", `the validator did not finish: ${v.reason}`);
      }
      // A skeptic that opened none of the files its candidates name judged
      // nothing from the code: its tiers are not taken — unknown, not guessed.
      const candPaths = [...new Set(anchored.map((a) => a.cand.path))];
      const skepticOpened = v.ok ? openedFocus(v.reads, candPaths, tree.root) : null;
      validatorOpened = skepticOpened;
      const skepticUnread = skepticOpened !== null && skepticOpened.size === 0;
      const read = v.ok && !skepticUnread ? parseValidatorAnswer(v.output, tree.root) : null;
      if (read === null || !read.answered) {
        const why = !v.ok
          ? v.reason
          : skepticUnread
            ? `it opened none of the ${candPaths.length} file(s) its candidates name`
            : "it answered with no survivor, NONE, DOUBTED or KILLED";
        run.problems.push(
          `case ${plan.id}: the validator failed (${why}) — its findings are kept unvalidated`,
        );
      } else {
        validated = true;
        const judged: KeptFinding[] = [];
        // The candidate each survivor stands for — ONE per survivor: the same
        // file and overlapping lines, the same kind first. One survivor must
        // never stand for two candidates, or the one it did not mean (a
        // duplicate on the same lines, a neighbour of another kind) would be
        // neither upheld nor unmentioned — silently dropped, a kill.
        const upheld = new Set<ScanCandidate>();
        const cands = anchored.map((a) => a.cand);
        for (const s of read.survivors) {
          // A survivor the skeptic re-kinded out of `[scan] kinds` is not kept;
          // the candidate it stood for is then unmentioned, never lost.
          if (!keepKind(s)) continue;
          const at = anchor(s);
          if (at === null) {
            dropped++;
            continue;
          }
          const meant = survivorSource(s, cands, upheld);
          if (meant) upheld.add(meant);
          judged.push({
            cand: s,
            ...at,
            validity: s.validity,
            scenario: s.scenario,
            doubt: null,
          });
        }
        // A doubt — or, in a scan, a kill — marks the candidate it names.
        const doubted = new Set<ScanCandidate>();
        for (const d of [...read.doubted, ...read.killed]) {
          const names = (a: (typeof anchored)[number]): boolean =>
            a.cand.path === d.path &&
            (d.line === null || (d.line >= a.cand.start && d.line <= a.cand.end)) &&
            !doubted.has(a.cand);
          // A candidate no survivor stands for first: two candidates on the
          // same lines (a duplicate the skeptic doubts beside the one it
          // upholds) must not have the doubt land on the upheld one — its
          // fingerprint would then turn the confirmed survivor doubtful and
          // leave the duplicate standing as "upheld".
          const hit = anchored.find((a) => names(a) && !upheld.has(a.cand)) ?? anchored.find(names);
          if (!hit) continue;
          doubted.add(hit.cand);
          const doubt = { word: d.word, reason: d.reason, class: d.class };
          judged.push({
            ...hit,
            // `[security] fold`: a security candidate it could not settle is
            // for a person, not doubtful (doubtTier); the doubt stays.
            validity: doubtTier(hit.cand, job.lens, doubt, fold),
            scenario: null,
            doubt,
          });
        }
        // Never mentioned — neither upheld nor doubted: kept, doubtful (a
        // security candidate under fold: needs-review).
        for (const a of anchored) {
          if (upheld.has(a.cand) || doubted.has(a.cand)) continue;
          judged.push({
            ...a,
            validity: doubtTier(a.cand, job.lens, null, fold),
            scenario: null,
            doubt: { word: "not-upheld", reason: UNMENTIONED_REASON, class: null },
          });
        }
        kept =
          skepticOpened === null
            ? judged
            : [
                ...judged.filter((a) => skepticOpened.has(a.cand.path)),
                ...anchored
                  .filter((a) => !skepticOpened.has(a.cand.path))
                  .map((a) => ({ ...a, validity: null, scenario: null, doubt: null })),
              ];
        if (skepticOpened !== null && skepticOpened.size < candPaths.length)
          run.problems.push(
            `case ${plan.id}: the validator did not open every candidate file — unread findings are kept unvalidated`,
          );
      }
    }

    const blobOf = new Map(tree.files.map((f) => [f.path, f.blob]));
    const all: ReportedFinding[] = kept.map(
      ({ cand, code, quoted, validity, scenario, doubt }) => ({
        fingerprint: findingFingerprint({ path: cand.path, lens: job.lens, kind: cand.kind, code }),
        unit: job.unitOf(cand.path),
        path: cand.path,
        blob: blobOf.get(cand.path) ?? null,
        start: cand.start,
        end: cand.end,
        lens: job.lens,
        kind: cand.kind,
        severity: cand.severity,
        confidence: cand.confidence,
        reachability: cand.reachability,
        capped_from: cand.capped_from,
        anchor_quoted: quoted,
        claim: cand.claim,
        evidence: cand.evidence,
        fix: cand.fix,
        detail: cand.detail,
        validated: validated && (validatorOpened === null || validatorOpened.has(cand.path)),
        doubt,
        validity,
        scenario,
      }),
    );
    // One finding per fingerprint: the validator may list a candidate as a
    // survivor AND doubt it — the doubt wins, and it is counted once.
    const byFp = new Map<string, ReportedFinding>();
    for (const r of all) {
      const had = byFp.get(r.fingerprint);
      if (!had || (had.doubt === null && r.doubt !== null)) byFp.set(r.fingerprint, r);
    }
    const reported = [...byFp.values()];
    // Ownership is checked here, not left to the renewal timer: a driver
    // resumed after its lease was taken over publishes nothing.
    if (!this.fenced.has(run.id)) this.renewTick();
    if (this.fenced.has(run.id)) return finish("stopped", "the scan driver lease was lost");
    const at = this.ports.clock().toISOString();
    try {
      this.findings.report(reported, { run: run.id, sha: run.sha, at });
    } catch (err) {
      // Nothing recorded, so nothing enters the ledger: the case is read again.
      return finish("failed", `its findings could not be stored: ${clean(err)}`);
    }
    c.findings = reported.length;
    // A needs-review finding keeps its doubt as the proof gap, but it is
    // counted as what it is, never as doubtful.
    c.doubted = reported.filter(isDoubted).length;
    c.confirmed = reported.filter((r) => r.validity === "confirmed").length;
    c.likely = reported.filter((r) => r.validity === "likely").length;
    const needsReview = reported.filter((r) => r.validity === "needs-review").length;
    if (needsReview > 0) c.needs_review = needsReview;
    noteOffKind();

    if (job.suggestions) {
      const suggestions = answer.suggestions
        .map((s) => ({ ...s, files: s.files.filter((p) => inTree.has(p)) }))
        .filter((s) => s.files.length > 0);
      dropped += answer.suggestions.length - suggestions.length;
      c.suggestions = suggestions;
      if (!this.storeSuggestions(run, plan.unit, suggestions, at)) {
        c.dropped = dropped;
        return finish("failed", "its deep-lens suggestions could not be stored; not coverage");
      }
    }
    c.dropped = dropped;

    // Last: the ledger. Only now is the case's reading on record.
    // Each row keeps its share of the WHOLE case's cost, so leaving out a file
    // the lens never opened leaves the rate per line what the case measured.
    const total = plan.files.reduce((n, f) => n + Math.max(f.lines, 1), 0);
    const notRead = new Set(unopened);
    const rows: LedgerEntry[] = plan.files
      .filter((f) => !notRead.has(f.path))
      .map((f) => ({
        path: f.path,
        blob: f.blob,
        lens: job.ledgerLens ?? job.lens,
        ...(f.range ? { range: f.range } : {}),
        tier: job.tier,
        effort: job.effort,
        validator: settings.scan.validator,
        ...(deep ? { depth: "deep" as const } : {}),
        ...(run.settings.model !== undefined ? { model: run.settings.model } : {}),
        sha: run.sha,
        lines: f.lines,
        cost_usd: cost === null ? null : (cost * Math.max(f.lines, 1)) / total,
        run: run.id,
        case: plan.id,
        at,
      }));
    try {
      this.ledger.record(rows);
    } catch (err) {
      run.problems.push(
        `case ${plan.id}: the ledger refused its rows (${clean(err)}) — it will be read again`,
      );
      return finish("failed", "not recorded in the coverage ledger");
    }
    return finish("done", null);
  }

  private async runOne(
    spec: Parameters<CaseRunner["run"]>[0],
    signal: AbortSignal,
    onCost: (spentSoFar: number) => void,
  ): Promise<CaseOutcome> {
    try {
      return await this.ports.cases.run(spec, signal, onCost);
    } catch (err) {
      return { ok: false, reason: `the case runner threw: ${clean(err)}`, cost_usd: null };
    }
  }

  private storeSuggestions(
    run: ScanRun,
    unit: string,
    found: readonly ScanSuggestion[],
    at: string,
  ): boolean {
    if (found.length === 0) return true;
    const { suggestions, error } = this.suggestions();
    if (error !== null) {
      run.problems.push(`deep-lens suggestions not stored: ${error}`);
      return false;
    }
    const key = (s: { unit: string; lens: string; files: string[] }): string =>
      `${s.unit}\0${s.lens}\0${[...s.files].sort().join(",")}`;
    const byKey = new Map(suggestions.map((s) => [key(s), s]));
    for (const s of found) {
      const row: StoredSuggestion = { ...s, unit, sha: run.sha, run: run.id, at };
      byKey.set(key(row), row);
    }
    try {
      this.ports.state.write(
        SUGGESTIONS_FILE,
        `${JSON.stringify({ version: RUN_VERSION, suggestions: [...byKey.values()] }, null, 1)}\n`,
      );
    } catch (err) {
      run.problems.push(`deep-lens suggestions not stored: ${clean(err)}`);
      return false;
    }
    return true;
  }

  /** The run's end, whatever ended it: what re-read files no longer report
   * is fixed, or handed to the companion (findings.ts reconcile). Only
   * FINISHED cases wrote ledger rows, so only their reading counts. */
  private reconcile(run: ScanRun, tree: ScanTree): void {
    const { entries, error } = this.ledger.load();
    try {
      if (error !== null) throw new Error(error);
      run.matching = this.findings.reconcile({
        rows: entries,
        tree: new Set(tree.files.map((f) => f.path)),
        blobs: new Map(tree.files.map((f) => [f.path, f.blob])),
        run: { run: run.id, sha: run.sha, at: this.ports.clock().toISOString() },
        // A folder run settles no gone file outside its folder.
        scope: run.path ?? null,
      });
    } catch (err) {
      run.problems.push(
        `the findings were not reconciled (${clean(err)}) — the next run's end does it`,
      );
    }
  }

  /** A promoted finding the reconcile fixed has its ticket closed with the
   * run's sha; a refused close is a problem on the run, retried next time. */
  private async closeFixedTickets(run: ScanRun): Promise<void> {
    if (!this.ports.closeFixedTickets) return;
    try {
      const r = await this.ports.closeFixedTickets();
      run.tickets_closed = r.closed.length;
      for (const p of r.problems) run.problems.push(`ticket not closed: ${p}`);
    } catch (err) {
      run.problems.push(
        `the fixed findings' tickets were not closed (${clean(err)}) — the next run's end retries`,
      );
    }
  }

  private settle(file: RunFile, run: ScanRun, state: ScanRunState): void {
    run.state = state;
    run.finished_at = this.ports.clock().toISOString();
    try {
      this.store(file);
    } catch (err) {
      this.ports.log?.(`setup: could not record scan ${run.id}: ${clean(err)}`);
    }
  }
}
