// qcr — the operator CLI. Read-only against state/ (status.json + state.db)
// except where a subcommand says otherwise. Nothing here attaches to a tmux
// session: a PR is read with `live` / `open pr`, entered with `takeover` /
// `debug-round` (whose own lines say how to attach to their pi).
import {
  readFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import { takeHandoffToken } from "@quickchatai/pi-quickreview/src/ghcred.js";
import { isEntryModule } from "./entrymodule.js";
import { runRefusingConfig } from "./configrefusal.js";
import {
  liveConfigPath,
  loadConfig,
  sandboxRoot,
  withProfileOverlays,
  type Config,
  type TuiConfig,
} from "./config.js";
import { daemonLoadLine } from "./eventloop.js";
import { parseSchemaFlag, SETUP_SCHEMA_VERBS } from "./schemaflag.js";
import {
  ManifestUnreadable,
  parseManifestText,
  summarizeManifest,
  type DuplicateEntry,
  type ManifestSummary,
} from "./archive/manifest.js";
import { archiveStatusLine, fmtBytes } from "./archive/status.js";
import { modelRouteLine } from "./ipc/routereport.js";
import { memoryStatusLine } from "./memory/health.js";
import {
  cancelCauseLabel,
  parseExecutedPasses,
  roundUsage,
  spendIsUnknown,
  StateStore,
  tallyCancellations,
  type CancellationTally,
  type RoundRow,
  type RoundSpendFields,
  type StatusSnapshot,
} from "./state.js";
import {
  cancellationSummaryLine,
  computeMetrics,
  computeTimeline,
  readOps,
  renderMetrics,
  renderTimeline,
} from "./metrics.js";
import { CommandDrainSender, drainPayload, droppedDeliveriesNote } from "./tui/deploy-drain.js";
import { opsDay, zoneDayBounds } from "./eod.js";
import {
  locateConfig,
  locateKeysFile,
  locateSecrets,
  migrateConfig,
  migrateProfiles,
  migrateReport,
  profileMigrateReport,
  profileSearchDirs,
  migrateSecrets,
  operatorDir,
  operatorStateDir,
  repointComposeConfig,
  repointComposeSecrets,
  composeConfigRepointReport,
  composeRepointReport,
  secretsMigrateReport,
  stateHome,
  strandedCheckoutConfig,
  strandedCheckoutProfiles,
  strandedLegacySecrets,
  type InstallEnv,
} from "./install.js";
import { sanitizeText } from "./tui/paint.js";
import { operatorCommandWriteScript, outcomeUnknownLine } from "./tui/unwedge.js";
import { shellQuote, transportOf } from "./tui/remote.js";
import { debugSession } from "./debuground.js";
import { takeoverSession } from "./takeover.js";
import { MutationGate } from "@quickchatai/pi-quickreview/src/gate.js";
import { foldTier } from "@quickchatai/pi-quickreview/src/types.js";
import { spendText } from "@quickchatai/pi-quickreview/src/pricing.js";
import {
  botAccountLogin,
  isPersonMode,
  type GithubIdentity,
} from "@quickchatai/pi-quickreview/src/identity.js";
import { recordHumanReviewComments } from "./capture.js";
import type { GitHubAdapter } from "./github.js";
import type { OutcomeCapture } from "./outcomes.js";
import type { Learner, MineReport } from "./learner/learner.js";
import type { CurationStatus } from "./learner/status.js";
import { remoteSandboxRoot, resolveLayout } from "./tui/layout.js";
import type { RouteFacts } from "./tui/route.js";
import type { SshRunner } from "./tui/remote.js";

export { drainPayload } from "./tui/deploy-drain.js";

/** Where the operator verbs keep the state database (src/homes.ts
 * `operatorStateDir`): the daemon home for a package-manager install, the
 * checkout's or the image's `state/` otherwise. */
function stateDir(): string {
  return operatorStateDir(sandboxRoot());
}

/** The config a verb that reaches the daemon over `[tui]` runs on: `[tui]`
 * routed as `qcr tui` routes it (src/tui/route.ts `routedConfig`). */
async function operatorConfig(
  cfg: Config,
  facts?: RouteFacts,
  say?: (line: string) => void,
): Promise<Config> {
  const { routedConfig } = await import("./tui/route.js");
  return routedConfig(cfg, facts, say);
}

function openStore(): StateStore {
  return new StateStore(join(stateDir(), "state.db"));
}

export const OUTCOMES_USAGE =
  "usage: qcr outcomes [--days <n>] [--capture] [--read-github] [--json]";

/** `qcr outcomes` flags. An unknown token is refused, so a
 * mistyped `--capture` cannot quietly print a stale table. */
export function parseOutcomesArgs(rest: readonly string[]): {
  days: number;
  capture: boolean;
  readGithub: boolean;
} {
  let days = 30;
  let capture = false;
  let readGithub = false;
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a === "--capture") capture = true;
    else if (a === "--read-github") readGithub = true;
    else if (a === "--days") {
      const n = Number(rest[++i]);
      if (!Number.isInteger(n) || n <= 0) throw new Error(OUTCOMES_USAGE);
      days = n;
    } else throw new Error(OUTCOMES_USAGE);
  }
  if (readGithub && !capture) throw new Error(`${OUTCOMES_USAGE} (--read-github needs --capture)`);
  return { days, capture, readGithub };
}

/**
 * The gate behind every read-only CLI command that opens the adapter
 * (`qcr outcomes --read-github`, `why --json`'s enrichment, `backfill`,
 * `history digest`, `regression`): it can only RECORD. Dry-run, so every
 * ordinary kind is written to `dryrunDir` and never executed; and an executor
 * that refuses, so even the one class the gate runs in dry-run
 * (`APP_SELF_CONFIG_KINDS`) cannot reach GitHub. The reads the command makes
 * go direct, as every adapter read does; nothing can write.
 */
export function recordOnlyGate(dryrunDir: string, command = "qcr outcomes"): MutationGate {
  const gate = new MutationGate(true, dryrunDir, async () => {
    throw new Error(`${command} performs no mutations`);
  });
  // The gate's loud line (app-self-config attempts) on stdout.
  gate.setLog((msg, extra) => console.log(`[quickreviewd] ${msg}`, extra ?? ""));
  return gate;
}

/**
 * The `--capture` half of `qcr outcomes`: every PR with a posted finding
 * recorded since `since`, oldest number first — with `read`, ONE read of its
 * inline comments first for the link facts (a failed read is reported and the
 * PR is captured from what the state database holds) — then captured.
 * Returns the PRs captured.
 */
export async function captureOutcomesWindow(opts: {
  store: StateStore;
  outcomes: Pick<OutcomeCapture, "observeBotComments" | "capturePr">;
  since: string;
  /** `[github]`'s identity: whose comments in the read are a human's, kept
   * like the sweep keeps them (`recordHumanReviewComments`). */
  identity: GithubIdentity;
  read?: Pick<GitHubAdapter, "listReviewCommentsFull">;
  write?: (line: string) => void;
}): Promise<number[]> {
  const write = opts.write ?? ((line: string) => process.stderr.write(`${line}\n`));
  const prs = (
    opts.store.db
      .prepare(
        "SELECT DISTINCT pr FROM round_findings WHERE disposition = 'posted' AND recorded_at >= ? ORDER BY pr",
      )
      .all(opts.since) as Array<{ pr: number }>
  ).map((r) => r.pr);
  for (const pr of prs) {
    if (opts.read) {
      try {
        const comments = await opts.read.listReviewCommentsFull(pr);
        // The humans' replies ride the same read: one the comment record
        // lacks is kept, so the capture below reads it as evidence.
        recordHumanReviewComments(opts.store, pr, comments, opts.identity, "backfill");
        opts.outcomes.observeBotComments(pr, comments);
      } catch (err) {
        write(`outcomes #${pr}: could not read its comments: ${String(err)}`);
      }
    }
    const r = await opts.outcomes.capturePr(pr);
    write(
      `outcomes #${pr}: ${r.posted} posted, ${r.linked} comment(s) linked, ${r.unmatched} unmatched, ${r.changed} fate(s) changed`,
    );
  }
  return prs;
}

/**
 * `qcr outcomes`: what became of the findings posted in the last
 * `--days` (default 30) — the fate table per lens, how many posted findings
 * are linked to their comment, and the whole-review signals per review.
 * `--capture` first re-captures every PR with a posted finding in the window
 * from state.db and the base clone's git (the daemon does this on its own for
 * open and just-closed PRs; this reaches the older ones). `--read-github` adds
 * ONE read per such PR — its inline comments, for the link facts — through a
 * gate that can only record (`recordOnlyGate`). Nothing is ever written to
 * GitHub.
 */
export async function cmdOutcomes(rest: string[], json: boolean): Promise<number> {
  const { days, capture, readGithub } = parseOutcomesArgs(rest);
  const cfg = loadConfig();
  const { OutcomeCapture, renderOutcomeSummary } = await import("./outcomes.js");
  const { WorktreeManager } = await import("./worktrees.js");
  const { githubCloneDir } = await import("./config.js");
  const root = sandboxRoot();
  const worktrees = new WorktreeManager({
    root,
    repo: cfg.github.repo,
    cloneDir: githubCloneDir(cfg.github),
  });
  const store = openStore();
  try {
    const outcomes = new OutcomeCapture({
      store,
      botLogin: cfg.github.bot_login,
      personMode: isPersonMode(cfg.github),
      ...(existsSync(worktrees.basePath) ? { git: worktrees } : {}),
    });
    const since = new Date(Date.now() - days * 86_400_000).toISOString();
    if (capture) {
      let read: GitHubAdapter | undefined;
      if (readGithub) {
        const { githubCredential } = await import("@quickchatai/pi-quickreview/src/githubAuth.js");
        const { GitHubAdapter } = await import("./github.js");
        read = new GitHubAdapter(
          cfg,
          githubCredential(cfg.github),
          recordOnlyGate(join(stateDir(), "dryrun")),
        );
      }
      await captureOutcomesWindow({
        store,
        outcomes,
        since,
        identity: cfg.github,
        ...(read ? { read } : {}),
      });
    }
    const summary = outcomes.summary(since);
    console.log(json ? JSON.stringify(summary) : renderOutcomeSummary(summary));
    return 0;
  } finally {
    store.close();
  }
}

export const LESSONS_USAGE =
  "usage: qcr lessons [mine] [--json] | qcr lessons shadow-report [--days <n>] [--json] | " +
  "qcr lessons off|on | qcr lessons suppress|unsuppress <experiences/<file>.md | viking://… URI>";

/** The subcommands of `qcr lessons` beyond the table: the shadow report, and the
 * operator's kill switch (written into the root-sealed commands/operator/). */
export type LessonsSubcommand =
  | { kind: "shadow-report"; days: number }
  | { kind: "switch"; command: "lessons-off" | "lessons-on" }
  | { kind: "switch"; command: "suppress-lesson" | "unsuppress-lesson"; target: string };

/** `qcr lessons shadow-report|off|on|suppress|unsuppress …`, or null when
 * `rest` is the candidates table (`[mine]`). An unknown flag or a missing target is
 * refused. */
export function parseLessonsSubcommand(rest: readonly string[]): LessonsSubcommand | null {
  const [head, ...tail] = rest;
  switch (head) {
    case "shadow-report": {
      let days = 14;
      for (let i = 0; i < tail.length; i++) {
        if (tail[i] === "--days") {
          const n = Number(tail[i + 1]);
          if (!Number.isInteger(n) || n < 1 || n > 365) throw new Error(LESSONS_USAGE);
          days = n;
          i += 1;
        } else throw new Error(LESSONS_USAGE);
      }
      return { kind: "shadow-report", days };
    }
    case "off":
    case "on":
      if (tail.length > 0) throw new Error(LESSONS_USAGE);
      return { kind: "switch", command: head === "off" ? "lessons-off" : "lessons-on" };
    case "suppress":
    case "unsuppress":
      if (tail.length !== 1 || !tail[0]) throw new Error(LESSONS_USAGE);
      return {
        kind: "switch",
        command: head === "suppress" ? "suppress-lesson" : "unsuppress-lesson",
        target: tail[0],
      };
    default:
      return null;
  }
}

/** `qcr lessons` arguments: `mine` or nothing. An unknown token
 * is refused, so a mistyped `mine` cannot quietly print yesterday's table. */
export function parseLessonsArgs(rest: readonly string[]): { mine: boolean } {
  if (rest.length === 0) return { mine: false };
  if (rest.length === 1 && rest[0] === "mine") return { mine: true };
  throw new Error(LESSONS_USAGE);
}

/** What `qcr lessons` prints: the mine's report (with `mine`), the undecided
 * candidates per class, and the latest EOD curation. */
