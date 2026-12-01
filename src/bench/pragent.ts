// The PR-Agent arm of the AACR-Bench harness (`bench.sh --arm pragent`).
//
// PR-Agent (qodo-ai/pr-agent, MIT; pip `pr-agent`, pinned in the Dockerfile's
// `pragent` stage) is the open-source PR reviewer Qodo ships as a GitHub App.
// The AACR harness has no runner for it, so this module is one, built in the
// shape of the other third-party arms (opencode.ts, pireview.ts): one case at
// a time, the case's tree prepared exactly as for every arm, the model through
// the loopback Codex bridge, a result file the harness's OCR reader and the
// defect judge read unchanged.
//
// WHAT RUNS. On a new GitHub PR the app runs its default `pr_commands`
// (servers/utils.py `_STANDARD_PR_COMMANDS`): /describe, /review, /improve, in
// that order — and so does this arm. /describe yields no findings, but on
// GitHub its output REPLACES the PR body (AI summary + the author's original
// description, `add_original_user_description`), and that body is what the
// following /review and /improve read as the PR's description; so it runs
// first and its published body is handed to the other two. The findings are
// /review's (the "PR Reviewer Guide": up to `num_max_findings` = 3 key issues,
// each with a file and a line range, plus a security-concerns verdict) and
// /improve's (code suggestions, each with a file and a line range, scored by
// its self-reflection pass). All three run through PR-Agent's own CLI
// (`python -m pr_agent.cli --pr_url <target> describe|review|improve`)
// on its documented LOCAL git provider — HEAD is the change, the diff is HEAD
// against merge-base(HEAD, <target>), i.e. `git diff base...head`, with full
// base/head file contents for its context extension — driven by
// bench/aacr/pragent_driver.py, which swaps in `bench-local` (the local
// provider plus what the GitHub provider would give it: the PR's title and
// description, AGENTS.md repo context, and the findings as JSON rather than
// only Markdown). No GitHub access exists or is needed.
//
// THE MODEL. `gpt-6.1-sol` through the ChatGPT login,
// via bench/aacr/codex_bridge.py (non-streaming Chat Completions → the Codex
// Responses backend), which forces the model and the effort and holds the only
// credential (the refresh-disabled copy src/bench/auth.ts writes). PR-Agent is
// configured the way it documents an OpenAI-compatible endpoint (LiteLLM
// `openai/gpt-6.1-sol`, `openai.api_base` = the bridge, a dummy key) and keeps
// its defaults, `reasoning_effort = "medium"` included — which is the effort
// the bridge forces.
//
// OUTPUT → FINDINGS. Every /review key issue and every /improve suggestion with
// a file and a valid line range becomes one comment (path, start/end line,
// text); anything unlocated — a key issue without lines, a suggestion whose
// range PR-Agent could not resolve, a security concern — lives in the review
// body (`cases/<id>/review.md`, PR-Agent's own /review comment plus the
// unlocated suggestions), which the defect judge reads as the body, like the
// other arms'. PR-Agent carries no blocker/nit tags, so only the `all` variant
// exists for this arm.

import { bridgeApiBase } from "./values.js";
import { integerOrNull as lineOf } from "./values.js";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { publishText, readJsonObject } from "./publication.js";
import { safeId, type BenchCase, type CaseSet, type PrefetchMeta } from "./aacr.js";
import {
  aacrScoreTable,
  checkMergeBase,
  dropOtherConfigurations,
  HARNESS_TIMEOUT_MIN,
  harnessProcessTimeoutMs,
  prepareArmCases,
  runLifecycle,
} from "./armrun.js";
import { authFingerprint, AuthExpiring, benchAuthMode, syncBenchAuth } from "./auth.js";
import { piUsageFromInclusive } from "./cost.js";
import { GIT_ISOLATION_ENV, run } from "./exec.js";
import { bridgeCall, bridgeDelta, type BridgeStats, type BridgeUsage } from "./ocr.js";
import type { OcrShapedComment } from "./opencode.js";
import { datasetLine, kTokens, reportPreamble, roundMetrics } from "./report.js";
import { prepareTree } from "./runner.js";

/** The harness's CLI-runner budget (reviewers/codex.py: 30 min + 60 s), per
 * PR-Agent command. The model is not a default of this arm: it is what the
 * bridge's /health says it serves (`PragentReviewRun.model`). */
export const PRAGENT_DEFAULTS = { timeoutMin: HARNESS_TIMEOUT_MIN } as const;

/** PR-Agent's commands, in the order the GitHub App runs them on a new PR
 * (`pr_commands`). /describe produces no findings; its published description
 * becomes the PR body the other two read, as on GitHub. */
export const PRAGENT_COMMANDS = ["describe", "review", "improve"] as const;
export type PragentCommand = (typeof PRAGENT_COMMANDS)[number];

export function pragentProcessTimeoutMs(timeoutMin: number): number {
  return harnessProcessTimeoutMs(timeoutMin);
}

/** Where the target branch of the local provider points: the PR's base commit,
 * under the PR's base branch name when git accepts it. */
export const FALLBACK_TARGET_BRANCH = "pragent-base";

