// The scan's verbs — preview, start, status, stop, findings, the match
// question, suggestions, stage 2, the threat model (stage 0), dismiss, the
// unit cut, and the sandbox's
// own doctor, login and rebuild — over the engine and a host's ports, each
// rendered twice: the human default, worded for the surface it answers on
// (`ScanVerbs`), and a `--json` object on one line for scripts.
//
// Two surfaces run them: the app's `qcr scan` (src/scancli.ts), whose start
// launches a detached driver (in the scan sandbox, or a host process), and the
// pi plugin's /qcr-scan, whose start runs in the person's own pi. The promises
// are the runner's own and hold on either: `start` must quote the key
// `preview` handed out (a plan, sha, price or setting that moved since is
// refused), and a run stops hard at the estimate it showed.
//
// `--path DIR` scopes `preview`, `start` and `stage2 propose` to one folder
// of the repo (scan.ts `scanPath`). A path that is absolute, leaves the repo,
// or names no folder of the tree at the scanned sha is a usage error, exit 2,
// and nothing is planned or priced.
//
// `--model TEXT` is the scan's model for one run, on every verb that plans or
// starts: the pin of the scan's route, over the config's and a remembered
// choice. The host resolves the route (`ScanVerbDeps.route`), once per verb;
// the plan shows it, the key covers it, and a start is handed it again, so a
// start must repeat the `--model` its preview was given (the `start` list a
// preview answers with carries it). A surface with no route port refuses the
// flag: it would otherwise be read and change nothing.
//
// The JSON is under the scan version of the contract the caller reads
// (`ScanVerbDeps.contract`, contract.ts). A scan on an engine other than pi,
// or with no dollar limit, is one an older contract has no way to state: its
// preview and its start are refused in words. The reading verbs answer on any.
//
// Exit codes: 0 done; 1 refused (or a waited-for run that did not end
// complete); 2 usage; 3 `status --wait` gave up at its `--timeout`.
import { readFileSync } from "node:fs";
import {
  ENGINE_CONTRACT,
  engineContractRefusal,
  ENGINES_THERE,
  scanVersionFor,
  withSchemaVersion,
} from "../contract.js";
import { scanSpentUsd } from "../pricing.js";
import {
  CUT_CLI_VERBS as CUT_QCR_VERBS,
  renderCut,
  renderDraft,
  renderStatus as renderCutStatus,
  type CutVerbs,
} from "./cutrender.js";
import type { FindingsStore, ScanFinding } from "./findings.js";
import { dismissedLine } from "./presentation.js";
import { scanPath } from "./scan.js";
import type { Refusal } from "./scanports.js";
import {
  CLI_VERBS as QCR_SCAN_VERBS,
  FINDINGS_LIMIT,
  startedDetails,
  answerMatch,
  findingsFilter,
  listFindings,
  previewDetails,
  proposalDetails,
  renderFindings,
  renderPreview,
  renderProposal,
  renderQuestion,
  renderStatus,
  renderSuggestions,
  renderThreatModelPreview,
  modelDetails,
  stage2StartedLine,
  startedLine,
  stopScan,
  type ScanVerbs,
  type TicketsClosed,
} from "./scanrender.js";
import { dismissedLookalike, isDoubted, validityOf } from "./scanreport.js";
import type {
  ScanRouted,
  ScanRunner,
  ScanRun,
  ScanRunSummary,
  ScanSettings,
  ScanStatus,
} from "./scanrun.js";
import { lensTiers, stage2Lenses, MAX_STAGE2_ROWS } from "./stage2.js";
import type { StoredStage2Proposal } from "./stage2request.js";
import type { UnitCutPort } from "./unitcutstore.js";

export const SCAN_USAGE =
  "usage: qcr scan preview [--sha REF] [--delta] [--path DIR] [--model M] | start --key K [--sha REF] [--delta] [--path DIR] [--model M] [--foreground] | " +
  "status [--wait [--timeout S]] | stop | " +
  "findings [--state S] [--lens L] [--unit U] [--severity P] [--validity V] [--doubted|--not-doubted] [--limit N] | " +
  "matches | match --key K [OLD=NEW…] | suggestions | " +
  "stage2 propose [--rows FILE|-] [--budget USD] [--deep|--standard] [--sha REF] [--path DIR] [--model M] | " +
  "stage2 start --key K [--rows ID,ID…] [--model M] [--foreground] | " +
  "threat-model propose [--sha REF] [--model M] | threat-model start --key K [--sha REF] [--model M] [--foreground] | dismiss FP… --reason TEXT | " +
  "units show | units propose [--file F|-] | units adjust --file F|- | units save | login [--provider P] | doctor [--model M, with --engine] | rebuild   (every subcommand takes --json, --sandbox host|docker over [scan] sandbox, " +
  `--engine NAME, what runs the cases: ${ENGINES_THERE}, and --spend-limit on|none over [engine] spend_limit)`;

/** How often `status --wait` and `stop` look again. */
export const POLL_MS = 2000;

export interface FindingsQuery {
  state?: string;
  lens?: string;
  unit?: string;
  severity?: string;
  validity?: string;
  doubted?: boolean;
  limit?: number;
}