export function renderLessons(opts: {
  report: MineReport | null;
  clusters: ReturnType<Learner["clusters"]>;
  status: CurationStatus;
}): string {
  const out: string[] = [];
  const r = opts.report;
  if (r) {
    const by = Object.entries(r.added_by_source)
      .filter(([, v]) => (v ?? 0) > 0)
      .map(([k, v]) => `${k} ${v}`)
      .join(", ");
    out.push(`mined: ${r.added} new candidate${r.added === 1 ? "" : "s"}${by ? ` (${by})` : ""}`);
    if (r.recall)
      out.push(
        `post-merge recall: ${r.recall.scanned} merged PR(s) read, ${r.recall.unknown} unknown`,
      );
    else out.push("post-merge recall: not read (no base clone)");
    if (r.digest)
      out.push(
        `digest backfill: ${r.digest.added} added from ${r.digest.files} digest(s) (${r.digest.absent} absent, ${r.digest.unreadable} unreadable)`,
      );
    const f = r.fates;
    if (f.revised + f.withdrawn + f.reinstated > 0)
      out.push(
        `fate candidates re-read: ${f.revised} revised, ${f.withdrawn} withdrawn, ${f.reinstated} reinstated`,
      );
    if ((r.relinked ?? 0) > 0)
      out.push(`feedback candidates re-linked to their finding: ${r.relinked}`);
    for (const e of r.errors) out.push(`source error: ${oneLine(e)}`);
    out.push("");
  }
  out.push(
    opts.clusters.length === 0
      ? "No undecided lesson candidates."
      : "Undecided lesson candidates by class (offered / waiting for a packet / events in the recurrence window):",
  );
  for (const c of opts.clusters)
    out.push(
      `  ${c.class.padEnd(32)} ${c.polarity.padEnd(10)} ${String(c.open).padStart(4)} ${String(c.queued).padStart(4)} ${String(c.recurrence).padStart(5)}`,
    );
  const s = opts.status;
  out.push(
    "",
    s.day === null
      ? "EOD curation: no outcomes packet yet."
      : `EOD curation ${s.day}: ${s.state.replace("_", " ")} — ${s.offered} offered, ${s.adopted} adopted, ${s.declined} declined, ${s.verifying} verifying, ${s.not_persisted} not persisted, ${s.expired_today} expired${
          (s.unresolved ?? []).length > 0
            ? `\nunresolved: ${(s.unresolved ?? []).map((u) => `${u.day} ${u.state.replace("_", " ")} (${u.count})`).join("; ")}`
            : ""
        }`,
    s.balance
      ? `lessons in force: look-for:dont-raise ${s.balance.look_for}:${s.balance.dont_raise}${s.balance.ratio === null ? "" : ` (${s.balance.ratio.toFixed(2)})`} as of ${s.balance.as_of}`
      : "lessons in force: the daemon reads memory for the balance — see `qcr status`",
  );
  return out.join("\n");
}

/**
 * `qcr lessons [mine]`: the learner's candidates per class and
 * the latest EOD curation, from the state database. `mine` first runs the
 * miner on the operator's word — the same deterministic mine the daemon runs
 * before every EOD sweep (state.db, and read-only git in the base clone when
 * there is one). It reads no memory and writes none.
 */
export async function cmdLessons(rest: string[], json: boolean): Promise<number> {
  const sub = parseLessonsSubcommand(rest);
  if (sub?.kind === "shadow-report") return cmdShadowReport(sub.days, json);
  if (sub?.kind === "switch") return cmdLessonSwitch(sub);
  const { mine } = parseLessonsArgs(rest);
  const cfg = loadConfig();
  const { Learner, learnerKnobsOf } = await import("./learner/learner.js");
  const { WorktreeManager } = await import("./worktrees.js");
  const { githubCloneDir } = await import("./config.js");
  const root = sandboxRoot();
  const worktrees = new WorktreeManager({
    root,
    repo: cfg.github.repo,
    cloneDir: githubCloneDir(cfg.github),
  });
  const store = openStore();
  try {
    const learner = new Learner({
      store,
      root,
      eodTime: cfg.eod.time,
      timeZone: cfg.eod.timezone,
      // The bot ACCOUNT ("" in person mode, where the person's words are a human's).
      botLogin: botAccountLogin(cfg.github),
      baseBranch: cfg.github.base_branch,
      config: learnerKnobsOf(cfg.memory),
      ...(existsSync(worktrees.basePath) ? { git: worktrees } : {}),
    });
    const report = mine ? await learner.mine() : null;
    const clusters = learner.clusters();
    const status = learner.status();
    console.log(
      json
        ? JSON.stringify({ report, clusters, status })
        : renderLessons({ report, clusters, status }),
    );
    return report && report.errors.length > 0 ? 1 : 0;
  } finally {
    store.close();
  }
}

/**
 * `qcr lessons shadow-report [--days N]`: the lesson shadow
 * ledger joined with what humans did — in total, per lesson and per lens, the
 * findings a delivered dont-raise lesson would have touched that humans then
 * FIXED (harm), refuted or set aside (help), or not yet, each split by match
 * tier (`class`, the lesson's class matched too — the would-demote tier,
 * what the validator's license reaches; `lens`, lens and path alone —
 * evidence only); and the look-for lessons whose class later showed a
 * human-raised miss. state.db only (opening it migrates a ledger without
 * match tiers once).
 */
async function cmdShadowReport(days: number, json: boolean): Promise<number> {
  const cfg = loadConfig();
  const { LessonLedger } = await import("./lessonledger.js");
  const { lessonSelectorRuns, renderShadowReport, shadowReport } =
    await import("./lessonshadow.js");
  const store = openStore();
  try {
    const report = shadowReport(new LessonLedger(store), {
      days,
      mode: cfg.memory.delivery,
      selecting: lessonSelectorRuns(cfg),
    });
    console.log(json ? JSON.stringify(report) : renderShadowReport(report));
    return 0;
  } finally {
    store.close();
  }
}

/**
 * `qcr lessons off|on|suppress|unsuppress`: the operator's kill
 * switch, written as root into the sealed commands/operator/ (the drain's
 * channel) and confirmed by the daemon's own result file.
 */
async function cmdLessonSwitch(
  sub: Extract<LessonsSubcommand, { kind: "switch" }>,
): Promise<number> {
  const cfg = await operatorConfig(loadConfig());
  const { runnerFor } = await import("./tui/remote.js");
  const { LessonSwitchSender, lessonSwitchReport, lessonUriOf } =
    await import("./tui/lessonswitch.js");
  const cmd: import("./tui/lessonswitch.js").LessonSwitchCommand =
    "target" in sub
      ? { command: sub.command, uri: lessonUriOf(sub.target, cfg.openviking.user) }
      : { command: sub.command };
  await resolveLayout(cfg.tui, runnerFor(cfg.tui));
  console.log(
    `${cmd.command}${"uri" in cmd ? ` ${cmd.uri}` : ""} → ${cfg.tui.ssh_host}:${remoteSandboxRoot(cfg.tui)}/commands/operator/`,
  );
  const res = await new LessonSwitchSender(cfg.tui, runnerFor(cfg.tui)).send(cmd);
  if (!res.ok && res.unknown) {
    console.log(`? ${outcomeUnknownLine(res.reason ?? "no daemon result")}`);
    console.log(
      "  the command may have run, or may still — it is idempotent: send it again to read the daemon's answer",
    );
    return 1;
  }
  if (!res.ok) {
    console.log(`✖ refused: ${res.reason ?? "no reason given"}`);
    if (res.issuer === "session")
      console.log(
        "  the daemon found commands/operator/ UNSEALED (writable by its own uid), so it served the file as a session's — check the directory is root-owned 0755 in the container",
      );
    return 1;
  }
  const report = lessonSwitchReport(res);
  for (const line of report.lines) console.log(line);
  return report.code;
}

/** Foreign free text (a PR title, a session's pause reason) headed for the
 * operator's terminal: one line, no C0/C1 control bytes — the board's
 * sanitizeText does the same, so an ESC/CSI in a title cannot drive the
 * terminal. */
function oneLine(s: string): string {
  return s.replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ").trim();
}

/** A session-written ledger (the archived copy) headed for the operator's
 * terminal: its lines kept, its control bytes gone — the board's LEDGER
 * section reads it the same way. */
export function archivedLedgerText(raw: string): string {
  return sanitizeText(raw);
}

export function renderStatus(snapshot: StatusSnapshot): string {
  const lines: string[] = [];
  const mode = snapshot.dry_run ? "DRY-RUN" : "LIVE";
  lines.push(`quickreview — ${mode} — snapshot ${snapshot.written_at}`);
  if (snapshot.run_host?.warning) lines.push(`WARNING: ${oneLine(snapshot.run_host.warning)}`);
  if (snapshot.digest_headline) lines.push(`digest: ${oneLine(snapshot.digest_headline)}`);
  lines.push(
    // The sum with the rounds it could not count; a snapshot from an older
    // daemon carries no count, and the sum is then said as it is.
    `rounds running: ${snapshot.running_rounds}   total spend: ${spendText(snapshot.total_spend_usd, snapshot.total_unknown_spend_rounds)}`,
  );
  // Whether reviewer memory works, every time — an absent block
  // (older daemon) and an unmeasured one say so, never "healthy".
  lines.push(oneLine(memoryStatusLine(snapshot.memory, new Date(snapshot.written_at))));
  // The daemon's own event loop and the container's CPU
  // throttling, every time — an absent block (older daemon) and an unmeasured
  // one say so, never "ok".
  lines.push(oneLine(daemonLoadLine(snapshot.daemon)));
  // The closed-PR archiver, every time — an absent block (older
  // daemon) says so, and a backlog nobody planned yet is UNKNOWN, never 0.
  lines.push(oneLine(archiveStatusLine(snapshot.archive)));
  // The model reviews run on, every time, as the newest worker reported it.
  // No report yet, a daemon that reports none and a block this build cannot
  // read all say `unknown`: the config's pin is not shown in its place, since
  // a pin is not where a round ran.
  lines.push(oneLine(modelRouteLine(snapshot.model_route)));
  if (snapshot.draining) {
    lines.push(
      `DRAINING${snapshot.draining_since ? ` since ${snapshot.draining_since}` : ""} — ${drainHolderLine(snapshot)} — ` +
        `webhook deliveries dropped: ${snapshot.drained_deliveries ?? 0}; ` +
        `deploy when rounds running hits 0 (${drainLiftLine(snapshot)})`,
    );
  }
  lines.push("");
  if (snapshot.prs.length === 0) {
    lines.push("no tracked PRs");
  } else {
    lines.push("PR     state             stale  head        title");
    for (const pr of snapshot.prs) {
      lines.push(
        `#${String(pr.number).padEnd(5)} ${pr.state.padEnd(17)} ${(pr.stale_recheck ? "yes" : "-").padEnd(6)} ${pr.head_sha.slice(0, 10).padEnd(11)} ${oneLine(pr.title).slice(0, 60)}`,
      );
    }
    // Every held PR says who holds it and when the hold lapses.
    const held = snapshot.prs.filter((pr) => pr.paused);
    if (held.length > 0) {
      lines.push("");
      for (const pr of held) {
        const hold = pr.pause;
        const who = hold
          ? hold.issuer === "operator"
            ? "paused by the operator until resumed"
            : `paused by a session${hold.expires_at ? `, lapses ${hold.expires_at}` : ""}`
          : "paused (holder unknown — older daemon)";
        // The reason is a SESSION's free text headed for a terminal.
        const reason = hold?.reason ? oneLine(hold.reason) : undefined;
        lines.push(`#${pr.number} ${who}${reason ? ` — ${reason}` : ""}`);
      }
    }
    // Every PR that owes review work after a FAILED_LOUD incident says so,
    // and what lifts it: its automatic retry's time, or the operator's u.
    const failed = snapshot.prs.filter((pr) => pr.review_failure);
    if (failed.length > 0) {
      lines.push("");
      for (const pr of failed) {
        const f = pr.review_failure!;
        const exit =
          f.next_action === "retry_wait" && f.next_retry_at
            ? `automatic retry at ${f.next_retry_at} (u retries now)`
            : "operator u required";
        lines.push(
          `#${pr.number} FAILED_LOUD ${oneLine(f.stage)} — ${exit} — ${oneLine(f.detail).slice(0, 120)}`,
        );
      }
    }
  }
  return lines.join("\n");
}

function drainHolderLine(snapshot: StatusSnapshot): string {
  if (snapshot.draining_by === undefined) return "holder unknown (older daemon)";
  if (snapshot.draining_by === "operator") {
    if (snapshot.draining_hold === true) return "HELD by the operator (hold: no boot lifts it)";
    return snapshot.draining_until
      ? `held by the operator, lapses ${snapshot.draining_until}`
      : "held by the operator until lifted";
  }
  return `held by a SESSION, lapses ${snapshot.draining_until ?? "(no expiry recorded)"}`;
}

/** What lifts the drain that stands. A snapshot with no hold marker comes from
 * a daemon that does not report holds: whether its boot lifts it is unknown. */
function drainLiftLine(snapshot: StatusSnapshot): string {
  if (snapshot.draining_reason && snapshot.draining_until && snapshot.draining_hold !== true)
    return `lifts itself at ${snapshot.draining_until} and retries; qcr drain off to lift now`;
  if (snapshot.draining_hold === true || snapshot.draining_reason)
    return "only qcr drain off lifts it — no boot does";
  if (snapshot.draining_hold === undefined)
    return "hold not reported (older daemon); qcr drain off lifts it, a healthy boot may";
  return "auto-lifts on the next boot's first healthy reconcile; qcr drain off to lift now";
}

function cmdStatus(): void {
  const path = join(stateDir(), "status.json");
  if (!existsSync(path)) {
    console.log("no status.json yet — is the daemon running?");
    return;
  }
  console.log(renderStatus(JSON.parse(readFileSync(path, "utf8")) as StatusSnapshot));
}