export function pragentDriverArgv(o: {
  driver: string;
  tree: string;
  targetBranch: string;
  out: string;
  command: PragentCommand;
  model: string;
  bridgeUrl: string;
  titleFile: string | null;
  bodyFile: string | null;
}): string[] {
  return [
    o.driver,
    "--tree",
    o.tree,
    "--target-branch",
    o.targetBranch,
    "--out",
    o.out,
    "--command",
    o.command,
    "--model",
    o.model,
    "--api-base",
    bridgeApiBase(o.bridgeUrl),
    ...(o.titleFile === null && o.bodyFile === null
      ? ["--no-pr-text"]
      : [
          ...(o.titleFile !== null ? ["--title-file", o.titleFile] : []),
          ...(o.bodyFile !== null ? ["--body-file", o.bodyFile] : []),
        ]),
  ];
}

/** The environment PR-Agent runs with: a fresh HOME per case, LiteLLM's model
 * price map from its bundled copy (it would otherwise fetch it from GitHub at
 * import), every outbound HTTP(S) request not to the loopback sent to a dead
 * proxy (PR-Agent, LiteLLM and httpx honour the proxy variables — the bridge on
 * 127.0.0.1 is the one endpoint it can reach), git without system/global
 * config. No token: the credential stays in the bridge. */
export function pragentEnv(o: { path: string; home: string; tmpDir: string }): NodeJS.ProcessEnv {
  const dead = "http://127.0.0.1:9";
  return {
    PATH: o.path,
    HOME: o.home,
    TMPDIR: o.tmpDir,
    LANG: "C.UTF-8",
    PYTHONDONTWRITEBYTECODE: "1",
    PYTHONUNBUFFERED: "1",
    LOG_LEVEL: "INFO",
    LITELLM_LOCAL_MODEL_COST_MAP: "True",
    LITELLM_TELEMETRY: "False",
    HTTP_PROXY: dead,
    HTTPS_PROXY: dead,
    ALL_PROXY: dead,
    http_proxy: dead,
    https_proxy: dead,
    all_proxy: dead,
    NO_PROXY: "127.0.0.1,localhost",
    no_proxy: "127.0.0.1,localhost",
    ...GIT_ISOLATION_ENV,
  };
}

// ---- what PR-Agent wrote --------------------------------------------------------

/** One command's capture (pragent_driver.py `<command>.json`). */
export interface PragentCapture {
  command?: string;
  exit?: unknown;
  error?: string;
  seconds?: number;
  pr_title?: string;
  pr_text?: string;
  reasoning_effort?: unknown;
  max_model_tokens?: unknown;
  repo_pyproject_section?: string | null;
  diff_files?: string[];
  structured_review?: { review?: Record<string, unknown>; usage?: Record<string, unknown> };
  published_description?: { title?: string | null; body?: string };
  /** PR-Agent's fully resolved settings after the command ran (the driver's dump). */
  effective?: Record<string, unknown>;
  suggestions?: Array<Record<string, unknown>>;
  comments?: string[];
}

export function readCapture(path: string): PragentCapture | null {
  if (!existsSync(path)) return null;
  try {
    return (readJsonObject(path) as PragentCapture | undefined) ?? null;
  } catch {
    return null;
  }
}

function str(v: unknown): string {
  return typeof v === "string" ? v.trim() : typeof v === "number" ? String(v) : "";
}

/** A path as the scorer reads it: repo-relative, no `./`; a git `a/`/`b/` prefix is
 * dropped only when `diffFiles` holds the stripped path and not the prefixed one. */