export type ScanCommand =
  | { verb: "preview"; sha?: string; delta: boolean; path?: string; model?: string }
  | {
      verb: "start";
      key: string;
      sha?: string;
      delta: boolean;
      path?: string;
      model?: string;
      foreground: boolean;
    }
  | { verb: "status"; wait: boolean; timeout?: number }
  | { verb: "stop" }
  | { verb: "findings"; query: FindingsQuery }
  | { verb: "matches" }
  | { verb: "match"; key: string; pairs: Array<{ old: string; new: string }> }
  | { verb: "suggestions" }
  | {
      verb: "stage2-propose";
      rows?: string;
      budget?: number;
      deep?: boolean;
      sha?: string;
      path?: string;
      model?: string;
    }
  | { verb: "stage2-start"; key: string; rows?: string[]; model?: string; foreground: boolean }
  | { verb: "threat-model-propose"; sha?: string; model?: string }
  | { verb: "threat-model-start"; key: string; sha?: string; model?: string; foreground: boolean }
  | { verb: "dismiss"; fingerprints: string[]; reason: string }
  | { verb: "units-show" }
  | { verb: "units-propose"; file?: string }
  | { verb: "units-adjust"; file: string }
  | { verb: "units-save" }
  | { verb: "login"; provider?: string }
  | { verb: "doctor" }
  | { verb: "rebuild" };

/** A usage error: the usage line, and why when there is one. */
export const usage = (why?: string): Error =>
  new Error(why ? `${SCAN_USAGE}\n(${why})` : SCAN_USAGE);

/** `qcr scan`'s arguments (`--json` taken off before). An unknown token is
 * refused, so a mistyped flag never runs something else. */
export function parseScanArgs(rest: readonly string[]): ScanCommand {
  const [first, ...more] = rest;
  let sub = first;
  let args = more;
  if (first === "stage2" || first === "units" || first === "threat-model") {
    sub = `${first}-${more[0] ?? ""}`;
    args = more.slice(1);
  }
  const flags = new Map<string, string | true>();
  const positional: string[] = [];
  const VALUED = new Set([
    "--sha",
    "--key",
    "--timeout",
    "--state",
    "--lens",
    "--unit",
    "--severity",
    "--validity",
    "--limit",
    "--rows",
    "--budget",
    "--reason",
    "--file",
    "--provider",
    "--path",
    "--model",
  ]);
  const BARE = new Set([
    "--delta",
    "--foreground",
    "--wait",
    "--doubted",
    "--not-doubted",
    "--deep",
    "--standard",
  ]);
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (VALUED.has(a)) {
      const v = args[++i];
      if (v === undefined || v.startsWith("--")) throw usage();
      flags.set(a, v);
    } else if (BARE.has(a)) flags.set(a, true);
    else if (a.startsWith("--")) throw usage();
    else positional.push(a);
  }
  const allowed = (...names: string[]): void => {
    for (const k of flags.keys()) if (!names.includes(k)) throw usage();
  };
  const noPositional = (): void => {
    if (positional.length > 0) throw usage();
  };
  const str = (k: string): string | undefined => {
    const v = flags.get(k);
    return typeof v === "string" ? v : undefined;
  };
  const num = (k: string, ok: (n: number) => boolean): number | undefined => {
    const v = str(k);
    if (v === undefined) return undefined;
    const n = Number(v);
    if (!Number.isFinite(n) || !ok(n)) throw usage();
    return n;
  };
  const sha = (): { sha?: string } => (str("--sha") !== undefined ? { sha: str("--sha")! } : {});
  // One folder of the repo, normalised; `.` is the whole repo.
  const path = (): { path?: string } => {
    const raw = str("--path");
    if (raw === undefined) return {};
    const p = scanPath(raw);
    if (!p.ok) throw usage(p.why);
    return p.path === null ? {} : { path: p.path };
  };
  // The scan's model for this run, as written: the host's route reads it.
  const model = (): { model?: string } => {
    const raw = str("--model")?.trim();
    if (raw === undefined) return {};
    if (raw === "") throw usage("--model needs a model: provider/model");
    return { model: raw };
  };
  switch (sub) {
    case "preview":
      allowed("--sha", "--delta", "--path", "--model");
      noPositional();
      return { verb: "preview", ...sha(), delta: flags.has("--delta"), ...path(), ...model() };
    case "start": {
      allowed("--key", "--sha", "--delta", "--path", "--model", "--foreground");
      noPositional();
      const key = str("--key");
      if (key === undefined) throw usage("start needs --key — the key a preview showed");
      return {
        verb: "start",
        key,
        ...sha(),
        delta: flags.has("--delta"),
        ...path(),
        ...model(),
        foreground: flags.has("--foreground"),
      };
    }
    case "status": {
      allowed("--wait", "--timeout");
      noPositional();
      const timeout = num("--timeout", (n) => n > 0);
      if (timeout !== undefined && !flags.has("--wait")) throw usage("--timeout needs --wait");
      return {
        verb: "status",
        wait: flags.has("--wait"),
        ...(timeout !== undefined ? { timeout } : {}),
      };
    }
    case "stop":
      allowed();
      noPositional();
      return { verb: "stop" };
    case "findings": {
      allowed(
        "--state",
        "--lens",
        "--unit",
        "--severity",
        "--validity",
        "--doubted",
        "--not-doubted",
        "--limit",
      );
      noPositional();
      if (flags.has("--doubted") && flags.has("--not-doubted")) throw usage();
      const query: FindingsQuery = {};
      for (const k of ["state", "lens", "unit", "severity", "validity"] as const) {
        const v = str(`--${k}`);
        if (v !== undefined) query[k] = v;
      }
      if (flags.has("--doubted")) query.doubted = true;
      if (flags.has("--not-doubted")) query.doubted = false;
      const limit = num("--limit", (n) => Number.isInteger(n) && n > 0);
      if (limit !== undefined) query.limit = limit;
      return { verb: "findings", query };
    }
    case "matches":
      allowed();
      noPositional();
      return { verb: "matches" };
    case "match": {
      allowed("--key");
      const key = str("--key");
      if (key === undefined) throw usage("match needs --key — the key the match question showed");
      const pairs = positional.map((p) => {
        const m = /^([0-9a-f]+)=([0-9a-f]+)$/i.exec(p);
        if (!m) throw usage(`a pair is OLD=NEW (two fingerprints), not ${JSON.stringify(p)}`);
        return { old: m[1]!, new: m[2]! };
      });
      return { verb: "match", key, pairs };
    }
    case "suggestions":
      allowed();
      noPositional();
      return { verb: "suggestions" };
    case "stage2-propose": {
      allowed("--rows", "--budget", "--deep", "--standard", "--sha", "--path", "--model");
      noPositional();
      if (flags.has("--deep") && flags.has("--standard")) throw usage();
      const budget = num("--budget", (n) => n > 0);
      return {
        verb: "stage2-propose",
        ...(str("--rows") !== undefined ? { rows: str("--rows")! } : {}),
        ...(budget !== undefined ? { budget } : {}),
        ...(flags.has("--deep") ? { deep: true } : flags.has("--standard") ? { deep: false } : {}),
        ...sha(),
        ...path(),
        ...model(),
      };
    }
    case "stage2-start": {
      allowed("--key", "--rows", "--model", "--foreground");
      noPositional();
      const key = str("--key");
      if (key === undefined)
        throw usage("stage2 start needs --key — the key the stage 2 proposal showed");
      const rows = str("--rows");
      return {
        verb: "stage2-start",
        key,
        ...(rows !== undefined ? { rows: rows.split(",").map((r) => r.trim()) } : {}),
        ...model(),
        foreground: flags.has("--foreground"),
      };
    }
    case "threat-model-propose":
      allowed("--sha", "--model");
      noPositional();
      return { verb: "threat-model-propose", ...sha(), ...model() };
    case "threat-model-start": {
      allowed("--key", "--sha", "--model", "--foreground");
      noPositional();
      const key = str("--key");
      if (key === undefined)
        throw usage("threat-model start needs --key — the key the threat-model proposal showed");
      return {
        verb: "threat-model-start",
        key,
        ...sha(),
        ...model(),
        foreground: flags.has("--foreground"),
      };
    }
    case "dismiss": {
      allowed("--reason");
      const reason = str("--reason");
      if (reason === undefined) throw usage("dismiss needs --reason — it is what PR rounds read");
      if (positional.length === 0) throw usage("dismiss needs at least one fingerprint");
      return { verb: "dismiss", fingerprints: positional, reason };
    }
    case "login": {
      allowed("--provider");
      noPositional();
      const provider = str("--provider");
      return { verb: "login", ...(provider !== undefined ? { provider } : {}) };
    }
    case "units-show":
    case "units-save":
    case "doctor":
    case "rebuild":
      allowed();
      noPositional();
      return { verb: sub };
    case "units-propose": {
      allowed("--file");
      noPositional();
      const file = str("--file");
      return { verb: "units-propose", ...(file !== undefined ? { file } : {}) };
    }
    case "units-adjust": {
      allowed("--file");
      noPositional();
      const file = str("--file");
      if (file === undefined)
        throw usage("units adjust needs --file — a JSON array of adjust ops (or - for stdin)");
      return { verb: "units-adjust", file };
    }
    default:
      throw usage();
  }
}