/** `qcr spend`, as its two lines: all time, and `today` — the calendar day
 * `today` in `timeZone` (`[ops] timezone`; UTC unless named), said with its
 * zone. A sum is pi's list prices over the rounds that have one; the rounds
 * that recorded tokens and no price are said beside it, never inside it as $0. */
export function spendLines(store: StateStore, today: string, timeZone = "UTC"): string[] {
  // est_usd is the one spend field; expired rounds count (`roundUsage`).
  const todayRounds = opsDayRows(store, today, timeZone).rounds;
  const day = roundUsage(todayRounds);
  const totals = store.db
    .prepare(
      "SELECT COALESCE(SUM(tokens_in), 0) AS tin, COALESCE(SUM(tokens_out), 0) AS tout FROM rounds",
    )
    .get() as { tin: number; tout: number };
  return [
    `total spend: ${spendText(store.totalSpend(), store.totalUnknownSpendRounds(), "at list prices")} — ${totals.tin} in / ${totals.tout} out tokens`,
    `today (${today}, ${timeZone}): ${spendText(day.spend_usd, day.unknown_spend_rounds)} across ${todayRounds.length} rounds — ${day.tokens_in} in / ${day.tokens_out} out tokens`,
  ];
}

function cmdSpend(): void {
  const timeZone = loadConfig().ops.timezone;
  const store = openStore();
  try {
    for (const line of spendLines(store, opsDay(timeZone), timeZone)) console.log(line);
  } finally {
    store.close();
  }
}

/** One round's spend as `qcr today` says it: its price, `unknown` when it
 * recorded tokens and no price, `—` when it was never measured. */
export function roundSpendWord(r: RoundSpendFields): string {
  if (r.est_usd !== null) return `$${r.est_usd.toFixed(2)}`;
  return spendIsUnknown(r) ? "unknown" : "—";
}

/** `qcr today`: the operations day (`[ops] timezone`), named with its zone. */
function cmdToday(timeZone: string): void {
  const store = openStore();
  try {
    const today = opsDay(timeZone);
    const { rounds, events } = opsDayRows(store, today, timeZone);
    console.log(`rounds on ${today} (${timeZone}): ${rounds.length}`);
    for (const r of rounds) {
      const tokens =
        r.tokens_in !== null || r.tokens_out !== null
          ? ` tok=${r.tokens_in ?? 0}/${r.tokens_out ?? 0}`
          : "";
      // A cancelled round says why inline — its status alone does not.
      const why = r.status === "cancelled" ? ` cause=${cancelCauseLabel(r.cancel_cause)}` : "";
      console.log(
        `#${r.pr} round ${r.round_no} (${r.round_type}) [${r.status}]${why} verdict=${r.verdict ?? "—"} spend=${roundSpendWord(r)}${tokens} lenses=${r.lenses}`,
      );
    }
    console.log(todayCancellationLine(tallyCancellations(rounds)));
    console.log(`events: ${events.length}`);
    for (const e of events.slice(-40)) console.log(`  ${e.ts} ${e.kind}${e.pr ? ` #${e.pr}` : ""}`);
  } finally {
    store.close();
  }
}

// ---- machine-readable payloads (the TUI's detail-on-demand surface) -------

export interface WhyPayload {
  pr: number;
  known: boolean;
  state?: string;
  title?: string;
  head_sha?: string;
  author?: string;
  trigger_ts?: string | null;
  stale_recheck?: boolean;
  updated_at?: string;
  /** The known sum over the PR's rounds. */
  spend_usd: number;
  /** How many of its rounds recorded tokens and no price: the sum counts none
   * of them. Absent in a payload from an older `qcr`, where it is unknown,
   * not zero. */
  unknown_spend_rounds?: number;
  rounds: Array<{
    round_no: number;
    round_type: string;
    status: string;
    verdict: string | null;
    started_at: string;
    deadline_at?: string;
    finished_at: string | null;
    spend_usd: number | null;
    est_usd?: number | null;
    tokens_in?: number | null;
    tokens_out?: number | null;
    lenses: string;
    validate_tier?: string | null;
    executed_passes?: unknown[] | null;
    summary?: string | null;
    cancel_cause?: string | null;
  }>;
  /** `open` is null: resolution is GitHub's state and the daemon does not
   * mirror it — unknown, never the total dressed as a count. */
  threads: { open: number | null; total: number };
  /** The findings the validator doubted — kept, never posted, shown
   * in the TUI detail pane. Absent from an older daemon (never read as none). */
  doubted?: DoubtedFinding[];
  /** The survivors the profile's `[posting]` policy withheld: kept, never
   * posted. Same shape; `word` is the posting-policy word. Absent from an
   * older daemon. */
  withheld?: DoubtedFinding[];
  ledger?: string;
  archive?: string[];
  /** The PR's archive manifest in brief — what the archiver
   * holds for it and what left the live tree. Absent when there is no
   * manifest (nothing archived, or an older daemon); `unreadable` with why
   * when there is one that cannot be read — never read as "nothing". */
  archive_manifest?: WhyArchiveManifest;
  /** GitHub conversation surface — present only when the enrichment fetch
   * succeeded (needs the app credential; degrades silently without it). */
  description?: string;
  labels?: string[];
  comments?: Array<{ author: string; body: string; created_at: string }>;
}

/** `why --json`'s archive manifest summary. */
export type WhyArchiveManifest =
  ({ state: "read" } & ManifestSummary) | { state: "unreadable"; error: string };

/** The PR's archive manifest in brief, read in this process (synchronous:
 * `qcr why` is a CLI, never the daemon). Undefined when there is none. */
export function archiveManifestSummary(archiveDir: string): WhyArchiveManifest | undefined {
  const path = join(archiveDir, "manifest.json");
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    return { state: "unreadable", error: (err as Error).message };
  }
  try {
    const m = parseManifestText(text, path);
    return { state: "read", ...summarizeManifest(m, (e) => duplicateStillThere(archiveDir, e)) };
  } catch (err) {
    if (err instanceof ManifestUnreadable) return { state: "unreadable", error: err.message };
    throw err;
  }
}

/** Whether a recorded legacy duplicate is still in the archive dir: anything
 * at its path, or a path that cannot be stat'ed, is not gone. */
function duplicateStillThere(archiveDir: string, e: DuplicateEntry): boolean {
  try {
    lstatSync(join(archiveDir, e.path));
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code !== "ENOENT";
  }
}

/** `qcr why`'s archive manifest line. */
export function archiveManifestLine(m: WhyArchiveManifest): string {
  if (m.state === "unreadable") return `archive manifest: UNREADABLE (${oneLine(m.error)})`;
  return (
    `archive manifest: ${m.passes} pass(es), last ${m.last_pass_at ?? "unknown"}; ` +
    `${m.transcripts} transcript(s), ${m.files} large file(s), ${m.bundles} bundle(s) of ${m.records} record(s) — ` +
    `${fmtBytes(m.bytes)} → ${fmtBytes(m.gz_bytes)}; ${m.sources_removed} live source(s) removed` +
    (m.duplicates_removed > 0 ? `, ${m.duplicates_removed} legacy duplicate(s) removed` : "") +
    (m.restores > 0 ? `; ${m.restores} restore(s)` : "")
  );
}

/** One doubted finding as `why --json` carries it. */
export interface DoubtedFinding {
  round_no: number;
  lens: string;
  path: string | null;
  line: number | null;
  severity: string | null;
  /** The validity veto word: refuted, unverifiable or bad-anchor. */
  word: string | null;
  reason: string | null;
}

/** Best-effort GitHub enrichment for `why --json` (description, labels, last
 * comments). Read-only; any failure leaves the payload un-enriched.
 * `secretsDir` is an injection seam for tests — pointing it at an empty dir
 * makes the credential lookup fail fast instead of hitting the real network
 * when the developer machine carries the app credential. */
export async function enrichWhy(payload: WhyPayload, secretsDir?: string): Promise<WhyPayload> {
  try {
    const { githubCredential } = await import("@quickchatai/pi-quickreview/src/githubAuth.js");
    const { GitHubAdapter } = await import("./github.js");
    const cfg = loadConfig();
    const gate = recordOnlyGate(join(stateDir(), "dryrun"), "qcr why");
    const adapter = new GitHubAdapter(
      cfg,
      githubCredential({ ...cfg.github, secrets_dir: secretsDir ?? cfg.github.secrets_dir }),
      gate,
    );
    const convo = await adapter.prConversation(payload.pr, 3);
    return { ...payload, description: convo.body, labels: convo.labels, comments: convo.comments };
  } catch {
    return payload;
  }
}

/** A kept-not-posted finding (doubted or withheld) as `why --json` carries it. */
function keptFinding(f: DoubtedFinding): DoubtedFinding {
  return {
    round_no: f.round_no,
    lens: f.lens,
    path: f.path,
    line: f.line,
    severity: f.severity,
    word: f.word,
    reason: f.reason,
  };
}

export function whyJson(store: StateStore, n: number, archiveDir: string): WhyPayload {
  const pr = store.getPr(n);
  const rounds = store.roundsFor(n);
  const payload: WhyPayload = {
    pr: n,
    known: pr !== undefined || rounds.length > 0,
    // Every round's cost, expired ones included; the rounds with tokens and
    // no price are counted beside the sum, never inside it.
    spend_usd: roundUsage(rounds).spend_usd,
    unknown_spend_rounds: roundUsage(rounds).unknown_spend_rounds,
    rounds: rounds.map((r) => ({
      round_no: r.round_no,
      round_type: r.round_type,
      status: r.status,
      verdict: r.verdict ?? null,
      started_at: r.started_at,
      deadline_at: r.deadline_at,
      finished_at: r.finished_at ?? null,
      spend_usd: r.spend_usd ?? null,
      est_usd: r.est_usd ?? null,
      tokens_in: r.tokens_in ?? null,
      tokens_out: r.tokens_out ?? null,
      lenses: r.lenses,
      // In the ladder's spelling, whichever one the row was written with.
      validate_tier:
        typeof r.validate_tier === "string" ? (foldTier(r.validate_tier) ?? r.validate_tier) : null,
      executed_passes: parseExecutedPasses(r.executed_passes),
      summary: r.summary ?? null,
      // Why a cancelled round was cancelled — null on every other
      // status. The TUI's detail pane reads this beside the prose summary.
      cancel_cause: r.cancel_cause ?? null,
    })),
    // The registry knows every bot thread; "open" needs GitHub truth the
    // daemon doesn't mirror, so it is UNKNOWN (null) — never the total.
    threads: { open: null, total: store.botThreadCount(n) },
    doubted: store.doubtedFindings(n).map(keptFinding),
    withheld: store.withheldFindings(n).map(keptFinding),
  };
  if (pr) {
    payload.state = pr.state;
    payload.title = pr.title;
    payload.head_sha = pr.head_sha;
    payload.author = pr.author;
    payload.trigger_ts = pr.trigger_ts;
    payload.stale_recheck = Boolean(pr.stale_recheck);
    payload.updated_at = pr.updated_at;
  }
  if (existsSync(archiveDir)) {
    payload.archive = readdirSync(archiveDir);
    const ledger = join(archiveDir, "ledger.md");
    if (existsSync(ledger)) payload.ledger = readFileSync(ledger, "utf8");
    const manifest = archiveManifestSummary(archiveDir);
    if (manifest) payload.archive_manifest = manifest;
  }
  return payload;
}

/** One operations day's rows: the rounds started and the events logged
 * between that zone's midnights (`zoneDayBounds`, DST-correct). */
function opsDayRows(
  store: StateStore,
  date: string,
  timeZone: string,
): { rounds: RoundRow[]; events: ReturnType<StateStore["eventsOn"]> } {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  if (!m) throw new Error(`not a YYYY-MM-DD day: ${date}`);
  const { start, end } = zoneDayBounds(Number(m[1]), Number(m[2]), Number(m[3]), timeZone);
  const window = { start: start.toISOString(), end: end.toISOString() };
  return {
    rounds: store.roundsStartedBetween(window.start, window.end),
    events: store.eventsOn(date, window),
  };
}

/** `qcr today --json`: the operations day `today` in `timeZone` (`[ops]
 * timezone`; UTC when a config names none), and the zone it was counted in. */
export function todayJson(
  store: StateStore,
  today: string,
  timeZone = "UTC",
): {
  date: string;
  /** The IANA zone whose calendar day `date` is. */
  timezone: string;
  rounds: unknown[];
  spend_usd: number;
  unknown_spend_rounds: number;
  tokens_in: number;
  tokens_out: number;
  events: unknown[];
  cancellations: CancellationTally[];
} {
  const { rounds, events } = opsDayRows(store, today, timeZone);
  return {
    date: today,
    timezone: timeZone,
    rounds,
    ...roundUsage(rounds),
    events,
    cancellations: tallyCancellations(rounds),
  };
}

/** One day's cancellations grouped by cause — the same tally the metrics
 * payload carries — for the calendar day `date` in `timeZone` (UTC unless
 * named), so `qcr today` can print it beside the rounds it explains. */
export function cancellationsOn(
  store: StateStore,
  date: string,
  timeZone = "UTC",
): CancellationTally[] {
  return tallyCancellations(opsDayRows(store, date, timeZone).rounds);
}

/** `qcr today`'s one-line cancellation summary. Never silent: "none" is an
 * answer. */
export function todayCancellationLine(tallies: CancellationTally[]): string {
  return cancellationSummaryLine("cancelled", tallies);
}

