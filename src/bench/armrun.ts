// What the third-party arms' runs share around their own case runners (the
// Codex CLI, OCR, OpenCode, PR-Agent, pi-review and Claude Code arms): setting
// a run dir up for a new configuration (the results outside a selection
// included, whose lister the QuickReview arm shares), the run record's
// lifecycle fields, the harness's time budget and the prepared tree's
// merge-base check. The AACR score table is report.ts's aacrScoreTableFor.

import { CASE_FILES } from "./artifacts.js";
import { existsSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { readJsonObject } from "./publication.js";
import { AuthExpiring } from "./auth.js";
import { safeId, type BenchCase, type PrefetchMeta } from "./aacr.js";
import type { ExecOptions, ExecResult } from "./exec.js";
import {
  caseWarningLines,
  dropMetricsFiles,
  scoredOtherCases,
  type CaseDiagnostics,
} from "./report.js";

// The harness's review budget lives in the leaf exec.ts: the arms read it at
// module load, and armrun sits in an import cycle (report → ocr → armrun).
export { HARNESS_TIMEOUT_MIN } from "./exec.js";

/** reviewers/codex.py `run_codex_review`: `process_timeout = timeout_minutes
 * * 60 + 60` — the budget the harness gives its CLI reviewers, which the arms
 * run in the shape of. */
export function harnessProcessTimeoutMs(timeoutMin: number): number {
  return (timeoutMin * 60 + 60) * 1000;
}

/** `dropMetricsFiles` (report.ts) with the line that says so: the metrics
 * beside rewritten or removed result files scored findings that no longer
 * exist. Returns how many went. */
export function dropStaleMetrics(
  resultsDir: string,
  log: (line: string) => void,
  who: string,
  what: string,
): number {
  const stale = dropMetricsFiles(resultsDir);
  if (stale.length)
    log(
      `${who}: ${stale.length} metrics file(s) scored the old results — removed; re-run eval to score ${what}`,
    );
  return stale.length;
}

/** The case-dir files the defect judge reads beside a case's result
 * (defects.ts `reviewForJudge`): a case no longer in the run takes them too. */
export const JUDGE_INPUT_FILES = [CASE_FILES.review, CASE_FILES.comments] as const;

export interface ArmCasePrep {
  /** Call before a case is reviewed (again): its result file is about to be
   * rewritten, so the run's metrics go — once. */
  beforeReview(): void;
  /** The cases whose earlier review was dropped for another configuration, or
   * for a summary that could not be read (those outside the selection by
   * their result file's name). */
  dropped: string[];
}

/**
 * A run dir set up for the run.json about to carry `fingerprint`: no case
 * reviewed under another configuration may stay a result of the run. Without
 * --resume every case goes; with it, every case whose recorded fingerprint
 * differs goes now, not when the loop reaches it — a stop partway
 * (AuthExpiring) must leave those cases incomplete, never scored under the new
 * label. A case with no summary of this arm (an interrupted review: its
 * result is written before its summary) is re-reviewed by the loop, so any
 * result or judge input it left goes now too — nothing unverified is scored
 * under the new label; so does a case whose summary cannot be read (no proof
 * of this run's fingerprint). The run's metrics go BEFORE the first file is
 * removed (and with the first result rewritten), so no stop can leave a score
 * of findings already gone; a resume that keeps every case keeps them.
 * The eval scores every result file in the dir under the new label, so a
 * case OUTSIDE this run's selection (an `--only` rerun) goes the same way,
 * resume or not, unless its summary shows this arm and configuration made it
 * (another fingerprint or arm, an unreadable summary, or none).
 * On resume, a case whose summary carries this fingerprint is kept only when
 * its result is readable and names no other commits than the case's
 * (`base_commit`/`head_commit`: a set may move a case's base under one id);
 * and the metrics go too when they scored another selection than this one
 * (a narrowed resume), since they are not this run's scores.
 */
export function prepareArmCases(o: {
  outDir: string;
  cases: readonly BenchCase[];
  resume: boolean;
  fingerprint: unknown;
  readSummary: (outDir: string, c: BenchCase) => { fingerprint: unknown } | null;
  log: (line: string) => void;
  /** The arm's name: the log prefix and the `arm` its case summaries carry. */
  arm: string;
  /** What changed, for the log: "a different Codex/model/effort". */
  differs: string;
}): ArmCasePrep {
  const resultsDir = join(o.outDir, "results", "all");
  let metricsDropped = false;
  const dropMetrics = (): void => {
    if (metricsDropped) return;
    metricsDropped = true;
    dropStaleMetrics(resultsDir, o.log, o.arm, "the new reviews");
  };
  const want = JSON.stringify(o.fingerprint);
  const dropped: string[] = [];
  const clear: string[][] = [];
  // A case's summary, its judge inputs and its result file, by result stem.
  const caseFiles = (stem: string): string[] => {
    const caseDir = join(o.outDir, "cases", stem);
    return [
      join(caseDir, "case-summary.json"),
      ...JUDGE_INPUT_FILES.map((f) => join(caseDir, f)),
      join(resultsDir, `${stem}.json`),
    ];
  };
  for (const c of o.cases) {
    const files = caseFiles(safeId(c.instance_id));
    if (o.resume) {
      let prior: { fingerprint: unknown } | null;
      try {
        prior = o.readSummary(o.outDir, c);
      } catch {
        // An unreadable summary is no proof of this run's fingerprint.
        prior = { fingerprint: undefined };
      }
      if (prior) {
        if (JSON.stringify(prior.fingerprint) === want) {
          const result = readJsonObject(join(resultsDir, `${safeId(c.instance_id)}.json`));
          if (result !== undefined && sameCommits(result, c)) continue;
          o.log(
            result === undefined
              ? `${o.arm}: ${c.instance_id} has no readable result despite its summary — reviewed again`
              : `${o.arm}: ${c.instance_id} has a result of other commits than the case's — reviewed again`,
          );
        } else
          o.log(`${o.arm}: ${c.instance_id} was reviewed by ${o.differs} — its result is dropped`);
        dropped.push(c.instance_id);
      } else {
        const left = files.slice(1).filter((f) => existsSync(f));
        if (!left.length) continue;
        o.log(
          `${o.arm}: ${c.instance_id} left a result without a case summary (an interrupted review) — dropped; it is reviewed again`,
        );
      }
    }
    clear.push(files);
  }
  for (const id of resultStemsOutside([resultsDir], o.cases)) {
    const summary = readJsonObject(join(o.outDir, "cases", id, "case-summary.json"));
    if (summary?.["arm"] === o.arm && JSON.stringify(summary["fingerprint"]) === want) continue;
    o.log(`${o.arm}: ${id} (not in this run) was reviewed by ${o.differs} — its result is dropped`);
    dropped.push(id);
    clear.push(caseFiles(id));
  }
  if (!o.resume || clear.length || scoredOtherCases(resultsDir, o.cases) !== null) dropMetrics();
  for (const files of clear) for (const f of files) rmSync(f, { force: true });
  return { beforeReview: dropMetrics, dropped };
}

/** Whether a result file reviewed the case's commits: each of `base_commit`
 * and `head_commit` it records is the case's own. */
function sameCommits(result: Record<string, unknown>, c: BenchCase): boolean {
  return (["base_commit", "head_commit"] as const).every(
    (k) => result[k] === undefined || result[k] === c[k],
  );
}

/** The cases outside the selection that the given results dirs hold a result
 * file for, by its name (`safeId` of the instance), sorted: what an eval over
 * the whole set would score beside the selection. Metrics files and dotfiles
 * are not results. */
export function resultStemsOutside(dirs: readonly string[], cases: readonly BenchCase[]): string[] {
  const selected = new Set(cases.map((c) => safeId(c.instance_id)));
  const stems = new Set<string>();
  for (const dir of dirs) {
    if (!existsSync(dir)) continue;
    for (const name of readdirSync(dir)) {
      if (!name.endsWith(".json") || name.startsWith("metrics_") || name.startsWith(".")) continue;
      const stem = name.slice(0, -".json".length);
      if (!selected.has(stem)) stems.add(stem);
    }
  }
  return [...stems].sort();
}

/** The run record's lifecycle fields: a resume keeps the run's start and adds
 * itself (with the fingerprint it ran under) to the resumes so far. */
export function runLifecycle(
  resume: boolean,
  previous: Record<string, unknown> | null,
  fingerprint: unknown,
): { started_at: string; resumes: unknown[] } {
  const now = new Date().toISOString();
  return {
    started_at:
      (resume && typeof previous?.["started_at"] === "string" && previous["started_at"]) || now,
    resumes: [
      ...(resume && Array.isArray(previous?.["resumes"]) ? (previous["resumes"] as unknown[]) : []),
      ...(resume && previous ? [{ at: now, fingerprint }] : []),
    ],
  };
}

/** Does the prepared tree's merge base of the case's commits match the one
 * prefetched? A mismatch is a warning on the case, never a refusal. */
export async function checkMergeBase(
  exec: (bin: string, args: string[], o?: ExecOptions) => Promise<ExecResult>,
  tree: string,
  c: BenchCase,
  meta: PrefetchMeta,
  env: NodeJS.ProcessEnv,
): Promise<{ ok: boolean; warning: string | null }> {
  const mb = await exec("git", ["-C", tree, "merge-base", c.base_commit, c.head_commit], { env });
  const ok = mb.code === 0 && mb.stdout.trim() === meta.merge_base;
  return {
    ok,
    warning: ok
      ? null
      : `merge-base(${c.base_commit.slice(0, 7)}, head) = ${mb.stdout.trim() || mb.stderr.trim().slice(0, 200)}, prefetched ${meta.merge_base.slice(0, 7)}`,
  };
}

/** The report's "Warnings (case errors)" section: every case with an error,
 * a warning or a failed merge-base check; nothing when there is none. */
export function caseWarningsSection(cases: readonly CaseDiagnostics[]): string[] {
  const lines = caseWarningLines(cases);
  return lines.length ? ["", "## Warnings (case errors)", "", ...lines] : [];
}

/** The sequential case loop the OpenCode, pi-review, PR-Agent and Claude Code
 * arms share: resume admission (a prior ok summary is kept unless `reuse`
 * refuses it), the auth refresh whose expiry stops the whole run, the prepared
 * metrics drop, the missing-prefetch record, and the review. One policy
 * change is made here, not in four loops. */
export async function runArmCases<S extends { status: string }>(o: {
  cases: readonly BenchCase[];
  resume: boolean;
  /** The arm's label in log lines ("opencode", "claude", ...). */
  arm: string;
  log: (line: string) => void;
  readPrior: (c: BenchCase) => S | null | undefined;
  /** False when a prior ok summary must be reviewed again (it logs why). */
  reuse?: (c: BenchCase, prior: S) => boolean;
  /** Re-take the refresh-disabled login before a case; throws AuthExpiring to
   * stop the run. Omitted for an arm with no bridge login. */
  syncAuth?: () => void;
  beforeReview: () => void;
  readMeta: (c: BenchCase) => PrefetchMeta;
  unprefetched: (c: BenchCase, error: string) => S;
  review: (c: BenchCase, meta: PrefetchMeta) => Promise<S>;
  /** After a review: a message ends the run early (an arm that learns its
   * login is dead from the case's own outcome). */
  stopAfter?: (s: S) => string | null;
}): Promise<{ summaries: S[]; stopped: string | null }> {
  const summaries: S[] = [];
  let stopped: string | null = null;
  for (const c of o.cases) {
    const prior = o.readPrior(c);
    // (a prior summary here carries this run's fingerprint — the others went earlier)
    if (o.resume && prior && prior.status === "ok") {
      if (o.reuse === undefined || o.reuse(c, prior)) {
        o.log(`${o.arm}: ${c.instance_id} already done — skipped (--resume)`);
        summaries.push(prior);
        continue;
      }
    }
    try {
      o.syncAuth?.();
    } catch (err) {
      if (!(err instanceof AuthExpiring)) throw err;
      stopped = err.message;
      o.log(`${o.arm}: STOPPED — ${err.message}`);
      break;
    }
    o.beforeReview();
    let meta: PrefetchMeta;
    try {
      meta = o.readMeta(c);
    } catch (err) {
      const error = String(err instanceof Error ? err.message : err);
      o.log(error);
      summaries.push(o.unprefetched(c, error));
      continue;
    }
    const s = await o.review(c, meta);
    summaries.push(s);
    const stop = o.stopAfter?.(s) ?? null;
    if (stop !== null) {
      stopped = stop;
      o.log(stop);
      break;
    }
  }
  return { summaries, stopped };
}