// ---- the stable JSON shapes ----------------------------------------------------

/** One stored finding as `--json` carries it. */
export interface FindingJson {
  fingerprint: string;
  file: string;
  range: { start: number; end: number };
  lens: string;
  lenses: string[];
  unit: string;
  kind: string;
  severity: string;
  validity: string;
  state: string;
  claim: string;
  /** Marked "may not be valid" by the validator — never a needs-review
   * finding, whose doubt is the proof gap a person checks (`isDoubted`). */
  doubted: boolean;
  doubt: { word: string; reason: string; class: string | null } | null;
  /** A dismissed finding it resembles — flagged, never auto-dismissed. */
  looks_like_dismissed: { fingerprint: string; reason: string } | null;
  dismissal_reason: string | null;
  ticket: string | null;
  first_seen: { run: string; sha: string };
  last_seen: { run: string; sha: string };
}

export function findingJson(f: ScanFinding): FindingJson {
  const look = dismissedLookalike(f);
  return {
    fingerprint: f.fingerprint,
    file: f.path,
    range: { start: f.start, end: f.end },
    lens: f.lens,
    lenses: f.lenses ?? [f.lens],
    unit: f.unit,
    kind: f.kind,
    severity: f.severity,
    validity: validityOf(f),
    state: f.state,
    claim: f.claim,
    doubted: isDoubted(f),
    doubt: f.doubt
      ? { word: f.doubt.word, reason: f.doubt.reason, class: f.doubt.class ?? null }
      : null,
    looks_like_dismissed: look ? { fingerprint: look.fingerprint, reason: look.reason } : null,
    dismissal_reason: f.dismissal?.reason ?? null,
    ticket: f.ticket?.ref ?? null,
    first_seen: { run: f.first_seen.run, sha: f.first_seen.sha },
    last_seen: { run: f.last_seen.run, sha: f.last_seen.sha },
  };
}