/** `qcr why`'s first line; the title is the author's text, so one line. */
export function whyHeaderLine(
  n: number,
  pr: { state: string; head_sha: string; stale_recheck: number; title: string },
): string {
  return `#${n} state=${pr.state} head=${pr.head_sha.slice(0, 10)} stale=${pr.stale_recheck} "${oneLine(pr.title)}"`;
}

function cmdWhy(n: number): void {
  const archiveDir = join(sandboxRoot(), "archive", `pr-${n}`);
  const store = openStore();
  try {
    const pr = store.getPr(n);
    if (pr) console.log(whyHeaderLine(n, pr));
    const rounds = store.roundsFor(n);
    for (const r of rounds)
      console.log(
        `round ${r.round_no} (${r.round_type}) [${r.status}] verdict=${r.verdict ?? "—"} started=${r.started_at}`,
      );
    if (existsSync(archiveDir)) {
      console.log(`archive: ${archiveDir}`);
      for (const f of readdirSync(archiveDir)) console.log(`  ${f}`);
      const manifest = archiveManifestSummary(archiveDir);
      if (manifest) console.log(archiveManifestLine(manifest));
      const ledger = join(archiveDir, "ledger.md");
      if (existsSync(ledger)) {
        console.log("--- archived ledger ---");
        console.log(archivedLedgerText(readFileSync(ledger, "utf8")));
      }
    } else if (!pr && rounds.length === 0) {
      console.log(`nothing known about #${n}`);
    }
  } finally {
    store.close();
  }
}

/** `qcr metrics [--pr <n>] [--json]` — the aggregation engine over the live
 * sqlite (read-only, container-safe: same store/config opening as `why`). */
async function cmdMetrics(pr: number | null, json: boolean): Promise<void> {
  const store = openStore();
  try {
    if (pr !== null) {
      const payload = computeTimeline(store, pr);
      console.log(json ? JSON.stringify(payload) : renderTimeline(payload));
      return;
    }
    // Day buckets follow the ops timezone. `qcr metrics` must stay
    // usable beside a bare state.db, so an unreadable config degrades to UTC
    // rather than refusing.
    let timeZone = "UTC";
    try {
      timeZone = loadConfig().ops.timezone;
    } catch {
      /* config genuinely unavailable — UTC day buckets */
    }
    const payload = computeMetrics(store, { timeZone });
    // The operational half is file-derived: status.json (heartbeat/dry-run/
    // concurrency) + the BUILD_SHA marker deploy.sh writes into the sandbox
    // root. parseBuildSha is deploytab's — the marker format has one parser.
    const { parseBuildSha } = await import("./tui/deploytab.js");
    payload.ops = readOps(
      {
        statusPath: join(stateDir(), "status.json"),
        buildShaPath: join(sandboxRoot(), "BUILD_SHA"),
      },
      { readFile: (p) => readFileSync(p, "utf8"), parseBuildSha },
      payload.ops,
    );
    console.log(json ? JSON.stringify(payload) : renderMetrics(payload));
  } finally {
    store.close();
  }
}

const BACKFILL_USAGE = "usage: qcr backfill [--dry-run] [--limit <n>] [--json]";

/** `qcr backfill`'s arguments (`--json` is taken off before). An unknown or
 * repeated token is refused: a mistyped `--dry-run` must not run the import. */
export function parseBackfillArgs(rest: readonly string[]): {
  dryRun: boolean;
  limit: number | undefined;
} {
  let dryRun = false;
  let limit: number | undefined;
  for (let i = 0; i < rest.length; i += 1) {
    const a = rest[i];
    if (a === "--dry-run" && !dryRun) dryRun = true;
    else if (a === "--limit" && limit === undefined && rest[i + 1] !== undefined) {
      limit = Number(rest[i + 1]);
      i += 1;
      if (!Number.isInteger(limit) || limit < 0) throw new Error(BACKFILL_USAGE);
    } else throw new Error(BACKFILL_USAGE);
  }
  return { dryRun, limit };
}

/** `qcr backfill [--dry-run] [--limit N]` — the one-shot pre-daemon history
 * import. Read-only against GitHub: it opens the adapter purely for
 * its search/GraphQL reads and never reaches a mutation surface. */
export async function cmdBackfill(
  dryRun: boolean,
  limit: number | undefined,
  json: boolean,
): Promise<void> {
  const { githubCredential } = await import("@quickchatai/pi-quickreview/src/githubAuth.js");
  const { GitHubAdapter } = await import("./github.js");
  const { runBackfill } = await import("./backfill.js");
  const cfg = loadConfig();
  // The import reads "reviews by the bot's login" as the bot's history. Under
  // the person's own credential that login is the person's, and their own
  // reviews are not the bot's: there is nothing this importer can tell apart.
  if (isPersonMode(cfg.github))
    throw new Error(
      'qcr backfill imports a GitHub App\'s review history; under [github] auth = "user" the login is ' +
        "your own, so your reviews and the bot's cannot be told apart by it — nothing to import",
    );
  // A gate that can only ever record: the importer performs no mutations, and
  // this keeps that structural rather than prompted.
  const gate = recordOnlyGate(join(stateDir(), "dryrun"), "qcr backfill");
  const adapter = new GitHubAdapter(cfg, githubCredential(cfg.github), gate);
  const store = openStore();
  try {
    const stats = await runBackfill(store, adapter, cfg, {
      dryRun,
      ...(limit !== undefined ? { limit } : {}),
      log: (line) => process.stderr.write(`${line}\n`),
    });
    if (json) console.log(JSON.stringify(stats));
  } finally {
    store.close();
  }
}

/** `--months N` / `--limit N`, or undefined; a malformed value is an error. */
function intFlag(rest: string[], flag: string, usage: string): number | undefined {
  const i = rest.indexOf(flag);
  if (i < 0) return undefined;
  const n = Number(rest[i + 1]);
  if (!Number.isInteger(n) || n < 0) throw new Error(usage);
  return n;
}

const HISTORY_USAGE =
  "usage: qcr history <digest [--months <n>] [--limit <n>] | pull [--months <n>]>";

/**
 * `qcr history` — the review history digest setup reads.
 *
 * `digest` runs WHERE THE APP CREDENTIAL IS (in the VM container) and prints
 * the digest to stdout, writing nothing: read-only against GitHub, built with
 * the same record-only gate `qcr backfill` builds, so no mutation is reachable
 * from it even by mistake. `pull` runs on the PC: it runs `digest` over the
 * TUI's route and writes the result into THIS install's state home — the only
 * place the raw comments ever land.
 */
export async function cmdHistory(
  rest: string[],
  deps: {
    /** The loaded config; default `loadConfig()`. */
    config?: Config;
    /** The stack's route facts (src/tui/route.ts); default: read them. */
    routeFacts?: RouteFacts;
    /** The transport for the ROUTED `[tui]`; default `runnerFor`. */
    runnerFor?: (tui: TuiConfig) => SshRunner;
    stateHome?: string;
    log?: (line: string) => void;
  } = {},
): Promise<number> {
  const sub = rest[0];
  const months = intFlag(rest, "--months", HISTORY_USAGE);
  if (sub === "digest") {
    const limit = intFlag(rest, "--limit", HISTORY_USAGE);
    const { githubCredential } = await import("@quickchatai/pi-quickreview/src/githubAuth.js");
    const { GitHubAdapter } = await import("./github.js");
    const { collectReviewHistory } = await import("./reviewhistory.js");
    const cfg = loadConfig();
    const gate = recordOnlyGate(join(stateDir(), "dryrun"), "qcr history");
    const adapter = new GitHubAdapter(cfg, githubCredential(cfg.github), gate);
    const store = openStore();
    try {
      const digest = await collectReviewHistory(adapter, store, cfg, {
        ...(months !== undefined ? { months } : {}),
        ...(limit !== undefined ? { limit } : {}),
        log: (line) => process.stderr.write(`${line}\n`),
      });
      process.stdout.write(`${JSON.stringify(digest)}\n`);
      return 0;
    } finally {
      store.close();
    }
  }
  if (sub === "pull") {
    const { runnerFor } = await import("./tui/remote.js");
    const { pullReviewHistory } = await import("./tui/historypull.js");
    const { stateHome } = await import("./install.js");
    const log = deps.log ?? ((line: string) => console.log(line));
    // The board's route, not the file's: on a compose stack with no ssh_host
    // the digest is read from the local daemon, as `qcr tui` reads it.
    const cfg = await operatorConfig(deps.config ?? loadConfig(), deps.routeFacts, log);
    const r = await pullReviewHistory({
      tui: cfg.tui,
      ssh: (deps.runnerFor ?? runnerFor)(cfg.tui),
      stateHome: deps.stateHome ?? stateHome(),
      repo: cfg.github.repo,
      ...(months !== undefined ? { months } : {}),
      log,
    });
    if (!r.ok) {
      log(`✖ ${r.reason}`);
      return 1;
    }
    return 0;
  }
  throw new Error(HISTORY_USAGE);
}

/**
 * `qcr regression` — run the human-review case set against the
 * reviewer and write the investigation.
 *
 * The gate is built HERE, exactly as `cmdBackfill` builds its own: a dry-run
 * gate whose executor throws. That is not a claim copied out of `config.toml`
 * — `runRegression` refuses to start unless the object it is handed reports
 * dry-run, and this is the only gate in the process. `src/replay.ts` holds no
 * adapter and no mutation surface at all, so there is nothing for a gate to
 * front even if one were live.
 */
export async function cmdRegression(rest: string[], json: boolean): Promise<number> {
  const {
    nodeReplayIo,
    parseRegressionArgs,
    readCaseSet,
    regressionReportPath,
    runRegressionCli,
    ScratchReplay,
  } = await import("./replay.js");
  const root = sandboxRoot();
  // The replay plans rounds with `buildPassPlan`, so it must see the
  // profile's overlays exactly as the daemon does (wire.ts buildParts, the
  // same function) — otherwise a lens the profile switched off would be
  // replayed. A profile that refuses refuses the config, in one line.
  const cfg = withProfileOverlays(root, loadConfig());
  const args = parseRegressionArgs(rest, json);
  const gate = recordOnlyGate(join(stateDir(), "dryrun"), "qcr regression");
  const scratchRoot = join(stateDir(), "regression");
  return runRegressionCli(args, {
    loadCaseSet: readCaseSet,
    gate,
    makeReplay: async (g, log) => {
      const io = await nodeReplayIo({ cfg, sandboxRoot: root, scratchRoot });
      return new ScratchReplay({
        gate: g,
        cfg,
        sandboxRoot: root,
        scratchRoot,
        io,
        ...(args.clonePath !== undefined ? { baseClone: args.clonePath } : {}),
        log,
      }).replay;
    },
    reportPath: (ranAt) => regressionReportPath(root, stateDir(), ranAt),
    writeReport: (p, body) => {
      mkdirSync(join(p, ".."), { recursive: true });
      writeFileSync(p, body);
    },
    log: (line) => console.log(line),
    logErr: (line) => process.stderr.write(`${line}\n`),
  });
}

// ---- deploy-window drain -----------------------------------------------------
//
// `qcr drain on|off` works as the TUI's unwedge does: ONE validated command
// file written as root into the daemon's sealed commands/operator/ dir
// (docker exec over ssh, payload on stdin, tmp+mv), then the daemon's own
// result file read back. src/commands.ts re-validates against the same
// whitelist and the same tier gate; nothing here touches GitHub or goes near
// the MutationGate. `--local` writes the file into THIS machine's sandbox
// commands/operator/ dir instead, as the current user (for running inside the
// container or against a local dev daemon) — sealed only if that dir is
// root-owned; otherwise the daemon bounds it like a session's drain.

/** The documented manual fallback: the exact one-liner that writes the same
 * command file by hand when the runner path fails — over ssh, or straight
 * into local docker when `[tui] target = "local"`, the transport the runner
 * path itself used. */