export function normalizePath(p: string, diffFiles: string[] = []): string {
  let s = p.trim().replace(/^\.\//, "");
  if (/^[ab]\//.test(s) && !diffFiles.includes(s) && diffFiles.includes(s.slice(2))) s = s.slice(2);
  return s;
}

/** A located range: both ends positive and in order (a single line ends where
 * it starts). Anything else is unlocated. */
function range(start: unknown, end: unknown): { start: number; end: number } | null {
  const a = lineOf(start);
  const b = lineOf(end) ?? a;
  if (a === null || b === null || a < 1 || b < a) return null;
  return { start: a, end: b };
}

export interface PragentFinding {
  source: "review" | "improve";
  path: string;
  start_line: number | null;
  end_line: number | null;
  content: string;
  label?: string;
  score?: number;
}

/** /review's key issues: `issue_header` + `issue_content` at relevant_file:start-end. */
export function reviewFindings(cap: PragentCapture | null): PragentFinding[] {
  const issues = cap?.structured_review?.review?.["key_issues_to_review"];
  if (!Array.isArray(issues)) return [];
  const out: PragentFinding[] = [];
  for (const raw of issues) {
    if (typeof raw !== "object" || raw === null) continue;
    const r = raw as Record<string, unknown>;
    const header = str(r["issue_header"]);
    const content = str(r["issue_content"]);
    const text = [header, content].filter(Boolean).join("\n");
    if (!text) continue;
    const at = range(r["start_line"], r["end_line"]);
    const path = normalizePath(str(r["relevant_file"]), cap?.diff_files);
    out.push({
      source: "review",
      path,
      start_line: path && at ? at.start : null,
      end_line: path && at ? at.end : null,
      content: text,
      ...(header ? { label: header } : {}),
    });
  }
  return out;
}

/** /improve's suggestions as PR-Agent published them (the rendered list the
 * local provider writes to improve.md): its one-line summary, the suggestion,
 * and the replacement code it proposes, at relevant_file:start-end. */
export function improveFindings(cap: PragentCapture | null): PragentFinding[] {
  const out: PragentFinding[] = [];
  for (const s of cap?.suggestions ?? []) {
    const o = (s["original_suggestion"] ?? {}) as Record<string, unknown>;
    const summary = str(o["one_sentence_summary"]);
    const content = str(o["suggestion_content"]);
    const improved =
      typeof o["improved_code"] === "string" ? o["improved_code"].replace(/\s+$/, "") : "";
    const label = str(o["label"]);
    const score = typeof o["score"] === "number" ? o["score"] : lineOf(o["score"]);
    const text =
      [summary, content].filter(Boolean).join("\n") +
      (improved ? `\n\nSuggested code:\n\`\`\`\n${improved}\n\`\`\`` : "");
    if (!text.trim()) continue;
    const path = normalizePath(str(s["relevant_file"] ?? o["relevant_file"]), cap?.diff_files);
    const at = range(s["relevant_lines_start"], s["relevant_lines_end"]);
    out.push({
      source: "improve",
      path,
      start_line: path && at ? at.start : null,
      end_line: path && at ? at.end : null,
      content: text.trim(),
      ...(label ? { label } : {}),
      ...(score !== null ? { score } : {}),
    });
  }
  return out;
}

/** The scored comments (located findings, in the OCR reader's shape) and the
 * findings that go to the review body. */
export function splitFindings(findings: PragentFinding[]): {
  comments: OcrShapedComment[];
  unlocated: PragentFinding[];
} {
  const comments: OcrShapedComment[] = [];
  const unlocated: PragentFinding[] = [];
  for (const f of findings) {
    if (f.path && f.start_line !== null) {
      comments.push({
        path: f.path,
        start_line: f.start_line,
        end_line: f.end_line,
        content: f.content,
        ...(f.label ? { severity: f.label } : {}),
      });
    } else unlocated.push(f);
  }
  return { comments, unlocated };
}

/** The review body the defect judge reads: PR-Agent's own /review comment (the
 * "PR Reviewer Guide" it would post — security concerns included), then any
 * unlocated finding under its own heading. */
export function reviewBody(review: PragentCapture | null, unlocated: PragentFinding[]): string {
  const parts: string[] = [];
  const posted = (review?.comments ?? []).filter((c) => c.trim());
  if (posted.length) parts.push(posted.at(-1)!.trim());
  if (unlocated.length) {
    parts.push(
      "## Findings without a line range\n\n" +
        unlocated
          .map(
            (f) =>
              `- **${f.source}**${f.path ? ` \`${f.path}\`` : ""}: ${f.content.replace(/\n/g, "\n  ")}`,
          )
          .join("\n"),
    );
  }
  return parts.join("\n\n");
}

export type CommandStatus = "ok" | "failed" | "timeout" | "not-run";

/** The warning for a command that did not end ok: PR-Agent's own last comment
 * when it captured one, else the tail of stderr and the command log's name. */
export function commandFailureWarning(
  command: PragentCommand,
  status: CommandStatus,
  cap: PragentCapture | null,
  stderr: string,
): string {
  const said = cap?.comments?.at(-1);
  if (said) return `${command}: ${status} — PR-Agent said: ${said.slice(0, 300)}`;
  const tail = stderr.trim().replaceAll("\n", " ").slice(-300);
  return `${command}: ${status}${tail ? ` — stderr: ${tail}` : ""} (see pragent-${command}.log)`;
}

/** One command's outcome. PR-Agent exits 0 even when the model call failed (it
 * publishes "Failed to review PR" instead), so success is what it PRODUCED:
 * /review a structured review; /improve its published suggestions list — EMPTY
 * included: with no suggestions it publishes an empty artifact (the local
 * provider's "No code suggestions found for the PR.") — or an explicit "no
 * suggestions" comment. */
export function commandStatus(
  command: PragentCommand,
  r: { code: number; timedOut: boolean } | null,
  cap: PragentCapture | null,
): CommandStatus {
  if (!r) return "not-run";
  if (r.timedOut) return "timeout";
  if (r.code !== 0 || !cap || cap.error) return "failed";
  if (command === "describe")
    return typeof cap.published_description?.body === "string" ? "ok" : "failed";
  if (command === "review") return cap.structured_review?.review ? "ok" : "failed";
  if (Array.isArray(cap.suggestions)) return "ok";
  return (cap.comments ?? []).some((c) => /no (code )?suggestions/i.test(c)) ? "ok" : "failed";
}

// ---- one case ------------------------------------------------------------------------

export type PragentStatus = "ok" | "failed" | "timeout";

export interface PragentFingerprint {
  qcr_commit: string;
  pragent_version: string;
  model: string;
  effort: string;
  /** The bridge's text verbosity (its /health); null when it reports none. */
  verbosity: string | null;
  pr_text: boolean;
  /** Present only on the API-key route (src/bench/auth.ts authFingerprint). */
  auth?: "api-key";
  timeout_min: number;
}

/** What one case was reviewed from, beyond the run's fingerprint. */
export interface PragentInputs {
  base_commit: string;
  head_commit: string;
  /** sha256 of the PR title and body handed to PR-Agent; null when none was. */
  pr_text_sha256: string | null;
}

/** A case's inputs: its commits and, with the PR-text switch on, the
 * prefetched title and body PR-Agent is handed (pragentDriverArgv's files). */
export function pragentInputs(
  c: BenchCase,
  meta: Pick<PrefetchMeta, "title" | "body">,
  prText: boolean,
): PragentInputs {
  const handed = prText && (meta.title !== null || meta.body !== null);
  return {
    base_commit: c.base_commit,
    head_commit: c.head_commit,
    pr_text_sha256: handed
      ? createHash("sha256")
          .update(JSON.stringify([meta.title, meta.body]))
          .digest("hex")
      : null,
  };
}

export interface PragentCaseSummary {
  instance_id: string;
  arm: "pragent";
  status: PragentStatus;
  error?: string;
  fingerprint: PragentFingerprint;
  /** What the case was reviewed from; `--resume` skips an ok case only while
   * the case, as selected now, has the same. */
  inputs?: PragentInputs;
  /** The model the bridge served — what compare.py / cost.ts price the tokens as. */
  model: string;
  commands: Record<PragentCommand, { status: CommandStatus; exit: number | null; seconds: number }>;
  duration_seconds: number;
  /** Comments the scorer reads from the result file. */
  comments: number;
  review_findings: number;
  improve_findings: number;
  unlocated: number;
  target_branch: string | null;
  pr_text: string | null;
  /** /review and /improve read /describe's published body (as on GitHub). */
  described: boolean;
  bridge: BridgeUsage | null;
  /** Bridge tokens in the shape the defect judge's cost line reads. */
  usage: { input: number; output: number; cacheRead: number } | null;
  merge_base_ok: boolean;
  warnings: string[];
}

export interface PragentRunnerOptions {
  root: string;
  store: string;
  outDir: string;
  python: string;
  driver: string;
  bridgeUrl: string;
  model: string;
  timeoutMin: number;
  prText: boolean;
  fingerprint: PragentFingerprint;
  keepTree?: boolean;
  log?: (line: string) => void;
  fetchImpl?: typeof fetch;
  runImpl?: typeof run;
}

function emptySummary(c: BenchCase, fingerprint: PragentFingerprint): PragentCaseSummary {
  const none = { status: "not-run" as CommandStatus, exit: null, seconds: 0 };
  return {
    instance_id: c.instance_id,
    arm: "pragent",
    status: "failed",
    fingerprint,
    model: fingerprint.model,
    commands: { describe: { ...none }, review: { ...none }, improve: { ...none } },
    duration_seconds: 0,
    comments: 0,
    review_findings: 0,
    improve_findings: 0,
    unlocated: 0,
    target_branch: null,
    pr_text: null,
    described: false,
    bridge: null,
    usage: null,
    merge_base_ok: false,
    warnings: [],
  };
}

/** The result file: the harness CLI-runner shape, reviewer "pragent", with
 * PR-Agent's structured output as `review_output`, plus `review.comments` in
 * the OCR reader's shape (what `eval` and the defect judge read). */
export function pragentResultPayload(a: {
  c: BenchCase;
  model: string;
  startedAt: string;
  durationSeconds: number;
  review: PragentCapture | null;
  improve: PragentCapture | null;
  comments: OcrShapedComment[];
  bridge: BridgeUsage | null;
  bench: Record<string, unknown>;
}): Record<string, unknown> {
  const b = a.bridge;
  return {
    instance_id: a.c.instance_id,
    repo: a.c.repo,
    base_commit: a.c.base_commit,
    head_commit: a.c.head_commit,
    reviewer: "pragent",
    model: a.model,
    started_at: a.startedAt,
    duration_seconds: Math.round(a.durationSeconds * 100) / 100,
    review_output: {
      review: a.review?.structured_review?.review ?? null,
      code_suggestions: a.improve?.suggestions ?? null,
    },
    token_usage: {
      input_tokens: b?.input_tokens ?? 0,
      cached_input_tokens: b?.cached_tokens ?? 0,
      output_tokens: b?.output_tokens ?? 0,
      reasoning_output_tokens: b?.reasoning_tokens ?? 0,
      total_tokens: (b?.input_tokens ?? 0) + (b?.output_tokens ?? 0),
    },
    review: { comments: a.comments },
    bench: a.bench,
  };
}

function writeResult(outDir: string, c: BenchCase, payload: Record<string, unknown>): void {
  const dir = join(outDir, "results", "all");
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, `${safeId(c.instance_id)}.json`),
    JSON.stringify(payload, null, 2) + "\n",
  );
}

/** What an attempt keeps of PR-Agent's own output in the case dir: its
 * captures and rendered markdown (archived name ← the driver's file). */
const ARCHIVED_CAPTURES = [
  ["pragent-describe.json", "describe.json"],
  ["pragent-description.md", "description.md"],
  ["pragent-review.json", "review.json"],
  ["pragent-improve.json", "improve.json"],
  ["pragent-review.md", "review.md"],
  ["pragent-improve.md", "improve.md"],
] as const;

/** Every file an attempt writes into the case dir from PR-Agent's run — its
 * captures, the argv and each command's log. An attempt starts by removing
 * them, so a file this attempt did not produce is never an earlier one's
 * read as this one's. */
function clearAttemptFiles(caseDir: string): void {
  for (const name of [
    ...ARCHIVED_CAPTURES.map(([archived]) => archived),
    "pragent-argv.json",
    ...PRAGENT_COMMANDS.map((command) => `pragent-${command}.log`),
  ])
    rmSync(join(caseDir, name), { force: true });
}

export function readPragentSummary(outDir: string, c: BenchCase): PragentCaseSummary | null {
  const p = join(outDir, "cases", safeId(c.instance_id), "case-summary.json");
  if (!existsSync(p)) return null;
  const s = JSON.parse(readFileSync(p, "utf8")) as Partial<PragentCaseSummary>;
  return s.arm === "pragent" ? (s as PragentCaseSummary) : null;
}

/** Review one case with PR-Agent (/describe, /review, /improve) and write its result
 * file. Never throws for a case that fails — a failure is a recorded outcome
 * with whatever PR-Agent did produce. */
export async function reviewCasePragent(
  c: BenchCase,
  meta: PrefetchMeta,
  o: PragentRunnerOptions,
): Promise<PragentCaseSummary> {
  const log = o.log ?? (() => {});
  const exec = o.runImpl ?? run;
  const safe = safeId(c.instance_id);
  const caseDir = join(o.outDir, "cases", safe);
  const tree = join(o.root, "wt", safe);
  const scratch = join(o.root, "wt", `${safe}.pragent`);
  const home = join(scratch, "home");
  const tmpDir = join(scratch, "tmp");
  const out = join(scratch, "out");
  mkdirSync(caseDir, { recursive: true });
  clearAttemptFiles(caseDir);
  const startedAt = new Date().toISOString();
  const started = Date.now();
  const summary = emptySummary(c, o.fingerprint);
  summary.inputs = pragentInputs(c, meta, o.prText);
  const caps: Record<PragentCommand, PragentCapture | null> = {
    describe: null,
    review: null,
    improve: null,
  };
  try {
    await prepareTree(join(o.store, safe), tree, meta);
    rmSync(scratch, { recursive: true, force: true });
    for (const d of [home, tmpDir, out]) mkdirSync(d, { recursive: true });
    const env = pragentEnv({
      path: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
      home,
      tmpDir,
    });
    const git = (...args: string[]) => exec("git", ["-C", tree, ...args], { env });
    const mb = await checkMergeBase(exec, tree, c, meta, env);
    summary.merge_base_ok = mb.ok;
    if (mb.warning) summary.warnings.push(mb.warning);
    // The local provider's target: a LOCAL branch at the PR's base commit,
    // named like the PR's base branch when git takes the name.
    let target = meta.base_ref;
    if ((await git("branch", "--no-track", target, c.base_commit)).code !== 0) {
      target = FALLBACK_TARGET_BRANCH;
      const b = await git("branch", "--no-track", target, c.base_commit);
      if (b.code !== 0) throw new Error(`git branch ${target}: ${b.stderr.trim().slice(0, 300)}`);
    }
    summary.target_branch = target;
    let titleFile: string | null = null;
    let bodyFile: string | null = null;
    if (o.prText) {
      if (meta.title !== null) writeFileSync((titleFile = join(scratch, "title.txt")), meta.title);
      if (meta.body !== null) writeFileSync((bodyFile = join(scratch, "body.txt")), meta.body);
      if (meta.title === null && meta.body === null)
        summary.warnings.push(
          "the PR's title and body were not prefetched — PR-Agent got the local provider's",
        );
    }
    await bridgeCall(o, "/label", { label: c.instance_id });
    const before = (await bridgeCall(o, "/stats")) as BridgeStats | null;
    log(
      `pragent: ${c.instance_id} — ${meta.diff.files} files, ${c.base_commit.slice(0, 7)}...${c.head_commit.slice(0, 7)} (target ${target})`,
    );
    const argvs: Record<string, string[]> = {};
    const describedFile = join(scratch, "body-described.txt");
    for (const command of PRAGENT_COMMANDS) {
      const argv = pragentDriverArgv({
        driver: o.driver,
        tree,
        targetBranch: target,
        out,
        command,
        model: o.model,
        bridgeUrl: o.bridgeUrl,
        titleFile,
        bodyFile: command !== "describe" && summary.described ? describedFile : bodyFile,
      });
      argvs[command] = [o.python, ...argv];
      const t0 = Date.now();
      const r = await exec(o.python, argv, {
        cwd: tree,
        env,
        timeoutMs: pragentProcessTimeoutMs(o.timeoutMin),
      });
      writeFileSync(
        join(caseDir, `pragent-${command}.log`),
        `${r.stdout}\n--- stderr ---\n${r.stderr}`,
      );
      caps[command] = readCapture(join(out, `${command}.json`));
      const st = commandStatus(command, r, caps[command]);
      summary.commands[command] = {
        status: st,
        exit: r.code,
        seconds: Math.round((Date.now() - t0) / 1000),
      };
      if (caps[command]?.error) summary.warnings.push(`${command}: ${caps[command].error}`);
      const described = caps[command]?.published_description?.body;
      if (command === "describe" && st === "ok" && typeof described === "string") {
        // On GitHub /describe rewrites the PR body; the next commands read it.
        writeFileSync(describedFile, described);
        summary.described = true;
      }
      if (st !== "ok")
        summary.warnings.push(commandFailureWarning(command, st, caps[command], r.stderr));
    }
    writeFileSync(join(caseDir, "pragent-argv.json"), JSON.stringify(argvs, null, 2) + "\n");
    const after = (await bridgeCall(o, "/stats")) as BridgeStats | null;
    await bridgeCall(o, "/label", { label: "" });
    summary.bridge = bridgeDelta(before, after);
    summary.pr_text = caps.review?.pr_text ?? null;
    if (caps.review?.repo_pyproject_section)
      summary.warnings.push(
        `the repo's pyproject.toml has a [${caps.review.repo_pyproject_section}] section (PR-Agent loads it; the bench's settings override it)`,
      );
    const statuses = PRAGENT_COMMANDS.map((k) => summary.commands[k].status);
    summary.status = statuses.every((s) => s === "ok")
      ? "ok"
      : statuses.includes("timeout")
        ? "timeout"
        : "failed";
    if (summary.status !== "ok") summary.error = summary.warnings.join(" | ").slice(0, 1500);
    for (const [name, file] of ARCHIVED_CAPTURES)
      if (existsSync(join(out, file)))
        writeFileSync(join(caseDir, name), readFileSync(join(out, file)));
  } catch (err) {
    summary.status = "failed";
    summary.error = String(err instanceof Error ? err.message : err).slice(0, 2000);
    log(`pragent: ${c.instance_id} FAILED — ${summary.error}`);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
    if (!o.keepTree) rmSync(tree, { recursive: true, force: true });
  }
  summary.duration_seconds = Math.round((Date.now() - started) / 1000);
  const b = summary.bridge;
  summary.usage = b ? piUsageFromInclusive(b.input_tokens, b.cached_tokens, b.output_tokens) : null;
  const review = reviewFindings(caps.review);
  const improve = improveFindings(caps.improve);
  const { comments, unlocated } = splitFindings([...review, ...improve]);
  summary.review_findings = review.length;
  summary.improve_findings = improve.length;
  summary.unlocated = unlocated.length;
  summary.comments = comments.length;
  const body = reviewBody(caps.review, unlocated);
  // The judge reads review.md as this attempt's body: an attempt with none
  // removes the one an earlier attempt left.
  if (body) writeFileSync(join(caseDir, "review.md"), body + "\n");
  else rmSync(join(caseDir, "review.md"), { force: true });
  writeResult(
    o.outDir,
    c,
    pragentResultPayload({
      c,
      model: o.model,
      startedAt,
      durationSeconds: (Date.now() - started) / 1000,
      review: caps.review,
      improve: caps.improve,
      comments,
      bridge: b,
      bench: { status: summary.status, bridge: b, fingerprint: o.fingerprint, unlocated },
    }),
  );
  // The summary is the case's completion mark (`--resume` skips an ok one),
  // so it is written after the result file it vouches for.
  writeFileSync(join(caseDir, "case-summary.json"), JSON.stringify(summary, null, 2) + "\n");
  log(
    `pragent: ${c.instance_id} ${summary.status} — ${summary.comments} comment(s) (review ${review.length}, improve ${improve.length}, unlocated ${unlocated.length}), ${summary.duration_seconds}s` +
      (b
        ? `, ${b.requests} model call(s) (${b.errors} failed), ${b.input_tokens} in/${b.output_tokens} out`
        : ""),
  );
  return summary;
}

/** A case with no prefetched store: failed WITH an empty result file, so its
 * references count against recall instead of vanishing from both denominators. */
export function unprefetchedPragentCase(
  outDir: string,
  c: BenchCase,
  fingerprint: PragentFingerprint,
  error: string,
): PragentCaseSummary {
  const summary = { ...emptySummary(c, fingerprint), error };
  const caseDir = join(outDir, "cases", safeId(c.instance_id));
  mkdirSync(caseDir, { recursive: true });
  rmSync(join(caseDir, "review.md"), { force: true });
  clearAttemptFiles(caseDir);
  writeResult(
    outDir,
    c,
    pragentResultPayload({
      c,
      model: fingerprint.model,
      startedAt: new Date().toISOString(),
      durationSeconds: 0,
      review: null,
      improve: null,
      comments: [],
      bridge: null,
      bench: { status: "failed", bridge: null, fingerprint, error },
    }),
  );
  writeFileSync(join(caseDir, "case-summary.json"), JSON.stringify(summary, null, 2) + "\n");
  return summary;
}

// ---- the whole run (cli `pragent-review`) --------------------------------------------

export interface PragentReviewRun {
  set: CaseSet;
  cases: BenchCase[];
  outDir: string;
  root: string;
  store: string;
  authSrc: string;
  agentDir: string;
  python: string;
  driver: string;
  pragentVersion: string;
  bridgeUrl: string;
  /** From the bridge's /health — what the model IS, never a flag. */
  model: string;
  effort: string;
  verbosity: string | null;
  timeoutMin: number;
  prText: boolean;
  qcrCommit: string;
  resume: boolean;
  keepTree: boolean;
  readMeta: (c: BenchCase) => PrefetchMeta;
  log: (line: string) => void;
  fetchImpl?: typeof fetch;
  runImpl?: typeof run;
}

/** Does an ok case's review stand for the case as selected now — the same
 * commits, the same PR text handed over? A summary that records no inputs,
 * or PR text that cannot be read now, proves nothing. */
function reviewedSameInputs(
  prior: PragentCaseSummary,
  c: BenchCase,
  r: Pick<PragentReviewRun, "prText" | "readMeta">,
): boolean {
  const had = prior.inputs;
  if (!had) return false;
  let meta: Pick<PrefetchMeta, "title" | "body">;
  try {
    meta = r.prText ? r.readMeta(c) : { title: null, body: null };
  } catch {
    return false;
  }
  const now = pragentInputs(c, meta, r.prText);
  return (
    had.base_commit === now.base_commit &&
    had.head_commit === now.head_commit &&
    had.pr_text_sha256 === now.pr_text_sha256
  );
}

/** Every case, ONE AT A TIME (as the harness runs its CLI reviewers; the login
 * is shared). Returns the process exit code. */
export async function runPragentReview(r: PragentReviewRun): Promise<number> {
  const fingerprint: PragentFingerprint = {
    qcr_commit: r.qcrCommit,
    pragent_version: r.pragentVersion,
    model: r.model,
    effort: r.effort,
    verbosity: r.verbosity,
    pr_text: r.prText,
    timeout_min: r.timeoutMin,
    ...authFingerprint(),
  };
  mkdirSync(r.outDir, { recursive: true });
  const runFile = join(r.outDir, "run.json");
  const previous = readJsonObject(runFile) ?? null;
  // run.json is about to carry THIS configuration: a case reviewed under
  // another goes now (not when the loop reaches it), its judge inputs with
  // it, so a stop partway can never leave it scored under this run's label.
  // The run's metrics go before the first result changes; a resume that
  // skips every case keeps them.
  const prep = prepareArmCases({
    outDir: r.outDir,
    cases: r.cases,
    resume: r.resume,
    fingerprint,
    readSummary: readPragentSummary,
    log: r.log,
    arm: "pragent",
    differs: "a different PR-Agent/model/verbosity/flags",
  });
  // The eval scores every result in the dir under this label, the cases
  // outside this run's selection included.
  dropOtherConfigurations({
    outDir: r.outDir,
    cases: r.cases,
    fingerprint,
    log: r.log,
    arm: "pragent",
    differs: "a different PR-Agent/model/verbosity/flags",
  });
  const runRecord = {
    reviewer: "pragent",
    set: r.set.name,
    dataset: r.set.dataset,
    pragent_version: r.pragentVersion,
    model: r.model,
    effort: r.effort,
    verbosity: r.verbosity,
    pr_text: r.prText,
    ...authFingerprint(),
    endpoint:
      benchAuthMode() === "api-key"
        ? "the public OpenAI API (API key) via the loopback bridge (bench/aacr/codex_bridge.py)"
        : "ChatGPT Codex backend via the loopback bridge (bench/aacr/codex_bridge.py)",
    command:
      "git branch <base_ref> <base>; (in the tree at <head>) python pragent_driver.py --command describe|review|improve → python -m pr_agent.cli --pr_url <base_ref> describe|review|improve (local git provider; /describe's published body is the description /review and /improve read)",
    commands: [...PRAGENT_COMMANDS],
    flags: { timeout_min: r.timeoutMin },
    qcr_commit: r.qcrCommit,
    cases: r.cases.map((c) => c.instance_id),
    ...runLifecycle(r.resume, previous, fingerprint),
    finished_at: null as string | null,
  };
  publishText(runFile, JSON.stringify(runRecord, null, 2) + "\n");
  const summaries: PragentCaseSummary[] = [];
  let stopped: string | null = null;
  for (const c of r.cases) {
    const prior = readPragentSummary(r.outDir, c);
    if (r.resume && prior && prior.status === "ok") {
      if (reviewedSameInputs(prior, c, r)) {
        r.log(`pragent: ${c.instance_id} already done — skipped (--resume)`);
        summaries.push(prior);
        continue;
      }
      r.log(
        `pragent: ${c.instance_id} was reviewed from another base/head commit or PR text (or records none) — reviewed again`,
      );
    }
    try {
      // The bridge reads this refresh-disabled copy on every call.
      syncBenchAuth({
        srcDir: r.authSrc,
        dstDir: r.agentDir,
        root: r.root,
        needMs: PRAGENT_COMMANDS.length * pragentProcessTimeoutMs(r.timeoutMin) + 5 * 60_000,
      });
    } catch (err) {
      if (!(err instanceof AuthExpiring)) throw err;
      stopped = err.message;
      r.log(`pragent: STOPPED — ${err.message}`);
      break;
    }
    // This case's result is about to be rewritten.
    prep.beforeReview();
    let meta: PrefetchMeta;
    try {
      meta = r.readMeta(c);
    } catch (err) {
      const error = String(err instanceof Error ? err.message : err);
      r.log(error);
      summaries.push(unprefetchedPragentCase(r.outDir, c, fingerprint, error));
      continue;
    }
    summaries.push(
      await reviewCasePragent(c, meta, {
        root: r.root,
        store: r.store,
        outDir: r.outDir,
        python: r.python,
        driver: r.driver,
        bridgeUrl: r.bridgeUrl,
        model: r.model,
        timeoutMin: r.timeoutMin,
        prText: r.prText,
        fingerprint,
        keepTree: r.keepTree,
        log: r.log,
        ...(r.fetchImpl ? { fetchImpl: r.fetchImpl } : {}),
        ...(r.runImpl ? { runImpl: r.runImpl } : {}),
      }),
    );
  }
  runRecord.finished_at = new Date().toISOString();
  publishText(runFile, JSON.stringify(runRecord, null, 2) + "\n");
  const ok = summaries.filter((s) => s.status === "ok").length;
  r.log(
    `pragent: ${ok}/${r.cases.length} reviewed — results in ${join(r.outDir, "results", "all")}`,
  );
  if (stopped !== null) r.log(`pragent: run stopped early — ${stopped}`);
  return ok === r.cases.length ? 0 : 1;
}

// ---- the report ----------------------------------------------------------------------

/** The PR-Agent arm's report: the harness's numbers, then per case what each
 * command did and what it cost at the bridge. */
export function renderPragentReport(set: CaseSet, outDir: string, cases: BenchCase[]): string {
  const L: string[] = [];
  const runPath = join(outDir, "run.json");
  const run = (existsSync(runPath) ? JSON.parse(readFileSync(runPath, "utf8")) : {}) as Record<
    string,
    unknown
  >;
  const judgeFile = join(outDir, "judge.txt");
  const judge = existsSync(judgeFile)
    ? readFileSync(judgeFile, "utf8").trim().split("\n")
    : ["not run"];
  const k = kTokens;
  L.push(`# AACR-Bench run — ${set.name} — PR-Agent`);
  L.push("");
  L.push(reportPreamble(set));
  L.push("");
  L.push(datasetLine(set, cases));
  L.push(
    `- Reviewer: PR-Agent ${String(run["pragent_version"] ?? "?")} — its CLI \`describe\`, \`review\`, \`improve\` (the GitHub App's default pr_commands) on the local git provider (base...head), PR title/description ${run["pr_text"] === false ? "withheld (--no-pr-text)" : "as the GitHub provider supplies them"}, PR-Agent's default configuration; timeout ${String((run["flags"] as Record<string, unknown> | undefined)?.["timeout_min"] ?? "?")} min (+60 s) per command`,
  );
  L.push(
    `- Model: \`${String(run["model"] ?? "?")}\`, reasoning effort \`${String(run["effort"] ?? "?")}\` — ${typeof run["endpoint"] === "string" ? run["endpoint"] : "ChatGPT Codex backend via the loopback bridge (bench/aacr/codex_bridge.py)"}, Chat Completions`,
  );
  L.push(`- Judge: ${judge[0] ?? ""}`);
  for (const w of judge.slice(1)) L.push(`  ${w}`);
  L.push("");
  L.push("## Scores (the AACR harness, OCR reader)");
  L.push("");
  L.push(...aacrScoreTable(roundMetrics(join(outDir, "results", "all")), cases.length));
  L.push("");
  L.push("## Per case");
  L.push("");
  L.push(
    "| Case | Lang | Refs | Status | Comments | /describe | /review (issues) | /improve (suggestions) | Unlocated | Minutes | Model calls (failed) | Tokens in (cached) / out (reasoning) |",
  );
  L.push("|---|---|---|---|---|---|---|---|---|---|---|---|");
  const warned: Array<{ c: BenchCase; s: PragentCaseSummary }> = [];
  for (const c of cases) {
    const s = readPragentSummary(outDir, c);
    if (!s) {
      L.push(`| ${c.instance_id} | ${c.language} | ${c.references} | not run | | | | | | | | |`);
      continue;
    }
    if (s.warnings.length || s.error || !s.merge_base_ok) warned.push({ c, s });
    const b = s.bridge;
    L.push(
      `| ${c.instance_id} | ${c.language} | ${c.references} | ${s.status} | ${s.comments} | ${s.commands.describe?.status ?? "?"} | ${s.commands.review.status} (${s.review_findings}) | ${s.commands.improve.status} (${s.improve_findings}) | ${s.unlocated} | ${(s.duration_seconds / 60).toFixed(1)} | ${b ? `${b.requests} (${b.errors})` : "?"} | ${b ? `${k(b.input_tokens)} (${k(b.cached_tokens)}) / ${k(b.output_tokens)} (${k(b.reasoning_tokens)})` : "?"} |`,
    );
  }
  if (warned.length) {
    L.push("");
    L.push("## Warnings (case errors)");
    L.push("");
    for (const { c, s } of warned) {
      if (!s.merge_base_ok && s.status !== "failed")
        L.push(`- \`${c.instance_id}\`: merge-base check failed — see case-summary.json`);
      for (const w of s.warnings)
        L.push(`- \`${c.instance_id}\`: ${w.replaceAll("\n", " ").slice(0, 400)}`);
      if (s.error && !s.warnings.includes(s.error))
        L.push(`- \`${c.instance_id}\`: ${s.error.replaceAll("\n", " ").slice(0, 400)}`);
    }
  }
  L.push("");
  L.push(
    "Reading the numbers: PR-Agent's findings carry no blocker/nit tags, so only the `all` variant exists for this arm. Comments are /review's key issues (at most 3 per PR by PR-Agent's default) and /improve's suggestions; unlocated findings and the security verdict are in each case's review.md, which the defect judge reads as the review body.",
  );
  L.push("");
  return L.join("\n");
}