/** A run as `status --json` and a foreground start carry it. */
export function runJson(run: ScanRun & { display?: string }): Record<string, unknown> {
  const n = (k: "findings" | "doubted"): number => run.cases.reduce((t, c) => t + c[k], 0);
  return {
    id: run.id,
    mode: run.mode,
    sha: run.sha,
    path: run.path ?? null,
    state: run.state,
    display: run.display ?? run.state,
    depth: run.settings.depth ?? "standard",
    started_at: run.started_at,
    finished_at: run.finished_at,
    cap_usd: run.cap_usd,
    estimate_usd: run.estimate_usd,
    spent_usd: scanSpentUsd(run),
    unpriced_cases: run.unpriced_cases,
    cases_total: run.cases.length,
    cases_done: run.cases.filter((c) => c.status === "done").length,
    cases_failed: run.cases.filter((c) => c.status === "failed").length,
    findings: n("findings"),
    doubted: n("doubted"),
    matching: run.matching ?? null,
    tickets_closed: run.tickets_closed ?? 0,
    problems: run.problems,
    cases: run.cases.map((c) => ({
      id: c.id,
      unit: c.unit,
      status: c.status,
      findings: c.findings,
      doubted: c.doubted,
      cost_usd: c.cost_usd,
      error: c.error,
      ...(c.lens !== undefined ? { lens: c.lens, tier: c.tier ?? null } : {}),
    })),
  };
}

function proposalJson(p: StoredStage2Proposal): Record<string, unknown> {
  return {
    ...proposalDetails(p),
    budget_usd: p.budget_usd,
    over_budget_usd: p.over_budget_usd,
    validator: p.validator,
    row_list: p.rows.map((r) => ({
      id: r.id,
      lens: r.lens,
      tier: r.tier,
      units: r.units,
      files: r.files.map((f) => f.path),
      tests: r.tests.map((f) => f.path),
      lines: r.lines,
      estimate_usd: r.estimate_usd,
      status: r.status,
      floor: r.floor === true,
      reason: r.reason,
    })),
  };
}

// ---- the verb ------------------------------------------------------------------

/** What a detached driver answers once it has recorded its run (or refused);
 * a sandboxed one names its container. */
export type DetachOutcome = LaunchOutcome<ScanRun>;

/** The one launch handshake shape: the host's sandbox launch (`StartOutcome`)
 * and the detached driver (`DetachOutcome`) both answer it. */
export type LaunchOutcome<R = unknown> =
  | { ok: true; run: R; log: string; container?: string }
  | { ok: false; errors: string[]; usage?: true };

/** The dismissal a host offers (the app's triage, over reviewer memory and
 * the tracker): a finding marked not worth reporting, with the reason PR
 * rounds will read. */
export interface ScanDismissPort {
  dismiss(args: { fingerprint?: unknown; reason?: unknown }): Promise<
    | {
        ok: true;
        finding: { fingerprint: string };
        again: boolean;
        memory: "written" | { problem: string };
      }
    | Refusal
  >;
}

/** What one scan verb runs over: the engine, the host's ports, and the words
 * its answers name the next step in. */
export interface ScanVerbDeps {
  scan: ScanRunner;
  findings: FindingsStore;
  settingsOf: () => ScanSettings | null;
  triage: ScanDismissPort | null;
  /** After a match answer: close the tickets of the promoted findings it fixed. */
  afterMatch: (() => Promise<TicketsClosed>) | null;
  /** The state home. */
  home: string;
  /** The checkout the scan reads. A preview and a start name it (`repo`),
   * so whoever approves the price sees which repository it is for. */
  repo?: string;
  /** Where a foreground start's output goes, as its start outcome names it. */
  driverLog: string;
  out: (line: string) => void;
  /** Launch `qcr scan <argv> --foreground` detached; resolves once it started. */
  detach: (argv: string[]) => Promise<DetachOutcome>;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
  /** While a foreground driver runs: answer the stop channel (and signals).
   * Returns the stop. Absent: nothing is watched. */
  watchStops?: (scan: ScanRunner) => () => void;
  /** A foreground driver's start outcome, for the process that detached it. */
  onStart?: (r: DetachOutcome) => void;
  /** `units`: the setup engine over the reviewed checkout. Absent: refused. */
  units?: UnitCutPort | null;
  /** `doctor`: the sandbox's readiness report, rendered. */
  doctor?: () => Promise<{ ok: boolean; human: string; data: Record<string, unknown> }>;
  /** `login`: pi, interactive, over the companion's pi home (in the running companion, or a throwaway container); its exit code. */
  login?: (provider?: string) => Promise<number>;
  /** `rebuild`: build `[scan] image` alone, stamped; no container touched. */
  rebuild?: () => Promise<
    { ok: true; image: string; stamp: string } | { ok: false; errors: string[] }
  >;
  /** How the answers name the next step (default the `qcr scan` CLI's). */
  verbs?: ScanVerbs;
  cutVerbs?: CutVerbs;
  /**
   * The scan's model, resolved by the host: asked once by every verb that
   * plans (`preview`, the two proposals) and by a start that drives its cases
   * in this process (`--foreground`). A detached start asks nothing here: its
   * driver does, and is handed the same `--model`. Rejects when the host
   * cannot ask at all (a login file it cannot read). Absent: the surface
   * names no model, every case runs on its own host's choice, and `--model`
   * is refused.
   */
  route?: (ask: ScanRouteAsk) => Promise<ScanRouted>;
  /** The host-plugin contract the caller reads (`qcr --schema N`). Absent: the
   * code's own scan version. */
  contract?: number;
  /** Would a run started here have no dollar limit, by the flag and the config
   * alone? A detached start asks, for a caller whose contract cannot state such a
   * run. The route would say so too, but it takes a login to resolve one. */
  noLimit?: () => boolean;
  /** The flags the host took off this command before the verb read it, which a
   * start must repeat to be the scan its preview showed (`--engine NAME`,
   * `--spend-limit none`): added to every start an answer names, in words and
   * in the `start` list. `detach` is not handed them: the host that took them
   * off gives them to its driver. */
  startFlags?: readonly string[];
}