export function drainManualCommand(tui: TuiConfig, on: boolean, now: Date, hold = false): string {
  // Same root-owned operator directory the runner path writes: a
  // fallback that wrote into the session dir would be a bounded session drain.
  const docker = `${tui.sudo_docker ? "sudo " : ""}docker exec -i -u 0 ${tui.container}`;
  // A fresh name each time the fallback is printed, so the `off` after an
  // `on` (or the next deploy's `on`) never lands on a result file that already
  // holds an answer. The daemon's handled-ledger is keyed by file VERSION, so
  // a re-used name (an operator editing an old line) still executes — the
  // fresh name is what keeps its result readable.
  const name = `${now.toISOString().replace(/[:.]/g, "-")}-manual-drain.json`;
  // drainPayload's own object, compacted onto the one line.
  const payload = `printf '%s' '${JSON.stringify(JSON.parse(drainPayload(on, hold)))}' | `;
  // The script as the container's single `sh -c` argument.
  const script = shellQuote(operatorCommandWriteScript(tui, name));
  if (transportOf(tui) === "local") return `${payload}${docker} sh -c ${script}`;
  // Over ssh, also backslash, dollar, double quote and backtick for the LOCAL
  // double-quoted ssh argument, which would otherwise expand them on the
  // operator's machine.
  const remote = script.replace(/[\\$"`]/g, "\\$&");
  return `${payload}ssh ${tui.ssh_host} "${docker} sh -c ${remote}"`;
}

export interface DrainRunDeps {
  cfg: Config;
  ssh: import("./tui/remote.js").SshRunner;
  log: (line: string) => void;
  now?: () => Date;
  sleep?: (ms: number) => Promise<void>;
}

/** Write the drain command through the configured transport and wait for the
 * daemon's verdict. Returns a process exit code; every failure path prints
 * the manual fallback so the operator is never stuck behind this wrapper. */
export async function runDrain(on: boolean, deps: DrainRunDeps, hold = false): Promise<number> {
  const tui = deps.cfg.tui;
  const where = transportOf(tui) === "local" ? `local docker ${tui.container}` : tui.ssh_host;
  // Say the directory the command will really be written to: the root follows the container's layout
  // label (the cutover recreates the container under a running operator), and an unresolved root is the
  // legacy one.
  await resolveLayout(tui, deps.ssh);
  deps.log(
    `drain ${on ? (hold ? "on --hold" : "on") : "off"} → ${where}:${remoteSandboxRoot(tui)}/commands/`,
  );
  const sender = new CommandDrainSender(tui, deps.ssh, deps.now, deps.sleep);
  const result = await sender.set(on, hold);
  if (result.ok && on && hold && result.hold !== true) {
    // The daemon took a drain but did not say it is a hold: a boot may lift it.
    deps.log(
      "✖ the drain is ON but the daemon did not confirm the HOLD — the next healthy boot may lift it; qcr drain off, then check the daemon's version",
    );
    return 1;
  }
  if (result.ok) {
    if (on) {
      deps.log(
        `✓ draining — ${result.running_rounds ?? 0} round(s) still finishing; deploy when \`qcr status\` shows rounds running: 0`,
      );
      if (result.issuer === "session") {
        // The daemon did not see the operator seal on commands/operator/ (the
        // directory was writable by its own uid), so it bounded this drain
        // like a session's. Saying so beats a drain that lifts mid-deploy.
        deps.log(
          `  ⚠ NOT an operator drain: the daemon found commands/operator/ unsealed and bounded it — lapses ${result.expires_at ?? "(unknown)"}`,
        );
        deps.log(
          "    check the directory is root-owned and 0755 in the container before deploying",
        );
      }
      // The daemon's word on the drain that now stands, never the flag this
      // invocation sent: a plain `on` over an operator's HOLD leaves the hold.
      deps.log(
        result.hold === true
          ? "  HOLD: no boot lifts it — only `qcr drain off` does"
          : "  (auto-lifts on the new boot's first healthy reconcile — re-drain before each step of a multi-deploy window)",
      );
    } else {
      deps.log(`✓ drain lifted — ${droppedDeliveriesNote(result.dropped_deliveries)}`);
    }
    return 0;
  }
  deps.log(
    `✖ drain ${result.unconfirmed ? "not confirmed" : "refused"}: ${result.reason ?? "no reason given"}`,
  );
  deps.log("manual fallback — run:");
  deps.log(`  ${drainManualCommand(tui, on, (deps.now ?? (() => new Date()))(), hold)}`);
  return 1;
}

/** `--local`: same command file, written straight into this machine's
 * sandbox commands/operator/ dir as the current user (in-container use; no
 * ssh), where the daemon serves it (src/homes.ts `operatorDir`: a
 * package-manager install's is in its daemon home). Fire-and-forget — the
 * local watcher's result lands in commands/results/. */
function runDrainLocal(on: boolean, hold: boolean): number {
  const dir = join(operatorDir(sandboxRoot(), "commands"), "operator");
  mkdirSync(dir, { recursive: true });
  const name = `${new Date().toISOString().replace(/[:.]/g, "-")}-cli-drain-${randomUUID()}.json`;
  writeFileSync(join(dir, `.${name}.tmp`), drainPayload(on, hold));
  renameSync(join(dir, `.${name}.tmp`), join(dir, name));
  console.log(
    `drain ${on ? (hold ? "on --hold" : "on") : "off"} command written to ${join(dir, name)} — result lands in commands/results/`,
  );
  console.log(
    "note: written as THIS user, so unless commands/operator/ is root-owned the daemon sees no operator seal and bounds the drain like a session's",
  );
  return 0;
}

const DRAIN_USAGE = "usage: qcr drain <on [--hold]|off> [--local]";

/** `qcr drain`'s arguments: exactly one of `on`/`off`, optionally `--local`,
 * and `--hold` with `on` only (the operator's no-auto-lift drain).
 * Anything else is refused before a transport is picked or a command file
 * written — a mistyped `--local` must not send the drain over ssh instead. */
export function parseDrainArgs(rest: readonly string[]): {
  on: boolean;
  local: boolean;
  hold: boolean;
} {
  let sub: "on" | "off" | undefined;
  let local = false;
  let hold = false;
  for (const a of rest) {
    if ((a === "on" || a === "off") && sub === undefined) sub = a;
    else if (a === "--local" && !local) local = true;
    else if (a === "--hold" && !hold) hold = true;
    else throw new Error(DRAIN_USAGE);
  }
  if (sub === undefined) throw new Error(DRAIN_USAGE);
  if (hold && sub !== "on") throw new Error(DRAIN_USAGE);
  return { on: sub === "on", local, hold };
}

async function cmdDrain(rest: string[]): Promise<number> {
  const { on, local, hold } = parseDrainArgs(rest);
  if (local) return runDrainLocal(on, hold);
  // Honour [tui] target — on the laptop topology the same command
  // file write runs against local docker instead of ssh.
  const { runnerFor } = await import("./tui/remote.js");
  const cfg = await operatorConfig(loadConfig());
  return runDrain(on, { cfg, ssh: runnerFor(cfg.tui), log: (l) => console.log(l) }, hold);
}

// ---- the operator's per-PR pause ---------------------------------------------------
//
// `qcr pause-pr <n>` / `qcr resume-pr <n>`: the operator's `pause-pr` /
// `resume-pr`, written as root into the sealed commands/operator/ (the drain's
// channel) and confirmed by the daemon's own result file
// (src/tui/prpause.ts). From that channel a pause carries no expiry: it stands
// until `qcr resume-pr`, and no session lifts it. The cutover wizard's stage 9
// pauses every tracked PR but one with it before the drain is lifted.

export const PR_LEVER_USAGE =
  "usage: qcr pause-pr <pr> [--reason <text>] | qcr resume-pr <pr> | qcr review-now <pr> [--security] [--state-machines]";

/** `qcr pause-pr|resume-pr|review-now`'s arguments: one PR number; for a
 * pause an optional `--reason <text>` (the reason the board and `qcr status`
 * show); for review-now an optional `--security`, which also asks for a
 * security review of the PR (src/securityrequest.ts), and an optional
 * `--state-machines`, which asks for a state-machine review of it
 * (src/staterequest.ts). */
export function parsePrLeverArgs(
  verb: "pause-pr" | "resume-pr" | "review-now",
  rest: readonly string[],
): import("./tui/prpause.js").PrLeverCommand {
  let pr: number | undefined;
  let reason: string | undefined;
  let security = false;
  let stateMachines = false;
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i]!;
    if (a === "--security" && verb === "review-now" && !security) security = true;
    else if (a === "--state-machines" && verb === "review-now" && !stateMachines)
      stateMachines = true;
    else if (a === "--reason" && verb === "pause-pr" && reason === undefined) {
      const v = rest[++i];
      if (v === undefined || v.trim() === "") throw new Error(PR_LEVER_USAGE);
      reason = v;
    } else if (/^\d+$/.test(a) && Number(a) > 0 && pr === undefined) pr = Number(a);
    else throw new Error(PR_LEVER_USAGE);
  }
  if (pr === undefined) throw new Error(PR_LEVER_USAGE);
  if (verb === "resume-pr") return { command: "resume-pr", pr };
  if (verb === "review-now")
    return {
      command: "review-now",
      pr,
      ...(security ? { security: true as const } : {}),
      ...(stateMachines ? { state_machines: true as const } : {}),
    };
  return { command: "pause-pr", pr, reason: reason ?? "paused by the operator (qcr pause-pr)" };
}

async function cmdPrLever(
  verb: "pause-pr" | "resume-pr" | "review-now",
  rest: string[],
): Promise<number> {
  const cmd = parsePrLeverArgs(verb, rest);
  const cfg = await operatorConfig(loadConfig());
  const { runnerFor } = await import("./tui/remote.js");
  const { PrLeverSender, renderPrLever } = await import("./tui/prpause.js");
  const ssh = runnerFor(cfg.tui);
  await resolveLayout(cfg.tui, ssh);
  const where =
    transportOf(cfg.tui) === "local" ? `local docker ${cfg.tui.container}` : cfg.tui.ssh_host;
  console.log(`${verb} #${cmd.pr} → ${where}:${remoteSandboxRoot(cfg.tui)}/commands/operator/`);
  const { lines, code } = renderPrLever(cmd, await new PrLeverSender(cfg.tui, ssh).send(cmd));
  for (const l of lines) console.log(l);
  return code;
}

// ---- takeover -----------------------------------------------------
//
// `qcr takeover <pr>`, `qcr debug-round <pr>` and `qcr release <pr>` are three
// of the operator's control commands (src/commands.ts CONTROL_COMMANDS), sent down the
// same root-sealed operator route the TUI's input line uses (src/tui/livecontrol.ts).
// The daemon grants the lease and starts interactive pi on the PR's real session in tmux
// `takeover-pr-<n>` (src/takeover.ts), or arms the PR's next round to run in tmux
// `debug-pr-<n>` (src/debuground.ts); this verb only asks, and says how to attach.

export const TAKEOVER_USAGE = "usage: qcr <takeover|debug-round|release> <pr-number>";

/** `qcr takeover|release`'s arguments: exactly one PR number. */
export function parseTakeoverArgs(rest: readonly string[]): number {
  if (rest.length !== 1 || !/^\d+$/.test(rest[0]!) || Number(rest[0]) <= 0)
    throw new Error(TAKEOVER_USAGE);
  return Number(rest[0]);
}

/** The container name the attach hints print when no configured one is passed. */
const DEFAULT_ATTACH_CONTAINER = "quickreview-sandbox";

/** The lines that follow a granted debug round: the lease is armed for the
 * PR's next round, which a worker would otherwise take. */
export function debugRoundAttachLines(pr: number, container = DEFAULT_ATTACH_CONTAINER): string[] {
  const session = debugSession(pr);
  return [
    `the PR's next round runs in interactive pi: tmux attach -t ${session}`,
    `(on the VM: docker exec -it ${container} tmux attach -t ${session})`,
    `it posts like any round, through the gate with the install's dry_run. \`qcr release ${pr}\` ends it; it ends with the verdict commit, and the round after goes back to a worker.`,
  ];
}

/** The lines that follow a granted takeover: how to reach the pi. */
export function takeoverAttachLines(pr: number, container = DEFAULT_ATTACH_CONTAINER): string[] {
  const session = takeoverSession(pr);
  return [
    `attach: tmux attach -t ${session}`,
    `(on the VM: docker exec -it ${container} tmux attach -t ${session})`,
    `the TUI's PR pane shows it too. \`qcr release ${pr}\` ends it; it also ends after 30 minutes idle.`,
  ];
}

async function cmdTakeover(
  kind: "takeover" | "release" | "debug-round",
  rest: string[],
): Promise<number> {
  const pr = parseTakeoverArgs(rest);
  const cfg = await operatorConfig(loadConfig());
  const { runnerFor } = await import("./tui/remote.js");
  const { LiveControlSender } = await import("./tui/livecontrol.js");
  const outcome = await new LiveControlSender(cfg.tui, runnerFor(cfg.tui)).send(
    { kind, pr },
    (state, label) => {
      if (state !== "pending") console.log(label);
    },
  );
  const ok = outcome.state === "handled" || outcome.state === "queued";
  if (ok && kind === "takeover")
    for (const line of takeoverAttachLines(pr, cfg.tui.container)) console.log(line);
  if (ok && kind === "debug-round")
    for (const line of debugRoundAttachLines(pr, cfg.tui.container)) console.log(line);
  return ok ? 0 : 1;
}

// ---- the operator's message to a PR ------------------------------------

const MESSAGE_USAGE = "usage: qcr message <pr> [--may-post] <text...>";

/** `qcr message`'s arguments: the PR number, then the words of the message, with
 * `--may-post` anywhere before them. `may_post` is set ONLY by that flag: a message
 * posts nothing unless the operator says so here (or presses Alt-p in the viewer). */
export function parseMessageArgs(rest: readonly string[]): {
  pr: number;
  text: string;
  mayPost: boolean;
} {
  let mayPost = false;
  const words: string[] = [];
  for (const a of rest) {
    if (a === "--may-post" && !mayPost && words.length <= 1) mayPost = true;
    else words.push(a);
  }
  const [prArg, ...text] = words;
  const pr = /^#?\d+$/.test(prArg ?? "") ? Number((prArg as string).replace("#", "")) : NaN;
  const body = text.join(" ").trim();
  if (!Number.isSafeInteger(pr) || pr <= 0 || body === "") throw new Error(MESSAGE_USAGE);
  return { pr, text: body, mayPost };
}

/** `qcr message`: send the operator's message to a PR's session through the same
 * operator channel the viewer's input line uses, and say how the daemon took it. */
export async function cmdMessage(
  rest: string[],
  deps: {
    sender?: Pick<import("./tui/livecontrol.js").ControlSender, "send">;
    log?: (line: string) => void;
  } = {},
): Promise<number> {
  const { pr, text, mayPost } = parseMessageArgs(rest);
  const log = deps.log ?? ((l: string) => console.log(l));
  let sender = deps.sender;
  if (!sender) {
    const { runnerFor } = await import("./tui/remote.js");
    const { LiveControlSender } = await import("./tui/livecontrol.js");
    const cfg = await operatorConfig(loadConfig());
    sender = new LiveControlSender(cfg.tui, runnerFor(cfg.tui));
  }
  const out = await sender.send(
    { kind: "message", pr, text, ...(mayPost ? { may_post: true } : {}) },
    (_state, label) => log(label),
  );
  return out.state === "queued" || out.state === "handled" ? 0 : 1;
}

/**
 * `qcr install <where|migrate>`. `where` prints what the install
 * locator resolves; `migrate` moves the checkout's old config.toml into the
 * install's config home, and every install profile out of the
 * checkout's `profiles/` — idempotent, and it never overwrites a differing
 * config or profile. Deliberately NOT loadConfig(): a config that does not
 * parse must still be movable. Both verbs cover the secrets too —
 * `where` names the secrets dir and the companion key file the locator picks
 * (without the configured `[github] secrets_dir`, which only a parsed config
 * knows), and `migrate` moves `~/.config/quickreview-bot/` into
 * `<config home>/secrets/` — and repoints a compose `.env` whose
 * `QCR_SECRETS_DIR` still names it, or whose `QCR_CONFIG_HOME` names the
 * checkout the config moved out of. Nothing else reads those old
 * places, so `where` lists whatever is still STRANDED there, and
 * `migrate` is the one command that opens them.
 */
export function cmdInstall(
  rest: string[],
  deps: {
    root?: string;
    env?: InstallEnv & { QCR_OPENVIKING_KEYS?: string };
    log?: (line: string) => void;
  } = {},
): number {
  if (rest.length !== 1) throw new Error("usage: qcr install <where|migrate>");
  const root = deps.root ?? sandboxRoot();
  const env = deps.env ?? process.env;
  const log = deps.log ?? ((line: string) => console.log(line));
  switch (rest[0]) {
    case "where": {
      const located = locateConfig({ env });
      log(
        `config      ${located.path}  (${located.source}${existsSync(located.path) ? "" : ", missing"})`,
      );
      log(`config home ${located.home}`);
      log(`state home  ${stateHome(env)}`);
      log(
        `state db    ${join(operatorStateDir(root, env), "state.db")}  (the daemon's, which the operator verbs open)`,
      );
      log(
        `profiles    ${profileSearchDirs({ root, env }).join(" → ")}  (the checkout: generic examples only)`,
      );
      const secrets = locateSecrets({ env });
      const keys = locateKeysFile({ env });
      log(
        `secrets     ${secrets.path}  (${secrets.source}; a set [github] secrets_dir overrides it)`,
      );
      log(`memory keys ${keys.path}  (${keys.source})`);
      // Nothing reads the old places, so an install that
      // has not migrated is told what it is stranding, and the way out.
      const stranded = [
        strandedCheckoutConfig({ root, env }),
        ...strandedCheckoutProfiles({ root, env }),
        strandedLegacySecrets(env),
      ].filter((p): p is string => p !== null);
      for (const path of stranded)
        log(
          `stranded    ${path} — no longer read; \`qcr install migrate\` moves it into the homes`,
        );
      return 0;
    }
    case "migrate": {
      // The config, every install profile still in the checkout,
      // then the secrets — independent moves, so one refusal never
      // holds another back, and the exit code fails if any of them refused.
      const config = migrateReport(migrateConfig({ root, env }));
      // A compose stack that mounted the checkout as its config home follows
      // the config's move.
      const configMount = composeConfigRepointReport(repointComposeConfig({ root, env }));
      const profiles = profileMigrateReport(migrateProfiles({ root, env }));
      const secrets = secretsMigrateReport(migrateSecrets({ env, root }));
      const compose = composeRepointReport(repointComposeSecrets({ root, env }));
      for (const line of [
        ...config.lines,
        ...configMount.lines,
        ...profiles.lines,
        ...secrets.lines,
        ...compose,
      ])
        log(line);
      return Math.max(config.code, configMount.code, profiles.code, secrets.code);
    }
    default:
      throw new Error("usage: qcr install <where|migrate>");
  }
}

function cmdEvents(tail: number, json: boolean): void {
  const store = openStore();
  try {
    const events = store.recentEvents(tail);
    if (json) {
      console.log(JSON.stringify({ events }));
      return;
    }
    for (const e of events) console.log(`${e.ts} ${e.kind}${e.pr ? ` #${e.pr}` : ""}`);
  } finally {
    store.close();
  }
}

/** What starting the companion needs from CompanionLifecycle. */
interface CompanionStarter {
  ensureUp(log?: (line: string) => void): Promise<string>;
  spawnPi(): Promise<boolean>;
}

/** Start the companion the one way `up` and `rebuild` both do: the token and
 * config mirror refreshed before the container starts, so it never mounts a
 * stale mirror or an expired token — then the container, then pi. */
async function startCompanion(
  lc: CompanionStarter,
  refreshInputs: () => Promise<void>,
  log?: (line: string) => void,
): Promise<{ outcome: string; born: boolean }> {
  await refreshInputs();
  const outcome = await lc.ensureUp(log);
  return { outcome, born: await lc.spawnPi() };
}

/** `qcr companion down`: the operator's explicit stop — the companion goes
 * down whoever still uses it, unlike a TUI's quit, which leaves it to another
 * TUI (CompanionLifecycle.gracefulStop). */
export async function companionDown(lc: {
  gracefulStop(opts: { force?: boolean }): Promise<void>;
}): Promise<void> {
  await lc.gracefulStop({ force: true });
}

/** `qcr companion rebuild`: build the new image, then replace the container
 * and start the new one exactly as `up` does. The pihome volume is untouched.
 * To rebuild the scan sandbox's image without touching the companion: `qcr
 * scan rebuild`. */
export async function rebuildCompanion(
  lc: CompanionStarter & {
    checkBuildable(): void;
    removeContainer(): Promise<unknown>;
    buildImage(log: (line: string) => void): Promise<unknown>;
  },
  name: string,
  refreshInputs: () => Promise<void>,
  log: (line: string) => void,
): Promise<void> {
  // The running container goes only once its replacement image is built: a
  // rebuild that is refused, or whose build fails, leaves the companion as it
  // was. (The build retags the image; the running container keeps the old one.)
  lc.checkBuildable();
  await lc.buildImage(log);
  await lc.removeContainer();
  const { outcome, born } = await startCompanion(lc, refreshInputs, log);
  log(
    `companion ${name}: image rebuilt, ${outcome}; pi session ${born ? "spawned" : "already running"}`,
  );
}

/** `qcr companion up|down|status|rebuild|plan` — thin over CompanionLifecycle. */
export async function cmdCompanion(sub: string | undefined): Promise<void> {
  if (sub === "plan") {
    // For the host wrapper: the docker run it makes for the containerised TUI's
    // companion, over the install's [companion] — the config the wrapper hands
    // the TUI, handed to the planner too — so both sides name one tmux socket
    // and a disabled companion is not started. Runs no docker. Read afresh
    // from the located file (never a cached load), as the TUI will read it.
    const { companionPlanText } = await import("./tui/companionplan.js");
    const path = liveConfigPath();
    const companion = (existsSync(path) ? loadConfig(path) : loadConfig()).companion;
    process.stdout.write(companionPlanText(process.env, companion));
    return;
  }
  const { CompanionLifecycle, companionStateWord, realDockerRunner } =
    await import("./tui/companion.js");
  const loaded = loadConfig();
  const cfg = loaded.companion;
  const lc = new CompanionLifecycle(cfg, realDockerRunner);
  // A daemon run from the workspace's checkout keeps its base clone there.
  const { githubCloneDir } = await import("./config.js");
  lc.daemonCloneDir = githubCloneDir(loaded.github);
  // What every start publishes before pi spawns: the read-only GitHub token
  // and the config mirror. Both are one-shot — nothing refreshes them after
  // this command exits (the TUI does, while it runs).
  const refreshInputs = async (): Promise<void> => {
    const { CompanionGithubToken, tokenOutcomeLine } = await import("./tui/ghread.js");
    const { companionGithubDir } = await import("./install.js");
    const full = loadConfig();
    const gh = await new CompanionGithubToken({
      dir: companionGithubDir(),
      repo: full.github.repo,
      secretsDir: full.github.secrets_dir,
      auth: full.github.auth ?? "app",
    }).refresh();
    console.log(`companion ${cfg.container_name}: ${tokenOutcomeLine(gh)}`);
    const mirror = lc.syncConfigMirror();
    console.log(
      `companion ${cfg.container_name}: config mirror ${typeof mirror === "object" ? `NOT refreshed — ${mirror.failed}` : mirror}`,
    );
  };
  switch (sub) {
    case "up": {
      const { outcome, born } = await startCompanion(lc, refreshInputs);
      console.log(
        `companion ${cfg.container_name}: ${outcome}; pi session ${born ? "spawned" : "already running"}`,
      );
      console.log(`attach: docker ${lc.attachArgv().join(" ")}`);
      return;
    }
    case "down":
      await companionDown(lc);
      console.log(`companion ${cfg.container_name}: stopped (volumes and conversation kept)`);
      return;
    case "status": {
      const st = await lc.status();
      const pi = st.running ? await lc.piRunning() : false;
      console.log(
        `companion ${cfg.container_name}: ${companionStateWord(st)}` +
          `${st.running ? ` · pi session ${pi ? "live" : "down"}` : ""}`,
      );
      // Unknown is not an answer: a script reading the exit code must not
      // take "docker could not be asked" for "no container".
      if (st.unknown !== undefined) process.exitCode = 1;
      return;
    }
    case "rebuild": {
      // The image is otherwise built ONLY when it is missing, so an
      // entrypoint or Dockerfile change never reaches a machine that already
      // has one — it just keeps starting yesterday's image. This is the
      // explicit "apply what I changed" path. The pihome volume is untouched,
      // so OAuth and the conversation survive; only the container and image
      // are replaced.
      await rebuildCompanion(lc, cfg.container_name, refreshInputs, (line) => console.log(line));
      return;
    }
    default:
      throw new Error("usage: qcr companion <up|down|status|rebuild|plan>");
  }
}

/**
 * `qcr memory reembed [--user <name>[,<name>…]]` — the operator's
 * half of the embedder migration, run from the PC that holds the keys.
 *
 * The daemon re-embeds ITS OWN namespace (the reviewer's) by itself once the
 * server is ready; it holds no other key and never will (the companion
 * boundary), so the companion's namespace — and any other provisioned user's — is
 * rebuilt from here, over the memory forward, with the keys in the operator's
 * keys file. Default: every provisioned user EXCEPT the daemon's own. The
 * reindex is an idempotent upsert, so re-running it (or naming the reviewer
 * too) is safe, only slow. Nothing but the request leaves this machine: no
 * key ever reaches an argv or the output.
 */
export async function cmdMemory(rest: string[]): Promise<number> {
  const sub = rest[0];
  if (sub === "relayout") return cmdMemoryRelayout(rest.slice(1));
  if (sub !== "reembed") throw new Error(MEMORY_USAGE);
  const named = parseReembedArgs(rest.slice(1));
  const cfg = loadConfig();
  const own = cfg.openviking.user;
  const users = named ?? cfg.openviking.provision_users.filter((u) => u !== own);
  if (users.length === 0)
    throw new Error(
      "usage: qcr memory reembed [--user <name>[,<name>…]] — no namespace to re-embed",
    );
  const [
    { loadReembedModule, reembedNamespaces },
    { USER_KEY_ENV, keysFileReader, tuiMemoryBaseUrl },
    { keysFilePath },
  ] = await Promise.all([
    import("./openviking/reembed.js"),
    import("./tui/memory.js"),
    import("./tui/companion.js"),
  ]);
  const keysFile = keysFilePath(process.env);
  const readKey = keysFileReader(keysFile);
  const base = tuiMemoryBaseUrl(process.env);
  console.log(
    `re-embedding ${users.join(", ")} through ${base} with the keys in ${keysFile} (this can take minutes per namespace)`,
  );
  const { ok, results } = await reembedNamespaces({
    module: await loadReembedModule(sandboxRoot()),
    base,
    users,
    keyFor: (user) => namespaceKey(user, USER_KEY_ENV, readKey).key,
    log: (line) => console.log(line),
  });
  for (const r of results) console.log(`  ${r.user}: ${r.status} — ${r.detail}`);
  if (ok) {
    // The journal lives with the store: in the daemon container, or in the
    // memory sidecar (whose app root is /opt/qcr) under `endpoint = "remote"`.
    const { tuiMemoryContainer } = await import("./tui/memforward.js");
    const routed = await operatorConfig(cfg);
    const memoryContainer = tuiMemoryContainer(routed.tui);
    // The daemon container's app root follows its `qcr.layout` label.
    const { runnerFor } = await import("./tui/remote.js");
    await resolveLayout(routed.tui, runnerFor(routed.tui));
    const script = reembedScriptPath(
      memoryContainer === routed.tui.container,
      remoteSandboxRoot(routed.tui),
    );
    console.log(
      "done. The daemon's journal still lists these namespaces as awaiting you; receipt them in the container so the heartbeat stops naming them:\n" +
        users
          .map(
            (u) =>
              `  docker exec ${memoryContainer} node ${script} settle --home ${cfg.openviking.home} --user ${u}`,
          )
          .join("\n"),
    );
  }
  return ok ? 0 : 1;
}

/** Where the re-embed script lives in the container the journal is in: the
 * daemon container's own app root, or the memory sidecar's /opt/qcr. */
export function reembedScriptPath(inDaemonContainer: boolean, daemonRoot: string): string {
  return `${inDaemonContainer ? daemonRoot : "/opt/qcr"}/scripts/openviking-reembed.mjs`;
}

const MEMORY_USAGE =
  "usage: qcr memory reembed [--user <name>[,<name>…]] | qcr memory relayout [--plan|--apply] [--user <name>]";

/** A plain memory namespace name — the shape `memory relayout` holds its
 * `--user` (and its default) to. `memory reembed` keeps its names lenient. */
const NAMESPACE_RE = /^[a-z][a-z0-9_-]*$/;

/**
 * The flags of `qcr memory reembed` (after the verb): the namespaces `--user`
 * names, or null when it is absent (the caller's default set). An unknown
 * token or a repeated or empty `--user` is refused rather than ignored — a
 * mistyped flag must not quietly re-embed the default namespaces instead.
 */
export function parseReembedArgs(rest: readonly string[]): string[] | null {
  let users: string[] | null = null;
  for (let i = 0; i < rest.length; i += 1) {
    if (rest[i] !== "--user" || users !== null) throw new Error(MEMORY_USAGE);
    users = String(rest[i + 1] ?? "")
      .split(/[,\s]+/)
      .filter(Boolean);
    i += 1;
    if (users.length === 0) throw new Error(MEMORY_USAGE);
  }
  return users;
}

/** The keys-file names that may hold `user`'s key — a known user's own
 * list, else `OPENVIKING_<USER>_KEY` — and the first one present. */
function namespaceKey(
  user: string,
  known: Readonly<Record<string, readonly string[]>>,
  readKey: (name: string) => string | null,
): { names: readonly string[]; key: string | null } {
  const names = Object.hasOwn(known, user)
    ? known[user]!
    : [`OPENVIKING_${user.toUpperCase()}_KEY`];
  return { names, key: names.map((n) => readKey(n)).find((v) => v) ?? null };
}

/**
 * The flags of `qcr memory relayout`, or the usage error. `--plan` is the
 * default and writes nothing; only an explicit `--apply` writes, and the two
 * together are refused. `--user` must name a plain namespace; without it the
 * default (the daemon's `[openviking] user`) is asked for, lazily, so a bad
 * flag is reported before any config is read. An unknown token is refused
 * rather than ignored — a mistyped `--apply` must not quietly plan instead.
 */
export function parseRelayoutArgs(
  rest: readonly string[],
  defaultUser: () => string,
): { apply: boolean; user: string } {
  let apply = false;
  let plan = false;
  let user: string | null = null;
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i]!;
    if (arg === "--apply") apply = true;
    else if (arg === "--plan") plan = true;
    else if (arg === "--user" && user === null) {
      user = String(rest[i + 1] ?? "").trim();
      i += 1;
    } else throw new Error(MEMORY_USAGE);
  }
  if (apply && plan) throw new Error(MEMORY_USAGE);
  const name = user ?? defaultUser();
  if (!NAMESPACE_RE.test(name)) throw new Error(MEMORY_USAGE);
  return { apply, user: name };
}