/** What a verb asks of the host's route. */
export interface ScanRouteAsk {
  /** `--model`, as written. */
  pin?: string;
  /** The cases run in this process: its own login decides, and the route is
   * the one each case's host is then handed. False: a plan, for wherever the
   * host starts a run. */
  run: boolean;
  /** A person may be asked which provider: a plan printed for a person.
   * Never a start (its key was shown under one model already), never JSON. */
  ask: boolean;
}

type Emit = (code: number, human: string, data: Record<string, unknown>) => number;

/** ` --model M` for a start line a person pastes into a shell, quoted when
 * it holds anything a shell reads. */
function modelFlag(model: string): string {
  return ` --model ${/^[\w./@:+-]+$/.test(model) ? model : `'${model.replaceAll("'", "'\\''")}'`}`;
}

/** The surface's verbs with `flag` (`--model`, and the flags the host took off)
 * repeated on every start they name: a plan made under them is started under
 * them, or its key no longer holds. */
function withFlags(verbs: ScanVerbs, flag: string): ScanVerbs {
  if (flag === "") return verbs;
  const threatModelStart = verbs.threatModelStart;
  return {
    ...verbs,
    start: (p) => `${verbs.start(p)}${flag}`,
    // The words after the command explain it: the flag goes on the command.
    stage2Start: (key, noLimit) =>
      verbs.stage2Start(key, noLimit).replace(key, () => `${key}${flag}`),
    ...(threatModelStart ? { threatModelStart: (p) => `${threatModelStart(p)}${flag}` } : {}),
  };
}