/**
 * `qcr memory relayout [--plan|--apply] [--user <name>]` — sort
 * one memory namespace (default: the daemon's, `[openviking] user`) into the
 * memory layout (src/memory/layout.ts). `--plan` (the default) prints where every entry goes;
 * `--apply` carries the plan out and reads the store again to show what is
 * left — idempotent, so a second `--apply` plans nothing. Run from the PC
 * that holds the keys, over the memory forward, like `reembed`; the daemon
 * never runs it. Nothing is deleted: a move leaves a retired stub, a
 * retirement is a tag.
 */
export async function cmdMemoryRelayout(rest: string[]): Promise<number> {
  const { apply, user } = parseRelayoutArgs(rest, () => loadConfig().openviking.user);
  const [
    { USER_KEY_ENV, keysFileReader, tuiMemoryBaseUrl },
    { keysFilePath },
    { OpenVikingClient },
    { OpenVikingStore },
    { runRelayout },
  ] = await Promise.all([
    import("./tui/memory.js"),
    import("./tui/companion.js"),
    import("./openviking/client.js"),
    import("./openviking/store.js"),
    import("./openviking/relayout.js"),
  ]);
  const keysFile = keysFilePath(process.env);
  const readKey = keysFileReader(keysFile);
  const { names, key } = namespaceKey(user, USER_KEY_ENV, readKey);
  if (!key) {
    console.log(`no key for the ${user} namespace in ${keysFile} (${names.join(" or ")})`);
    return 1;
  }
  const base = tuiMemoryBaseUrl(process.env);
  const client = new OpenVikingClient({ baseUrl: base, apiKey: key, user, timeoutMs: 30_000 });
  // Every read is a fresh, full one: the plan must describe the store as it
  // is now, not a cached sweep.
  const store = new OpenVikingStore({ client, cacheTtlMs: 0, fullRefreshMs: 0 });
  console.log(`${apply ? "applying" : "planning"} the relayout of ${user} memory through ${base}`);
  const out = await runRelayout(store, { apply, log: (line) => console.log(line) });
  return out.ok ? 0 : 1;
}

const SETUP_USAGE = "usage: qcr setup [validate [<profile>] | commit]";

/**
 * `qcr setup` — set up the reviewed repo with the companion.
 *   qcr setup                     ask the companion to run its setup skill (an
 *                                 inject into its column; open `qcr tui`)
 *   qcr setup validate [profile]  the daemon's own check of a repo profile as
 *                                 it is on disk — for a direct edit
 *   qcr setup commit              carry out the profile commits setup asked
 *                                 for (the TUI does this on its own timer),
 *                                 retrying any whose git step failed
 */
export async function cmdSetup(rest: string[]): Promise<number> {
  const sub = rest[0];
  // Every verb is refused with a token it does not take, before anything
  // runs: `commit` writes the config repo, so `commit --help` must never
  // read as `commit`.
  if (sub === "commit" && rest.length !== 1) throw new Error(SETUP_USAGE);
  if (sub === "validate" && (rest.length > 2 || rest[1]?.startsWith("-")))
    throw new Error(SETUP_USAGE);
  if (sub === "validate") {
    const { checkProfile, describeCheck, readProfileTarget } = await import("./setup/profile.js");
    const home = { root: sandboxRoot(), env: process.env };
    let name = rest[1]?.trim() ?? "";
    if (name === "") {
      const t = readProfileTarget(home);
      if (t.state !== "ok") {
        console.log(`✖ ${t.error}`);
        return 1;
      }
      name = t.named;
    }
    if (name === "") {
      console.log("the live config names no repo profile — name one: qcr setup validate <profile>");
      return 1;
    }
    const check = checkProfile(home, name);
    console.log(describeCheck(name, check));
    return check.ok ? 0 : 1;
  }
  if (sub === "commit") {
    const { commitRequestedProfiles, commitLine } = await import("./tui/setupentry.js");
    // The operator's own run: a commit whose git step failed is tried again.
    const results = commitRequestedProfiles(process.env, { retryFailed: true });
    if (results.length === 0) console.log("no profile commits waiting");
    for (const r of results) console.log(commitLine(r));
    return results.some((r) => r.state === "failed" || r.state === "refused") ? 1 : 0;
  }
  if (sub !== undefined) throw new Error(SETUP_USAGE);
  const { requestSetup, commitRequestedProfiles, commitLine } = await import("./tui/setupentry.js");
  const { companionInjectDir } = await import("./tui/companion.js");
  const cfg = loadConfig();
  for (const r of commitRequestedProfiles()) console.log(commitLine(r));
  const file = requestSetup({
    injectDir: companionInjectDir(cfg.companion),
    repoDir: cfg.companion.repo_dir,
    timeZone: cfg.ops.timezone,
  });
  if (!cfg.companion.enabled) {
    console.log(
      `the request is queued (${file}), but [companion] enabled = false — the companion never starts, so nothing ` +
        "picks it up until you turn it on. Setup runs in the companion.",
    );
    return 1;
  }
  console.log(
    `asked the companion to set up ${cfg.github.repo} (${file}).\n` +
      "Open `qcr tui` — the companion column picks it up (at its next start, if it is not running) and walks you through " +
      "the survey and the interview. Nothing reaches PR reviews until you deploy the profile it writes.",
  );
  return 0;
}

export const ARCHIVE_USAGE =
  "usage: qcr archive status [--plan] [--json] | qcr archive run | qcr archive restore <pr> | " +
  "qcr archive extract <pr> --to <dir>";

/** `qcr archive` arguments. An unknown token is refused, so a
 * mistyped `--plan` cannot quietly print the block alone. */
export type ArchiveArgs =
  | { verb: "status"; plan: boolean }
  | { verb: "run" }
  | { verb: "restore"; pr: number }
  | { verb: "extract"; pr: number; to: string };

export function parseArchiveArgs(rest: readonly string[]): ArchiveArgs {
  const prOf = (v: string | undefined): number => {
    const n = Number(v);
    if (v === undefined || !/^[1-9]\d*$/.test(v) || !Number.isSafeInteger(n))
      throw new Error(ARCHIVE_USAGE);
    return n;
  };
  switch (rest[0]) {
    case "status": {
      let plan = false;
      for (const a of rest.slice(1)) {
        if (a === "--plan") plan = true;
        else throw new Error(ARCHIVE_USAGE);
      }
      return { verb: "status", plan };
    }
    case "run":
      if (rest.length !== 1) throw new Error(ARCHIVE_USAGE);
      return { verb: "run" };
    case "restore":
      if (rest.length !== 2) throw new Error(ARCHIVE_USAGE);
      return { verb: "restore", pr: prOf(rest[1]) };
    case "extract": {
      const pr = prOf(rest[1]);
      if (rest.length !== 4 || rest[2] !== "--to" || !rest[3] || rest[3].startsWith("-"))
        throw new Error(ARCHIVE_USAGE);
      return { verb: "extract", pr, to: rest[3] };
    }
    default:
      throw new Error(ARCHIVE_USAGE);
  }
}

/**
 * `qcr archive …`:
 *   - `status [--plan] [--json]` — read-only, in this process. The daemon's
 *     status.json `archive` block, the archive ledger (`archive_prs`) — and
 *     with `--plan`, a plan computed HERE, now (worker leases asked in this container;
 *     the daemon's in-flight births are not visible from a CLI, and the daemon
 *     re-checks them before anything moves). Moves nothing.
 *   - `run`, `restore <pr>` — the operator's two verbs: ONE command file
 *     written as root into the sealed `commands/operator/` (the kill switch's
 *     channel), confirmed by the daemon's own result file. The daemon runs
 *     them under the archiver's strict mutex.
 *   - `extract <pr> --to <dir>` — read-only over the archive: the PR's
 *     archive decompressed into a scratch dir, every byte sha-verified, never
 *     into a live tree. Runs where the archive is (the container).
 */
async function cmdArchive(rest: readonly string[], json: boolean): Promise<number> {
  const args = parseArchiveArgs(rest);
  const cfg = loadConfig();
  if (args.verb === "run" || args.verb === "restore") {
    const { runnerFor } = await import("./tui/remote.js");
    const { ArchiveOpSender, renderArchiveOp } = await import("./tui/archiveops.js");
    const routed = await operatorConfig(cfg);
    const cmd: import("./tui/archiveops.js").ArchiveOpCommand =
      args.verb === "run"
        ? { command: "archive-run" }
        : { command: "archive-restore", pr: args.pr };
    if (!json) {
      await resolveLayout(routed.tui, runnerFor(routed.tui));
      console.log(
        `${cmd.command}${"pr" in cmd ? ` ${cmd.pr}` : ""} → ${routed.tui.ssh_host}:${remoteSandboxRoot(routed.tui)}/commands/operator/`,
      );
    }
    const res = await new ArchiveOpSender(routed.tui, runnerFor(routed.tui)).send(cmd);
    if (json) console.log(JSON.stringify(res));
    else for (const line of renderArchiveOp(cmd, res)) console.log(line);
    return res.ok ? 0 : 1;
  }
  const root = sandboxRoot();
  const { archivePolicy } = await import("./archive/archiver.js");
  const policy = archivePolicy(cfg.archive);
  if (args.verb === "extract") {
    const { extractPr } = await import("./archive/extract.js");
    const res = await extractPr({
      root,
      sessionsRoot: join(root, cfg.pi.session_dir),
      pr: args.pr,
      to: args.to,
      bytesPerS: policy.maxBytesPerS,
    });
    if (json) console.log(JSON.stringify(res));
    else if (!res.ok) console.log(`✖ refused: ${res.reason}`);
    else {
      const written = res.files.filter((f) => f.outcome === "written").length;
      console.log(
        `✓ pr-${args.pr} extracted to ${res.dir}: ${res.files.length} file(s) verified by sha256 ` +
          `(${written} written, ${res.files.length - written} already there)` +
          (res.copied.length > 0 ? `; copied as they are: ${res.copied.join(", ")}` : ""),
      );
      for (const e of res.errors) console.log(`✖ ${e.path}: ${e.error}`);
    }
    return res.ok && res.errors.length === 0 ? 0 : 1;
  }
  const statusPath = join(stateDir(), "status.json");
  const { archiveLedgerSummary, archiveStatusJson, readArchiveBlockFile, renderArchiveReport } =
    await import("./archive/report.js");
  const { block, statusNote, archiveRead } = readArchiveBlockFile(statusPath);
  const store = openStore();
  try {
    const ledger = archiveLedgerSummary(store);
    let plan: import("./archive/plan.js").ArchivePlan | null = null;
    if (args.plan) {
      const { computePlan } = await import("./archive/plan.js");
      const { createWorkerLiveness } = await import("./workerliveness.js");
      const { runDirOf } = await import("./ipc/capability.js");
      const workers = createWorkerLiveness({ runDir: runDirOf(stateDir()) });
      const { piGlobalSessionsDir } = await import("./archive/piglobal.js");
      plan = await computePlan({
        store,
        root,
        sessionsRoot: join(root, cfg.pi.session_dir),
        now: () => new Date(),
        afterDays: cfg.archive.after_days,
        eventsAfterDays: cfg.archive.events_after_days,
        liveSessions: async () => workers.liveSessions(),
        // This process's home: run in the container, the pihome volume.
        piGlobalDir: piGlobalSessionsDir(),
      });
    }
    if (json)
      console.log(
        JSON.stringify(archiveStatusJson({ block, archiveRead, statusNote, ledger, policy, plan })),
      );
    else console.log(renderArchiveReport({ block, statusNote, ledger, policy, plan }));
    return 0;
  } finally {
    store.close();
  }
}

/** Takes the global `--json` flag out of `argv`. `qcr message` carries free
 * text, so a `--json` among its words stays words and the flag is not read. */
export function splitJsonFlag(argv: string[]): { json: boolean; argv: string[] } {
  if (argv[0] === "message") return { json: false, argv };
  return { json: argv.includes("--json"), argv: argv.filter((a) => a !== "--json") };
}

export async function main(rawArgv: string[]): Promise<void> {
  // `qcr --schema N <verb>`, as the bin's front door reads it (src/schemaflag.ts):
  // the image's wrapper comes in here, not through src/qcrbin.ts.
  const schema = parseSchemaFlag(rawArgv);
  if (schema.kind === "refused") {
    console.error(schema.line);
    process.exitCode = schema.code;
    return;
  }
  const { json, argv } =
    schema.kind === "ok" ? { json: true, argv: schema.argv } : splitJsonFlag(rawArgv);
  // A GitHub token handed over as a file (packages/pi-plugin/src/ghcred.ts) is read and
  // unlinked here, before any verb can start a pi or bash child. A file that
  // is named but cannot be taken is a one-line failure, never a stack trace.
  try {
    takeHandoffToken();
  } catch (err) {
    const error = `the GitHub token handoff failed: ${err instanceof Error ? err.message : String(err)}`;
    if (json) console.log(JSON.stringify({ error }));
    else console.error(`qcr: ${error}`);
    process.exitCode = 1;
    return;
  }
  const [cmd, ...rest] = argv;
  switch (cmd) {
    case "checklist": {
      const { cmdChecklist } = await import("./cliops.js");
      process.exitCode = await cmdChecklist();
      return;
    }
    case "compare": {
      const prs = rest.map(Number);
      if (prs.length === 0 || prs.some((n) => !Number.isInteger(n)))
        throw new Error("usage: qcr compare <pr-number...>");
      const { cmdCompare } = await import("./cliops.js");
      process.exitCode = await cmdCompare(prs);
      return;
    }
    case "metrics": {
      const prIdx = rest.indexOf("--pr");
      const pr = prIdx >= 0 ? Number(rest[prIdx + 1]) : null;
      if (pr !== null && !Number.isInteger(pr))
        throw new Error("usage: qcr metrics [--pr <pr-number>] [--json]");
      return cmdMetrics(pr, json);
    }
    case "backfill": {
      const { dryRun, limit } = parseBackfillArgs(rest);
      return cmdBackfill(dryRun, limit, json);
    }
    case "history": {
      process.exitCode = await cmdHistory(rest);
      return;
    }
    case "outcomes": {
      process.exitCode = await cmdOutcomes(rest, json);
      return;
    }
    case "lessons": {
      process.exitCode = await cmdLessons(rest, json);
      return;
    }
    case "regression": {
      process.exitCode = await cmdRegression(rest, json);
      return;
    }
    case "status":
      return cmdStatus();
    case "spend":
      return cmdSpend();
    case "today": {
      // The operations day: [ops] timezone defines whose calendar day it is.
      const timeZone = loadConfig().ops.timezone;
      if (json) {
        const store = openStore();
        try {
          console.log(JSON.stringify(todayJson(store, opsDay(timeZone), timeZone)));
        } finally {
          store.close();
        }
        return;
      }
      return cmdToday(timeZone);
    }
    case "why": {
      const n = Number(rest[0]);
      if (!Number.isInteger(n)) throw new Error("usage: qcr why <pr-number> [--json]");
      if (json) {
        const store = openStore();
        try {
          const payload = whyJson(store, n, join(sandboxRoot(), "archive", `pr-${n}`));
          console.log(JSON.stringify(await enrichWhy(payload)));
        } finally {
          store.close();
        }
        return;
      }
      return cmdWhy(n);
    }
    case "events": {
      const tailIdx = rest.indexOf("--tail");
      const tail = tailIdx >= 0 ? Number(rest[tailIdx + 1]) : 40;
      if (!Number.isInteger(tail) || tail <= 0)
        throw new Error("usage: qcr events [--tail <k>] [--json]");
      return cmdEvents(tail, json);
    }
    case "tui": {
      const { runTui } = await import("./tui/index.js");
      return runTui(rest);
    }
    case "home": {
      // the home (src/home/launch.ts): the bin routes a bare `qcr` here too
      // (src/qcrbin.ts); the image's home mode reaches it through this verb
      if (rest.length > 0) throw new Error("usage: qcr home");
      const { homeRunDeps, runHome } = await import("./home/launch.js");
      // the token taken at startup, when the wrapper handed one over
      const githubToken = takeHandoffToken();
      process.exitCode = runHome({ ...homeRunDeps(sandboxRoot()), githubToken: () => githubToken });
      return;
    }
    case "companion":
      if (rest.length !== 1) throw new Error("usage: qcr companion <up|down|status|rebuild|plan>");
      return cmdCompanion(rest[0]);
    case "memory": {
      process.exitCode = await cmdMemory(rest);
      return;
    }
    case "setup": {
      // The bin's front door has these two before it comes here; the image's
      // wrapper has only this way to them.
      if (SETUP_SCHEMA_VERBS.includes(rest[0] ?? "")) {
        const { cmdSetupEngine } = await import("./setupcli.js");
        const handed = takeHandoffToken() !== null;
        process.exitCode = await cmdSetupEngine(rest, json, { githubToken: handed });
        return;
      }
      process.exitCode = await cmdSetup(rest);
      return;
    }
    case "drain": {
      process.exitCode = await cmdDrain(rest);
      return;
    }
    case "pause-pr":
    case "resume-pr":
    case "review-now": {
      // review-now: the operator's "review this PR now" — queued as a
      // human-asked round through the sealed operator channel, no label.
      process.exitCode = await cmdPrLever(cmd, rest);
      return;
    }
    case "github-token": {
      // The own-account route's token refresher (src/githubtoken.ts): gh's
      // token → <secrets>/github_token, 0600, and with --push the server's
      // copy over ssh. The crontab entry runs this.
      // `check` says whether that file signs in (the wizard asks a server's
      // daemon container).
      // The bin's front door routes the verb itself (the crontab runs it
      // there); this is the same verb for the image, whose `qcr` comes in here.
      const { cmdGithubToken } = await import("./githubtoken.js");
      process.exitCode = await cmdGithubToken(rest);
      return;
    }
    case "message": {
      process.exitCode = await cmdMessage(rest);
      return;
    }
    case "archive": {
      process.exitCode = await cmdArchive(rest, json);
      return;
    }
    case "live": {
      // A review's LiveEvent log as a transcript (src/livecli.ts). Usage
      // errors are its own exit code 2.
      const { runLive } = await import("./livecli.js");
      const { liveContainersFromEnv, processAlive } = await import("./reviewdetach.js");
      const { stateHome } = await import("./install.js");
      process.exitCode = await runLive(rest, json, {
        home: join(stateHome(), "review", "detached"),
        liveContainers: () => liveContainersFromEnv(process.env),
        now: Date.now,
        out: (l) => console.log(l),
        sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
        // a run's pid, only while it is the process its launch started
        alive: processAlive,
      });
      return;
    }
    case "scan": {
      // Scan stage 1 and 2, the companion's scan tools as a scriptable verb
      // (src/scancli.ts). Usage errors are its own exit code 2.
      const { cmdScan } = await import("./scancli.js");
      process.exitCode = await cmdScan(rest, json);
      return;
    }
    case "review": {
      // A daemonless review in the terminal (src/reviewcli.ts). Usage errors
      // are its own exit code 2.
      const { cmdReview } = await import("./reviewcli.js");
      const { openReviewMemoryPortAt } = await import("./reviewmemory.js");
      process.exitCode = await cmdReview(rest, json, { memory: openReviewMemoryPortAt });
      return;
    }
    case "open": {
      // A finished review session in pi's own UI (src/opencli.ts). Usage
      // errors are its own exit code 2.
      const { cmdOpen } = await import("./opencli.js");
      process.exitCode = await cmdOpen(rest, json);
      return;
    }
    case "version": {
      // The install's identity for a plugin: image version, JSON schema
      // versions, pi pin (src/version.ts). Needs no config and no state.
      const { cmdVersion } = await import("./version.js");
      return cmdVersion(json);
    }
    case "model": {
      // Which model reviews run on here, and how to change it (src/modelcli.ts).
      // The bin's front door routes the verb itself; this is the same verb for
      // the image, whose `qcr` comes in here. Needs no state.
      const { runModelCli } = await import("./modelcli.js");
      process.exitCode = await runModelCli(rest, json);
      return;
    }
    case "install": {
      process.exitCode = cmdInstall(rest);
      return;
    }
    case "config": {
      // Load a config home the way the daemon boots, print every error
      // (src/configcheck.ts); the VM updater runs it on the staged home.
      const { cmdConfig } = await import("./configcheck.js");
      process.exitCode = cmdConfig(rest, json, {
        defaultConfig: () => {
          const located = locateConfig();
          return { home: located.home, file: located.path };
        },
      });
      return;
    }
    case "takeover":
    case "debug-round":
    case "release": {
      process.exitCode = await cmdTakeover(cmd, rest);
      return;
    }
    default:
      console.log(
        "usage: qcr <version|model [use <provider[/model]>|reset]|config check [--config-home <dir>]|home|setup [validate [<profile>]|commit]|status|spend|today|why <n>|metrics [--pr <n>]|events|takeover <n>|debug-round <n>|release <n>|tui [pr|overseer]|drain <on [--hold]|off>|pause-pr <pr> [--reason <text>]|resume-pr <pr>|review-now <pr> [--security]|github-token sync [--gh <path>] [--login <login>] [--push <ssh alias>] [--secrets-dir <dir>]|message <pr> [--may-post] <text...>|archive <status [--plan]|run|restore <pr>|extract <pr> --to <dir>>|install <where|migrate>|" +
          "companion <up|down|status|rebuild>|review [start|status|stop|branch|--uncommitted|--diff FILE|-|<PR number|URL>] [--repo OWNER/NAME] [--base REF] [--preview] [--key K] [--limit USD] [--model PROVIDER/MODEL] [--security] [--json]|live [RUN_ID|DIR] [--lens ID] [--round N] [--follow] [--json]|open [RUN_ID|DIR|FILE.jsonl|scan[:RUN]|pr N [--round R]] [--lens ID] [--write] [--print]|scan <preview|start|status|stop|findings|matches|match|suggestions|stage2 propose|stage2 start|threat-model propose|threat-model start|dismiss|units show|units propose|units adjust|units save|login|doctor|rebuild> [--model PROVIDER/MODEL]|memory reembed [--user <name>]|memory relayout [--plan|--apply]|backfill [--dry-run] [--limit <n>]|history <digest|pull>|outcomes [--days <n>] [--capture [--read-github]]|lessons [mine|shadow-report [--days <n>]|off|on|suppress <id>|unsuppress <id>]|checklist|compare <pr...>|" +
          "regression --set <path> [--clone <path>] [--change <name>] [--limit <n>] [--out <path>]>",
      );
      // A bare `qcr` (or an explicit help) is a usage request; anything else
      // here is an unknown command, which must not look like success.
      if (cmd !== undefined && !["help", "--help", "-h"].includes(cmd)) process.exitCode = 1;
      loadConfig(); // surface config errors early even on bad usage
  }
}

if (isEntryModule(process.argv[1], fileURLToPath(import.meta.url))) {
  // The image's `qcr` wrapper comes in here, not through src/qcrbin.ts: a
  // config that does not load is one line and exit 1, as the bin says it.
  const args = process.argv.slice(2);
  const verb = args.find((a) => a !== "--json");
  void runRefusingConfig(verb === undefined ? "qcr" : `qcr ${verb}`, () => main(args));
}