/** Run one scan subcommand (`qcr scan …`, `/qcr-scan …`); resolves its exit code. */
export async function runScanVerb(
  rest: readonly string[],
  json: boolean,
  deps: ScanVerbDeps,
): Promise<number> {
  const CLI_VERBS = deps.verbs ?? QCR_SCAN_VERBS;
  const CUT_CLI_VERBS = deps.cutVerbs ?? CUT_QCR_VERBS;
  const emit: Emit = (code, human, data) => {
    deps.out(json ? JSON.stringify(withSchemaVersion(scanVersionFor(deps.contract), data)) : human);
    return code;
  };
  const refusal = (what: string, errors: readonly string[], code = 1): number =>
    emit(code, `${what} refused:\n${errors.map((e) => `✗ ${e}`).join("\n")}`, {
      ok: false,
      errors,
    });
  // A refusal of the call's own arguments (a --path the tree has no folder
  // for) is a usage error.
  const refused = (what: string, r: { errors: readonly string[]; usage?: true }): number =>
    refusal(what, r.errors, r.usage ? 2 : 1);
  let cmd: ScanCommand;
  try {
    cmd = parseScanArgs(rest);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return emit(2, msg, { ok: false, errors: [msg] });
  }
  const { scan } = deps;
  const pin = "model" in cmd ? cmd.model : undefined;
  if (pin !== undefined && deps.route === undefined) {
    const msg = "--model is not available here: this surface resolves no model for a scan";
    return emit(2, msg, { ok: false, errors: [msg] });
  }
  // The scan's model for this verb, or why the host could not ask.
  const routed = async (
    run: boolean,
  ): Promise<{ ok: true; model: { model?: ScanRouted } } | { ok: false; errors: string[] }> => {
    if (deps.route === undefined) return { ok: true, model: {} };
    try {
      const r = await deps.route({
        ...(pin !== undefined ? { pin } : {}),
        run,
        ask: !run && !json,
      });
      const unsaid = engineContractRefusal(deps.contract, "scan", {
        engine: r.engine,
        noLimit: r.spendLimit === "none",
      });
      if (unsaid !== null) return { ok: false, errors: [unsaid] };
      return { ok: true, model: { model: r } };
    } catch (err) {
      return {
        ok: false,
        errors: [
          `the scan's model could not be resolved: ${err instanceof Error ? err.message : String(err)}`,
        ],
      };
    }
  };
  // `--model`, repeated wherever an answer names the start of what it showed,
  // and the host's own flags after it.
  const modelArgv = pin !== undefined ? ["--model", pin] : [];
  const startFlags = deps.startFlags ?? [];
  const flag = (pin === undefined ? "" : modelFlag(pin)) + startFlags.map((f) => ` ${f}`).join("");
  /** The surface's verbs for a plan: its starts repeat this call's flags. */
  const PLAN_VERBS = withFlags(CLI_VERBS, flag);
  const repoField = deps.repo !== undefined ? { repo: deps.repo } : {};
  const scanning = deps.repo !== undefined ? `Repository: ${deps.repo}\n\n` : "";
  switch (cmd.verb) {
    case "preview": {
      const m = await routed(false);
      if (!m.ok) return refusal("Scan preview", m.errors);
      const r = await scan.preview({
        ...(cmd.sha ? { sha: cmd.sha } : {}),
        delta: cmd.delta,
        ...(cmd.path ? { path: cmd.path } : {}),
        ...m.model,
      });
      if (!r.ok) return refused("Scan preview", r);
      const p = r.preview;
      // Stage 0 due first: `start` starts it (the runner routes its key).
      const stage0 = p.threat_model_stage;
      const start =
        p.blockers.length > 0
          ? null
          : stage0 !== undefined
            ? // Stage 0 reads the whole repository: its start takes no --path.
              ["--key", stage0.key, "--sha", p.sha, ...modelArgv, ...startFlags]
            : [
                "--key",
                p.key,
                "--sha",
                p.sha,
                ...(p.mode === "delta" ? ["--delta"] : []),
                ...(p.path !== null ? ["--path", p.path] : []),
                ...modelArgv,
                ...startFlags,
              ];
      return emit(0, `${scanning}${renderPreview(p, PLAN_VERBS)}`, {
        ok: true,
        ...repoField,
        preview: previewDetails(p),
        start,
      });
    }
    case "threat-model-propose": {
      const m = await routed(false);
      if (!m.ok) return refusal("Threat-model proposal", m.errors);
      const r = await scan.proposeThreatModel({ ...(cmd.sha ? { sha: cmd.sha } : {}), ...m.model });
      if (!r.ok) return refusal("Threat-model proposal", r.errors);
      const p = r.preview;
      return emit(0, `${scanning}${renderThreatModelPreview(p, PLAN_VERBS, r)}`, {
        ok: true,
        ...repoField,
        // The model beside the plan's own fields, where a scan preview holds it.
        preview: { ...p, ...modelDetails(r) },
        start:
          p.blockers.length > 0
            ? null
            : ["--key", p.key, "--sha", p.sha, ...modelArgv, ...startFlags],
      });
    }
    case "start":
    case "stage2-start":
    case "threat-model-start": {
      const stage2 = cmd.verb === "stage2-start";
      const argv =
        cmd.verb === "start"
          ? [
              "start",
              "--key",
              cmd.key,
              ...(cmd.sha ? ["--sha", cmd.sha] : []),
              ...(cmd.delta ? ["--delta"] : []),
              ...(cmd.path ? ["--path", cmd.path] : []),
              ...modelArgv,
            ]
          : cmd.verb === "threat-model-start"
            ? [
                "threat-model",
                "start",
                "--key",
                cmd.key,
                ...(cmd.sha ? ["--sha", cmd.sha] : []),
                ...modelArgv,
              ]
            : [
                "stage2",
                "start",
                "--key",
                cmd.key,
                ...(cmd.rows ? ["--rows", cmd.rows.join(",")] : []),
                ...modelArgv,
              ];
      const what = stage2
        ? "Stage 2 start"
        : cmd.verb === "threat-model-start"
          ? "Threat-model start"
          : "Scan start";
      const line = (run: ScanRun): string =>
        stage2
          ? stage2StartedLine(
              run,
              scan.stage2Proposal().proposal?.runnable ?? null,
              cmd.verb === "stage2-start" && cmd.rows !== undefined,
              CLI_VERBS,
            )
          : startedLine(run, CLI_VERBS);
      if (!cmd.foreground) {
        // The driver is told of no contract. A preview under an older one hands
        // out no key of a run it cannot state, but a key shown elsewhere can
        // start one: refused here, before it spends. (An engine is refused under
        // such a contract before any verb is read.)
        if (deps.contract !== undefined && deps.contract < ENGINE_CONTRACT) {
          const noLimit = deps.noLimit?.() === true;
          const unsaid = engineContractRefusal(deps.contract, "scan", { noLimit });
          if (unsaid !== null) return refusal(what, [unsaid]);
        }
        const d = await deps.detach(argv);
        if (!d.ok) return refused(what, d);
        // The setting can change between the two readings: a driver that started
        // a run with no limit all the same is said in words, since that contract
        // promises its reader a stop.
        if (
          d.run.cap_usd === null &&
          engineContractRefusal(deps.contract, "scan", { noLimit: true }) !== null
        )
          return emit(1, `scan ${d.run.id} runs with no dollar limit: ${CLI_VERBS.stop} stops it`, {
            ok: false,
            errors: [
              `scan ${d.run.id} started and is running, with no dollar limit: contract ${deps.contract} cannot say so. ` +
                `${CLI_VERBS.stop} stops it. Update the QuickReview skills (qcr plugin update)`,
            ],
          });
        return emit(
          0,
          `${scanning}${line(d.run)}\nDriver output: ${d.log}${d.container ? `\nContainer: ${d.container}` : ""}`,
          {
            ok: true,
            ...repoField,
            run: startedDetails(d.run),
            log: d.log,
            ...(d.container ? { container: d.container } : {}),
          },
        );
      }
      // The cases run here: the route is this process's, resolved once, and
      // the key holds only when it is the one the plan was shown under.
      const m = await routed(true);
      if (!m.ok) {
        deps.onStart?.({ ok: false, errors: m.errors });
        return refusal(what, m.errors);
      }
      const r =
        cmd.verb === "start"
          ? await scan.start({
              key: cmd.key,
              ...(cmd.sha ? { sha: cmd.sha } : {}),
              delta: cmd.delta,
              ...(cmd.path ? { path: cmd.path } : {}),
              ...m.model,
            })
          : cmd.verb === "threat-model-start"
            ? await scan.startThreatModel({
                key: cmd.key,
                ...(cmd.sha ? { sha: cmd.sha } : {}),
                ...m.model,
              })
            : await scan.startStage2({
                key: cmd.key,
                ...(cmd.rows ? { rows: cmd.rows } : {}),
                ...m.model,
              });
      if (!r.ok) {
        deps.onStart?.({ ok: false, errors: r.errors, ...(r.usage ? { usage: true } : {}) });
        return refused(what, r);
      }
      deps.onStart?.({ ok: true, run: r.run, log: deps.driverLog });
      if (!json) deps.out(`${scanning}${line(r.run)}`);
      // A pending promise alone keeps no process alive: hold it open until
      // the run ends.
      const keep = setInterval(() => {}, 60_000);
      const unwatch = deps.watchStops?.(scan) ?? null;
      try {
        await scan.idle();
      } finally {
        unwatch?.();
        clearInterval(keep);
      }
      const s = scan.status();
      const complete = s.run?.display === "complete";
      // The same checkout as a detached start names (scan-result.v1 `repo`).
      return emit(complete ? 0 : 1, renderStatus(s, CLI_VERBS), {
        ok: complete,
        ...repoField,
        run: s.run ? runJson(s.run) : null,
      });
    }
    case "status": {
      let s = scan.status();
      const t0 = deps.now();
      while (cmd.wait && s.run?.display === "running") {
        if (cmd.timeout !== undefined && deps.now() - t0 >= cmd.timeout * 1000) {
          return emit(3, `${renderStatus(s, CLI_VERBS)}\nstill running after ${cmd.timeout}s`, {
            ...statusJson(s, scanVersionFor(deps.contract)),
            timed_out: true,
          });
        }
        await deps.sleep(POLL_MS);
        s = scan.status();
      }
      // A record it could not read is no run to have ended: `run` is null
      // with a problem, which is a failure, not "nothing running".
      const code = cmd.wait
        ? s.run === null
          ? s.ok
            ? 0
            : 1
          : s.run.display === "complete"
            ? 0
            : 1
        : s.ok
          ? 0
          : 1;
      return emit(code, renderStatus(s, CLI_VERBS), statusJson(s, scanVersionFor(deps.contract)));
    }
    case "stop":
      return stop(deps, emit, refusal);
    case "findings": {
      const f = findingsFilter(cmd.query as Record<string, unknown>);
      if (!f.ok) return emit(2, f.error, { ok: false, errors: [f.error] });
      const listed = listFindings(deps.findings, f.filter);
      if (!listed.ok) return refusal("Findings", [listed.error]);
      const all = listed.findings;
      const shown = all.slice(0, cmd.query.limit ?? (json ? all.length : FINDINGS_LIMIT));
      return emit(0, renderFindings(shown, all.length), {
        ok: true,
        total: all.length,
        validity: listed.validity,
        findings: shown.map(findingJson),
      });
    }
    case "matches": {
      const { question, error } = deps.findings.question();
      if (error !== null) return refusal("Match question", [error]);
      return emit(0, renderQuestion(question, CLI_VERBS), {
        ok: true,
        question: question
          ? {
              key: question.key,
              run: question.run,
              sha: question.sha,
              unreported: question.unreported.map(findingJson),
              fresh: question.fresh.map(findingJson),
            }
          : null,
      });
    }
    case "match": {
      const r = await answerMatch(
        deps.findings,
        { key: cmd.key, pairs: cmd.pairs },
        deps.afterMatch,
      );
      if (!r.ok) return refusal("Match", r.errors);
      const { tickets, lines, ...result } = r;
      return emit(0, lines.join("\n"), {
        ...result,
        tickets_closed: tickets?.closed.length ?? 0,
      });
    }
    case "suggestions": {
      const { suggestions, error } = scan.suggestions();
      if (error !== null) return refusal("Suggestions", [error]);
      const s = deps.settingsOf();
      return emit(0, renderSuggestions(suggestions, s), {
        ok: true,
        suggestions,
        stage2: s
          ? {
              lenses: stage2Lenses(s.lenses, s.scan.lenses).map((lens) => ({
                lens,
                tiers: lensTiers(s.lenses, lens, s.riskPasses ?? []),
              })),
              depth: s.scan.depth,
              deep_lenses: s.scan.deep_lenses,
              case_max_files: s.scan.case_max_files,
              case_max_lines: s.scan.case_max_lines,
              max_rows: MAX_STAGE2_ROWS,
            }
          : null,
      });
    }
    case "stage2-propose": {
      let rows: unknown = [];
      if (cmd.rows !== undefined) {
        try {
          rows = JSON.parse(readFileSync(cmd.rows === "-" ? 0 : cmd.rows, "utf8"));
        } catch (err) {
          return refusal("Stage 2 proposal", [
            `the rows (${cmd.rows}) cannot be read as JSON: ${err instanceof Error ? err.message : String(err)}`,
          ]);
        }
      }
      const m = await routed(false);
      if (!m.ok) return refusal("Stage 2 proposal", m.errors);
      const r = await scan.proposeStage2({
        rows,
        ...(cmd.budget !== undefined ? { budget_usd: cmd.budget } : {}),
        ...(cmd.sha ? { sha: cmd.sha } : {}),
        ...(cmd.deep !== undefined ? { deep: cmd.deep } : {}),
        ...(cmd.path ? { path: cmd.path } : {}),
        ...m.model,
        ...(startFlags.length > 0 ? { startFlags: flag } : {}),
      });
      if (!r.ok) return refused("Stage 2 proposal", r);
      return emit(0, renderProposal(r.proposal, PLAN_VERBS, r), {
        ok: true,
        proposal: proposalJson(r.proposal),
        // What the proposal's key was made under; absent when the surface
        // names no model.
        ...modelDetails(r),
      });
    }
    case "dismiss": {
      if (deps.triage === null) return refusal("Dismiss", ["no triage in this assembly"]);
      const dismissed: Array<Record<string, unknown>> = [];
      const errors: string[] = [];
      const lines: string[] = [];
      for (const fp of cmd.fingerprints) {
        const r = await deps.triage.dismiss({ fingerprint: fp, reason: cmd.reason });
        if (!r.ok) {
          errors.push(`${fp}: ${r.errors.join("; ")}`);
          lines.push(`✗ ${fp}: ${r.errors.join("; ")}`);
          continue;
        }
        dismissed.push({
          fingerprint: r.finding.fingerprint,
          again: r.again,
          memory:
            r.memory === "written"
              ? { written: true }
              : { written: false, problem: r.memory.problem },
        });
        lines.push(dismissedLine(r));
      }
      return emit(errors.length === 0 ? 0 : 1, lines.join("\n"), {
        ok: errors.length === 0,
        dismissed,
        errors,
      });
    }
    case "units-show":
    case "units-propose":
    case "units-adjust":
    case "units-save":
      return units(cmd, deps.units ?? null, emit, refusal, CUT_CLI_VERBS);
    case "doctor": {
      if (!deps.doctor) return refusal("Doctor", ["no doctor in this assembly"]);
      const r = await deps.doctor();
      return emit(r.ok ? 0 : 1, r.human, r.data);
    }
    case "login":
      if (json)
        return refusal("Login", ["login is interactive; run qcr scan login without --json"]);
      if (!deps.login) return refusal("Login", ["no login in this assembly"]);
      return deps.login(cmd.provider);
    case "rebuild": {
      if (!deps.rebuild) return refusal("Scan image rebuild", ["no rebuild in this assembly"]);
      const r = await deps.rebuild();
      if (!r.ok) return refusal("Scan image rebuild", r.errors);
      return emit(
        0,
        `Scan image ${r.image} built (stamp ${r.stamp}); no container was stopped or replaced. ` +
          "A companion on the same image keeps its container until `qcr companion rebuild`.",
        { ok: true, image: r.image, stamp: r.stamp },
      );
    }
  }
}

/** `qcr scan units …`: the setup belt's unit-cut tools, over the same
 * engine and rendering, worded for the CLI. */
function units(
  cmd: Extract<ScanCommand, { verb: `units-${string}` }>,
  engine: UnitCutPort | null,
  emit: Emit,
  refusal: (what: string, errors: readonly string[]) => number,
  CUT_CLI_VERBS: CutVerbs,
): number {
  if (engine === null) return refusal("Unit cut", ["no setup engine in this assembly"]);
  const readJson = (file: string): { ok: true; value: unknown } | { ok: false; error: string } => {
    try {
      return { ok: true, value: JSON.parse(readFileSync(file === "-" ? 0 : file, "utf8")) };
    } catch (err) {
      return {
        ok: false,
        error: `${file === "-" ? "stdin" : file} cannot be read as JSON: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  };
  switch (cmd.verb) {
    case "units-show": {
      const s = engine.status();
      return emit(0, renderCutStatus(s), { ok: true, status: s });
    }
    case "units-propose": {
      let input: unknown;
      if (cmd.file !== undefined) {
        const j = readJson(cmd.file);
        if (!j.ok) return refusal("Proposal", [j.error]);
        input = j.value;
      }
      const r = engine.propose(input);
      if (!r.ok) return refusal("Proposal", r.errors);
      return emit(0, renderDraft("Draft stored", r.draft, CUT_CLI_VERBS), {
        ok: true,
        draft: r.draft,
      });
    }
    case "units-adjust": {
      const j = readJson(cmd.file);
      if (!j.ok) return refusal("Adjustment", [j.error]);
      // The tool's own parameter shape, `{ops: […]}`, or the ops alone.
      const v = j.value;
      const ops =
        typeof v === "object" && v !== null && !Array.isArray(v) && "ops" in v ? v.ops : v;
      const r = engine.adjust(ops);
      if (!r.ok) return refusal("Adjustment", r.errors);
      return emit(0, renderDraft("Draft adjusted", r.draft, CUT_CLI_VERBS), {
        ok: true,
        draft: r.draft,
      });
    }
    case "units-save": {
      const r = engine.save();
      if (!r.ok) return refusal("Save", r.errors);
      return emit(0, renderCut("Unit cut saved", r.saved), { ok: true, saved: r.saved });
    }
  }
}

/** An earlier run as `status --json` lists it. Its record keeps the sum of what
 * was told; where that leaves a case out, the spend is null here, as it was
 * while the run was the current one (`runJson`). */
function summaryJson(h: ScanRunSummary): Record<string, unknown> {
  const untold = h.spend_limit === "none" && h.cost_unknown === true;
  return { ...h, ...(untold ? { spent_usd: null } : {}) };
}

/** The ledger's totals, from scan version 2 on with what its sum leaves out: no
 * figure at all where nobody told the cost of anything. Version 1 promises its
 * reader the sum. */
function ledgerJson(l: ScanStatus["ledger"], version: number): ScanLedgerJson | null {
  if (l === null || l.unpriced_cases === undefined) return l;
  const { unpriced_cases, ...totals } = l;
  return version < 2
    ? totals
    : { ...totals, cost_usd: l.cost_usd > 0 ? l.cost_usd : null, unpriced_cases };
}
type ScanLedgerJson = Omit<NonNullable<ScanStatus["ledger"]>, "cost_usd"> & {
  cost_usd: number | null;
};

function statusJson(s: ScanStatus, version: number): Record<string, unknown> {
  return {
    ok: s.ok,
    problems: s.problems,
    run: s.run ? runJson(s.run) : null,
    active: s.active,
    history: s.history.map(summaryJson),
    ledger: ledgerJson(s.ledger, version),
  };
}

/** `qcr scan stop`: the shared stop (`stopScan`), rendered. */
async function stop(
  deps: ScanVerbDeps,
  emit: Emit,
  refusal: (what: string, errors: readonly string[]) => number,
): Promise<number> {
  const r = await stopScan(deps.scan, {
    home: deps.home,
    by: "cli",
    sleep: deps.sleep,
    now: deps.now,
  });
  if (!r.ok) return refusal("Scan stop", r.errors);
  return emit(0, r.answer, { ok: true, run: r.run, answer: r.answer });
}
