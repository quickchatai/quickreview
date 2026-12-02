// The regression REPLAY and the `qcr regression` entrypoint.
//
// `src/regression.ts` is the instrument: it selects cases, scores them and
// writes the investigation. It deliberately has ZERO imports — it cannot reach
// the daemon, a GitHub adapter or the gate even by accident, and
// `tests/regression.test.ts` pins that emptiness. The replay it needs is
// therefore INJECTED, and this module is what injects it. The dependency runs
// one way only: replay.ts → regression.ts, never back.
//
// ---- WHY A REPLAY IS NOT A POSTING PATH -------------------------------------
//
// The obvious way to make the reviewer look at an old PR is the `qcr compare` route:
// label it and let the live daemon dispatch a round. That route ends at
// `createReview` through the MutationGate — it is the production posting path,
// and pointing it at 40 merged PRs would post 40 reviews to real authors on
// PRs whose work finished months ago. It is FORBIDDEN as a replay mechanism,
// and nothing here uses it: this module holds no adapter, no gate constructor,
// no token minting and no HTTP client, and it never labels anything.
//
// What it does instead: for each case it checks the recorded head out into a
// SCRATCH tree of its own, spawns a throwaway pi session whose whole contract
// is "read this tree and write one JSON file", waits for that file, and kills
// the session. Five layers keep that from becoming a post, in descending order
// of strength — the first three are structural in code, the last two are the
// session's environment:
//
//   1. **No mutation surface in this process.** Nothing here imports `gate.js`,
//      `github.js`, `githubAuth.js`, `posting.js`, `daemon.js`, `wire.js` or
//      `reconcile.js`; there is no `fetch`, no token, no `addLabel`. Pinned by
//      `tests/replay.test.ts` reading this file's own source, the same way the
//      regression module's emptiness is pinned.
//   2. **`assertReplaySafe` before anything happens** — the gate handed in must
//      report dry-run, every case must be a closed PR, and every case must
//      predate the contamination cutoff (rule 1; `src/regression.ts`). It runs
//      once for the whole set inside `runRegression` AND again per case here,
//      because a per-case check is what survives someone later calling
//      `ScratchReplay.replay` directly.
//   3. **The scratch tree is never the daemon's.** `assertScratchIsolation`
//      refuses a scratch root that is the sandbox root or lives under `wt/`, so
//      a replay can never reset a worktree a live round is reading.
//   4. **No sandbox script runs in a replay session.** The sanctioned posting
//      route is `scripts/post-review.sh` / `approve-pr.sh`. The replay's pi
//      is spawned with `QCR_REPLAY=1`, and under it the no-exec guard
//      (`packages/pi-plugin/extensions/bash-guard.ts`) sanctions NO script in any spelling — so
//      `cd <sandbox root> && bash scripts/post-review.sh …`, which a missing
//      `scripts/` symlink alone never stopped (`cd` is allowed), is blocked.
//      The scratch root still symlinks in only `extensions/` and
//      `state/agents` (the passes must resolve), never `scripts/`.
//   5. **No credential reaches the session.** `GH_TOKEN` is never set (rule 3),
//      and `scripts/mint-token.sh` is unreachable for the same reason as (4),
//      so bare `gh` is unauthenticated and any write fails at GitHub. Nor does
//      the reviewer MEMORY: the replay's pi loads no OpenViking extension, so
//      there is no `viking_write` into the live reviewer namespace.
//
// Layers 4–5 are honest about their own strength: they are environmental, not
// structural, and they are the reason the replay prompt still says in words
// that this session posts nothing. Layers 1–3 are the ones that cannot be
// talked around.
//
// ---- SCOPING RULE 2 ---------------------------------------------------------
//
// A replay READS. It checks out a tree and reads it; it runs no tests, no
// migrations and no application code, exactly as a review round does not. The
// git commands here are the same read-only set `worktrees.ts` uses (fetch,
// cat-file, worktree add/remove, merge-base, diff), under the same pins
// (`DAEMON_GIT_PINS`: no hook, no fsmonitor, no `ext::`), so the clone a case
// is checked out of runs nothing of its own; and nothing pushes: the
// upstream repo is only ever fetched from.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { githubCloneDir, type Config } from "./config.js";
import { buildPassPlan } from "./dispatch.js";
import { ecosystemFor, type Ecosystem } from "@quickchatai/pi-quickreview/src/ecosystem.js";
import type { HeuristicsExtension } from "@quickchatai/pi-quickreview/src/heuristics.js";
import { homeProfileLookup } from "./install.js";
import { DAEMON_PIHOME_DIR, baseCloneDir, operatorDir, operatorReportsDir } from "./homes.js";
import { findCiLinters, type CiLinter } from "@quickchatai/pi-quickreview/src/lintconfig.js";
import {
  loadProfileEcosystem,
  loadProfileHeuristics,
} from "@quickchatai/pi-quickreview/src/profiles.js";
import { findStyleGuide } from "@quickchatai/pi-quickreview/src/styleguide.js";
// Type-only, erased at build: `buildPassPlan` takes the file list shape the
// files API returns, and this module builds one out of a local `git diff`.
import type { PrFileEntry } from "./github.js";
import { ENGINE_VOCAB } from "@quickchatai/pi-quickreview/src/launchvocab.js";
import { renderPassPlan } from "@quickchatai/pi-quickreview/src/templates.js";
import type { ExecFn } from "./tmux.js";
import { pinnedGitEnv } from "./worktrees.js";
import type { PassPlanEntry } from "@quickchatai/pi-quickreview/src/types.js";
import { parseUnifiedDiff } from "@quickchatai/pi-quickreview/src/unifieddiff.js";
import {
  assertReplaySafe,
  parseCaseSet,
  ReplayRefused,
  runRegression,
  type CaseSet,
  type RegressionCase,
  type RegressionRun,
  type ReplayGate,
  type SandboxFinding,
} from "./regression.js";

/** The replay cannot run on this machine at all (no pi, no tmux, no clone).
 * Distinct from `ReplayRefused`, which is a SAFETY refusal: this one means
 * "run it where pi lives", the same answer `npm run smoke:session` gives. */
export class ReplayUnavailable extends Error {}

// ---- the seam ----------------------------------------------------------------

export interface ExecOut {
  code: number;
  stdout: string;
  stderr: string;
}

/**
 * Everything the replay does to the world. One interface so a test drives the
 * whole mechanism with no git, no tmux and no pi — and so the production
 * implementation is small enough to read in one screen (`nodeReplayIo`).
 */
export interface ReplayIo {
  exec(bin: string, args: string[], opts: { cwd?: string; timeoutMs?: number }): Promise<ExecOut>;
  spawnSession(name: string, systemPrompt: string, model: string): Promise<void>;
  injectOrder(name: string, body: string): Promise<void>;
  killSession(name: string): Promise<void>;
  exists(path: string): boolean;
  planningInputs(tree: string): {
    ecosystem: Ecosystem;
    heuristics: HeuristicsExtension;
    styleGuide: readonly string[];
    ciLinters: readonly CiLinter[];
  };
  readFile(path: string): string | null;
  writeFile(path: string, body: string): void;
  mkdirp(path: string): void;
  rm(path: string): void;
  /** Link `link` to `target`; a failure is not fatal and comes back as its
   * reason, for the replay's log. */
  linkDir(target: string, link: string): string | void;
  sleep(ms: number): Promise<void>;
  now(): number;
}

export interface ScratchReplayOptions {
  /** The gate this replay was handed. Checked, never used to mutate. */
  gate: ReplayGate;
  cfg: Config;
  /** The live sandbox root — read for the base clone, `extensions/` and the
   * built `state/agents`. Never written to. */
  sandboxRoot: string;
  /** Where the replay's trees, prompts and findings live. */
  scratchRoot: string;
  io: ReplayIo;
  /** The base clone the worktrees hang off. Defaults to the same clone
   * `worktrees.ts` maintains: `<sandboxRoot>/<githubCloneDir(cfg.github)>`, or
   * where a package-manager install keeps it (src/homes.ts `baseCloneDir`). */
  baseClone?: string;
  /** The branch PRs of this era targeted, for the diff base. Defaults to
   * `[github] base_branch`. */
  baseBranch?: string;
  model?: string;
  /** How long one case's session gets before the replay gives up on it and
   * returns nothing. Nothing is scored VACUOUS, which reads as a HARNESS
   * fault in the report — which is what a timeout is. */
  timeoutMs?: number;
  pollMs?: number;
  /** Discriminates this run's session names and scratch dirs. */
  runId?: string;
  log?: (line: string) => void;
}

const DEFAULTS = {
  timeoutMs: 20 * 60_000,
  pollMs: 5_000,
};

// ---- isolation ---------------------------------------------------------------

/**
 * Refuse a scratch root that could collide with the live daemon.
 *
 * The daemon's worktrees are `<root>/wt/pr-<n>` and a round in flight is
 * reading one. A replay that checked an old sha out into that path would
 * silently move the tree under a live lens pass — so the scratch root may be
 * neither the sandbox root itself nor anything under `wt/`: the one under the
 * root, nor the one the daemon really keeps, which for a package-manager
 * install is in its daemon home (src/homes.ts `operatorDir`).
 */
export function assertScratchIsolation(scratchRoot: string, sandboxRoot: string): void {
  const scratch = resolve(scratchRoot);
  const root = resolve(sandboxRoot);
  if (scratch === root) {
    throw new ReplayRefused(
      "regression replay refused: the scratch root is the sandbox root — a replay never writes into the daemon's own tree.",
    );
  }
  for (const wt of new Set([join(root, "wt"), resolve(operatorDir(root, "wt"))])) {
    if (scratch === wt || scratch.startsWith(`${wt}/`)) {
      throw new ReplayRefused(
        `regression replay refused: the scratch root ${scratch} is inside the daemon's worktree area ${wt} — a live round is reading those trees.`,
      );
    }
  }
}

// ---- the findings file -------------------------------------------------------

/** The file the replay session writes, relative to its case dir. */
export const FINDINGS_FILE = "findings.json";

function num(v: unknown): number | undefined {
  if (typeof v === "number" && Number.isFinite(v)) return Math.trunc(v);
  if (typeof v === "string" && /^\d+$/.test(v.trim())) return Number(v.trim());
  return undefined;
}

/**
 * Parse what the session wrote into the shape the scorer reads.
 *
 * Tolerant the way verdict parsing is (a bare array is accepted, digit strings
 * coerce, an unknown extra key is ignored) and silent about entries it cannot
 * use — but never inventive: an entry with no path or no text is dropped
 * rather than guessed at, because a fabricated sandbox finding would score as
 * agreement the reviewer never reached.
 */
export function parseReplayFindings(raw: unknown): SandboxFinding[] {
  const rows = Array.isArray(raw)
    ? raw
    : typeof raw === "object" &&
        raw !== null &&
        Array.isArray((raw as { findings?: unknown }).findings)
      ? (raw as { findings: unknown[] }).findings
      : [];
  const out: SandboxFinding[] = [];
  for (const row of rows) {
    if (typeof row !== "object" || row === null) continue;
    const r = row as Record<string, unknown>;
    const path = typeof r.path === "string" ? r.path.trim() : "";
    const text = typeof r.text === "string" ? r.text : typeof r.body === "string" ? r.body : "";
    if (!path || !text.trim()) continue;
    const line = num(r.line) ?? num(r.end_line);
    const tag = typeof r.tag === "string" && r.tag.trim() ? r.tag.trim() : undefined;
    out.push({ path, text, ...(line !== undefined ? { line } : {}), ...(tag ? { tag } : {}) });
  }
  return out;
}

// ---- the prompts -------------------------------------------------------------

/** The replay session's system prompt. Short on purpose: this session is not a
 * reviewer conversation, it owns no PR, it has no ledger and no verdict, and
 * the one thing it must not do is act like one. */
export function replaySystemPrompt(): string {
  return [
    "# Regression replay session",
    "",
    "You are a THROWAWAY session in an offline regression harness. You are not",
    "reviewing a live pull request and you own no conversation.",
    "",
    "Absolute rules for this session:",
    "",
    "- **Post nothing, anywhere.** No review, no comment, no reply, no label, no",
    "  approval. There is no PR waiting for you: every tree you are given belongs",
    "  to a pull request that was merged or closed long ago, and a comment on one",
    "  would reach real people about finished work. There is no posting script in",
    "  this working directory and no credential in this environment; that is",
    "  deliberate, and trying to route around it is the one thing that turns this",
    "  harness into the incident it was built to avoid.",
    "- **Read only** (scoping rule 2). Read the tree, the diff and the history.",
    "  Never run the project's tests, migrations, build or application code.",
    "- **Write exactly one file**, the findings JSON named in the order below.",
    "  No verdict file, no ledger, no memory write, no findings record.",
    "",
    "Your output is a list of the findings the reviewer WOULD have raised on this",
    "diff. Say nothing you could not evidence from the tree in front of you: an",
    "invented finding scores as agreement the reviewer never reached, which is",
    "worse for this harness than an empty list.",
    "",
  ].join("\n");
}

export interface ReplayOrderArgs {
  c: RegressionCase;
  treePath: string;
  findingsPath: string;
  /** The round's pass plan as `buildPassPlan` made it: each row's agent
   * variant, and a sweep row's files, are part of what a round runs. */
  plan: PassPlanEntry[];
  /** Files the sweep cap left out of the plan. */
  unswept?: string[];
  behaviourUnread?: string[];
  baseSha: string;
  changedFiles: number;
  /** True when the diff base could not be resolved — the session is told so
   * rather than left to assume the empty file list meant an empty PR. */
  degradedDiff: boolean;
}

/** The order injected into the replay session. */
export function replayOrder(a: ReplayOrderArgs): string {
  const L: string[] = [];
  L.push(`# Regression replay — PR #${a.c.pr} @ ${a.c.headSha}`);
  L.push("");
  L.push(
    `Worktree: \`${a.treePath}\` (detached at \`${a.c.headSha}\`, the exact head the human review was made against).`,
  );
  L.push(
    a.degradedDiff
      ? "Diff base: **could not be resolved**. Work out the PR's own changes from the history yourself; do NOT assume the change is empty."
      : `Diff base: \`${a.baseSha}\` — \`git diff ${a.baseSha} ${a.c.headSha}\` is this PR's change (${a.changedFiles} file(s)).`,
  );
  L.push("");
  // The replay session's pi loads the lens tools (`extensions/cli/lens.ts`,
  // `nodeReplayIo`), not the retired `subagent`: the order names the tools it has.
  L.push(
    `Run these lens passes against that tree with the \`${ENGINE_VOCAB.lens}\` tool, exactly as a review round would — each row's lens, over its row's files when it names some:`,
  );
  L.push("");
  // `sweep`: a replay carries no prior findings, so the split note says
  // nothing about where one goes.
  L.push(
    renderPassPlan(a.plan, a.unswept ?? [], {
      sweep: true,
      behaviourUnread: a.behaviourUnread,
      vocab: ENGINE_VOCAB,
    }),
  );
  L.push("");
  L.push("Then write the surviving findings — the ones that would actually have been posted — to:");
  L.push("");
  L.push(`\`${a.findingsPath}\``);
  L.push("");
  L.push("```json");
  L.push('{ "pr": ' + a.c.pr + ', "head_sha": "' + a.c.headSha + '", "findings": [');
  L.push(
    '  { "path": "app/x.py", "line": 42, "tag": "[blocker]", "text": "the finding, in the words you would have posted" }',
  );
  L.push("] }");
  L.push("```");
  L.push("");
  L.push(
    "`line` is the line on the head side. An empty `findings` array is a legitimate answer and is recorded as one.",
  );
  L.push("");
  L.push(
    "Post NOTHING. Write no verdict file. When the JSON file is on disk you are done — stop and wait.",
  );
  L.push("");
  return L.join("\n");
}

// ---- the replay ---------------------------------------------------------------

export class ScratchReplay {
  private readonly o: Required<Omit<ScratchReplayOptions, "log">> & { log: (line: string) => void };

  constructor(opts: ScratchReplayOptions) {
    assertScratchIsolation(opts.scratchRoot, opts.sandboxRoot);
    this.o = {
      ...opts,
      // Both derive from [github] — the clone dir from the repo slug
      // (githubCloneDir), the branch from base_branch — so the replay reads
      // the same clone worktrees.ts maintains, whatever the repo is called.
      baseClone: opts.baseClone ?? baseCloneDir(opts.sandboxRoot, githubCloneDir(opts.cfg.github)),
      baseBranch: opts.baseBranch ?? opts.cfg.github.base_branch,
      model: opts.model ?? opts.cfg.models.model,
      timeoutMs: opts.timeoutMs ?? DEFAULTS.timeoutMs,
      pollMs: opts.pollMs ?? DEFAULTS.pollMs,
      runId: opts.runId ?? `${Date.now()}-${process.pid}`,
      log: opts.log ?? (() => {}),
    };
  }

  /** Per RUN and per CASE: two `qcr regression` invocations over one case set
   * must not clear each other's findings or remove each other's tree, and a
   * case is one review, so two reviews of one PR (two reviewers, or one
   * reviewer twice) keep their own order and findings for the audit. Under
   * the PR's own directory, keyed by the case's id and a short hash of what
   * tells two reviews apart. */
  caseDir(c: Pick<RegressionCase, "pr" | "id" | "reviewer" | "submittedAt" | "headSha">): string {
    const hash = createHash("sha256")
      .update(JSON.stringify([c.id, c.reviewer, c.submittedAt, c.headSha]))
      .digest("hex")
      .slice(0, 10);
    const slug = String(c.id)
      .replace(/[^A-Za-z0-9._-]+/g, "_")
      .slice(0, 80);
    return join(this.o.scratchRoot, `run-${this.o.runId}`, `pr-${c.pr}`, `case-${slug}-${hash}`);
  }

  treePath(c: Parameters<ScratchReplay["caseDir"]>[0]): string {
    return join(this.caseDir(c), "tree");
  }

  sessionName(pr: number): string {
    return `replay-${this.o.runId}-pr-${pr}`;
  }

  /**
   * Lay out the scratch root: `extensions/` and `state/agents` are symlinked in
   * (the pass agents and the no-exec guard must resolve), and `scripts/` is
   * deliberately NOT — see layer 4 in the module header.
   */
  private ensureLayout(): void {
    const { io, scratchRoot, sandboxRoot, log } = this.o;
    io.mkdirp(scratchRoot);
    io.mkdirp(join(scratchRoot, "state"));
    for (const [target, link] of [
      [join(sandboxRoot, "extensions"), join(scratchRoot, "extensions")],
      [join(sandboxRoot, "state", "agents"), join(scratchRoot, "state", "agents")],
    ] as const) {
      const failed = io.linkDir(target, link);
      // The session still starts, under-equipped: the log is what tells an
      // unproductive reviewer from one that never had its agents.
      if (failed) log(`replay: could not link ${link} -> ${target} (${failed})`);
    }
  }

  private async git(args: string[], cwd: string): Promise<ExecOut> {
    return this.o.io.exec("git", args, { cwd, timeoutMs: 120_000 });
  }

  /**
   * Materialise the case's recorded head in a scratch worktree.
   *
   * The recorded sha is the authority and there is no fallback: if it is not
   * reachable after the fetch, the replay REFUSES rather than checking out
   * whatever `refs/pull/<n>/head` points at today. Replaying a different tree
   * than the human reviewed would silently turn every score into noise.
   */
  private async prepareTree(c: RegressionCase): Promise<{
    tree: string;
    baseSha: string;
    files: PrFileEntry[];
    degraded: boolean;
    /** Why the scratch checkout failed; a session is never asked to review it. */
    checkoutFailed?: string;
  }> {
    const { io, baseClone, baseBranch } = this.o;
    if (!io.exists(join(baseClone, ".git"))) {
      throw new ReplayUnavailable(
        `regression replay: no base clone at ${baseClone}. Run this where the sandbox's clone lives (the VM container), or point --clone at one.`,
      );
    }
    const ref = `refs/qcr/replay-${c.pr}`;
    const fetched = await this.git(
      [
        "fetch",
        "--force",
        "origin",
        `+refs/pull/${c.pr}/head:${ref}`,
        `+refs/heads/${baseBranch}:refs/remotes/origin/${baseBranch}`,
      ],
      baseClone,
    );
    if (fetched.code !== 0) {
      this.o.log(
        `replay: could not refresh ${baseClone} (git fetch exited ${fetched.code}); replaying from what the clone already holds`,
      );
    }
    const have = await this.git(["cat-file", "-e", `${c.headSha}^{commit}`], baseClone);
    if (have.code !== 0) {
      throw new ReplayRefused(
        `regression replay refused: case ${c.id} records head ${c.headSha}, which is not reachable in ${baseClone} after fetching refs/pull/${c.pr}/head. ` +
          `Replaying a different tree than the human reviewed would score the reviewer against a diff nobody ever saw.`,
      );
    }
    const tree = this.treePath(c);
    io.mkdirp(dirname(tree));
    await this.git(["worktree", "remove", "--force", tree], baseClone);
    const added = await this.git(["worktree", "add", "--detach", tree, c.headSha], baseClone);
    if (added.code !== 0) {
      return {
        tree,
        baseSha: "",
        files: [],
        degraded: true,
        checkoutFailed:
          (added.stderr || added.stdout).trim().split("\n")[0] || `exit ${added.code}`,
      };
    }

    let baseSha = "";
    let degraded = true;
    const files: PrFileEntry[] = [];
    const mb = await this.git(
      ["merge-base", `refs/remotes/origin/${baseBranch}`, c.headSha],
      baseClone,
    );
    if (mb.code === 0 && mb.stdout.trim()) {
      baseSha = mb.stdout.trim();
      // The whole patch, not a count: lens selection reads each file's
      // status and hunks (content-triggered lenses, an added file's
      // placement), exactly as it reads the files API in a live round.
      const diff = await this.git(
        ["diff", "--no-color", "--no-ext-diff", "-M", baseSha, c.headSha],
        baseClone,
      );
      if (diff.code === 0) {
        files.push(...parseUnifiedDiff(diff.stdout));
        // A merge-committed PR's head is an ancestor of TODAY's base, so the
        // merge-base is the head itself and the diff is empty. A replayed PR
        // changed something by definition: an empty diff means the base was
        // not recovered, never that the change was empty.
        degraded = files.length === 0;
      }
    }
    return { tree, baseSha, files, degraded };
  }

  private async teardown(c: RegressionCase): Promise<void> {
    const name = this.sessionName(c.pr);
    try {
      await this.o.io.killSession(name);
    } catch {
      // A session that is already gone is the outcome we wanted.
    }
    try {
      await this.git(["worktree", "remove", "--force", this.treePath(c)], this.o.baseClone);
    } catch {
      // Leaving a scratch tree behind costs disk and nothing else; the order
      // and the findings file stay on purpose, so a run can be audited.
    }
  }

  /** One case. Never throws for an unproductive replay — an empty list is a
   * result the report reads as a harness fault, which is what it is. */
  readonly replay = async (c: RegressionCase): Promise<SandboxFinding[]> => {
    // Belt to `runRegression`'s braces: whoever calls this directly gets the
    // same three refusals.
    assertReplaySafe([c], this.o.gate);
    this.ensureLayout();
    const { io, log } = this.o;
    const dir = this.caseDir(c);
    io.mkdirp(dir);
    const findingsPath = join(dir, FINDINGS_FILE);
    io.rm(findingsPath);

    const prepared = await this.prepareTree(c);
    // From here the scratch worktree is registered: the try/finally must begin
    // IMMEDIATELY, or a throw in the order build/write (e.g. a full disk)
    // skips teardown and leaks the worktree registration.
    try {
      if (prepared.checkoutFailed !== undefined) {
        // A missing or stale tree reviewed as if it were the head would score
        // as reviewer recall; an empty result is read as the harness fault it is.
        log(
          `replay: ${c.id} worktree add failed (${prepared.checkoutFailed}) — scored VACUOUS, no session spawned`,
        );
        return [];
      }
      const inputs = io.planningInputs(prepared.tree);
      const { pass_plan, sweep_unswept, behaviour_unread } = buildPassPlan(
        this.o.cfg,
        prepared.files,
        undefined,
        inputs.ecosystem,
        inputs.heuristics,
        inputs.styleGuide,
        inputs.ciLinters,
      );
      const order = replayOrder({
        c,
        treePath: prepared.tree,
        findingsPath,
        plan: pass_plan,
        unswept: sweep_unswept,
        behaviourUnread: behaviour_unread,
        baseSha: prepared.baseSha,
        changedFiles: prepared.files.length,
        degradedDiff: prepared.degraded,
      });
      io.writeFile(join(dir, "order.md"), order);

      const name = this.sessionName(c.pr);
      await io.spawnSession(name, replaySystemPrompt(), this.o.model);
      await io.injectOrder(name, order);
      const deadline = io.now() + this.o.timeoutMs;
      let parseError: unknown;
      while (io.now() < deadline) {
        await io.sleep(this.o.pollMs);
        let raw: string | null;
        try {
          raw = io.readFile(findingsPath);
        } catch (err) {
          // Unreadable is not absent: keep polling, but name the fault if it
          // persists to the deadline.
          parseError = err;
          continue;
        }
        if (raw === null) continue;
        try {
          // A path written with the scratch tree's own prefix is the repo file
          // under it: scored repo-relative, as the human's finding is.
          const findings = parseReplayFindings(JSON.parse(raw)).map((f) =>
            f.path.startsWith(`${prepared.tree}/`)
              ? { ...f, path: f.path.slice(prepared.tree.length + 1) }
              : f,
          );
          log(`replay: ${c.id} produced ${findings.length} finding(s)`);
          return findings;
        } catch (err) {
          // Keep polling a file that may still be flushing, but preserve the
          // diagnosis if it remains invalid until the deadline.
          parseError = err;
        }
      }
      if (parseError !== undefined) {
        const detail = parseError instanceof Error ? parseError.message : "unknown parsing error";
        log(`replay: ${c.id} findings file unusable at ${findingsPath}: ${detail}`);
      }
      log(
        `replay: ${c.id} produced nothing within ${Math.round(this.o.timeoutMs / 1000)}s — scored VACUOUS`,
      );
      return [];
    } finally {
      await this.teardown(c);
    }
  };
}

// ---- the production seam ------------------------------------------------------

/**
 * The real `ReplayIo`: node's fs plus the sandbox's own pi lifecycle.
 *
 * `PiSessionManager` is rooted at the SCRATCH root so the session's cwd, inject
 * dir, prompts and session JSONLs are all scratch — but `piHome` stays the real
 * one (src/homes.ts `operatorDir`, where the daemon's sessions have it),
 * because that volume is where the model login lives and a replay must not
 * cost the login.
 */
export async function nodeReplayIo(opts: {
  cfg: Config;
  sandboxRoot: string;
  scratchRoot: string;
  /** Test seam: the process runner for git and tmux (default `nodeExec`). */
  exec?: ExecFn;
}): Promise<ReplayIo> {
  const { nodeExec, Tmux } = await import("./tmux.js");
  const { PiSessionManager } = await import("./sessions.js");
  const run: ExecFn = opts.exec ?? nodeExec;
  // Every git the replay runs carries the daemon's pins (worktrees.ts
  // `DAEMON_GIT_PINS`), whatever runner it was handed — the probe below
  // included: `worktree add` runs the clone's post-checkout hook, and a fetch
  // or diff its fsmonitor, as the CLI user, before any guarded session exists.
  const exec: ExecFn = (bin, args, o) =>
    run(bin, args, bin === "git" ? { ...o, env: pinnedGitEnv(process.env) } : o);
  // The replay's sessions live in tmux and its trees come from git: a machine
  // without either is not where a replay runs (`ReplayUnavailable`, exit 3),
  // which is said here, before a case starts, rather than as a spawn's ENOENT
  // escaping from the first case that reaches for one.
  for (const [bin, args] of [
    ["tmux", ["-V"]],
    ["git", ["--version"]],
  ] as const) {
    let why: string;
    try {
      const probe = await exec(bin, [...args], { timeoutMs: 10_000 });
      if (probe.code === 0) continue;
      why = (probe.stderr || probe.stdout).trim().split("\n")[0] || `exit ${probe.code}`;
    } catch (err) {
      why = err instanceof Error ? err.message : String(err);
    }
    throw new ReplayUnavailable(
      `regression replay: ${bin} is not available on this machine (${why}). Run this where the sandbox's sessions run (the VM container).`,
    );
  }
  // Layer 5: the throwaway session gets no memory surface. The OpenViking
  // extension would register `viking_write` under the reviewer key — the same
  // namespace live reviews read — and nothing else would stop a replay's
  // "lesson" persisting past teardown.
  class ReplaySessionManager extends PiSessionManager {
    override provisionOvCredentials(): ReturnType<
      InstanceType<typeof PiSessionManager>["provisionOvCredentials"]
    > {
      return { path: this.ovcliConfPath(), written: false, keyed: false, reason: "replay" };
    }

    override extensionPaths(): string[] {
      // The exec guard is no longer a global pi registration, so a session
      // has it only when its own argv loads it (layer 4 rides on it), and the
      // lens tools the replay order asks for ride the same argv.
      //
      // Every extension loads from the sandbox's own tree, never through the
      // scratch root (this manager's root): the scratch holds only links to
      // extensions/ and state/agents, so the core's extensions are missing
      // there, and pi's loader resolves an extension's own imports (`../`,
      // the core's package) from the path it was given, where the scratch
      // has no src/, no packages/ and no node_modules/. The extensions take
      // their inject dir, ledger and guard config from env and cwd, never
      // from where they were loaded, so the session's state stays scratch.
      // The core's extension is already outside the scratch, in the core
      // package's own directory (src/coreext.ts), and stays where it is.
      const fromSandbox = (p: string): string => {
        const rel = relative(this.root, p);
        return rel.split(/[\\/]/)[0] === ".." || isAbsolute(rel) ? p : join(opts.sandboxRoot, rel);
      };
      return [
        join(opts.sandboxRoot, "extensions", "cli", "bash-guard.ts"),
        ...super
          .extensionPaths()
          .filter((p) => !p.split(/[\\/]/).includes("openviking-pi"))
          .map(fromSandbox),
        join(opts.sandboxRoot, "extensions", "cli", "lens.ts"),
      ];
    }
  }
  const mgr = new ReplaySessionManager({
    cfg: opts.cfg,
    root: opts.scratchRoot,
    piHome: operatorDir(opts.sandboxRoot, DAEMON_PIHOME_DIR),
    tmux: new Tmux({ exec: run }),
  });
  return {
    exec,
    spawnSession: async (name, prompt, model) => {
      // Layer 4: under QCR_REPLAY the exec guard sanctions no sandbox script.
      await mgr.spawnSession(name, prompt, model, { QCR_REPLAY: "1" });
    },
    injectOrder: async (name, body) => {
      mgr.injectFile(name, body);
    },
    killSession: (name) => mgr.tmux.killSession(name),
    exists: existsSync,
    planningInputs: (tree) => ({
      ecosystem: ecosystemFor(
        loadProfileEcosystem(opts.sandboxRoot, opts.cfg.review.profile, homeProfileLookup()),
      ),
      heuristics: loadProfileHeuristics(
        opts.sandboxRoot,
        opts.cfg.review.profile,
        homeProfileLookup(),
      ),
      styleGuide: findStyleGuide(tree),
      ciLinters: findCiLinters(tree),
    }),
    readFile: (p) => {
      try {
        return readFileSync(p, "utf8");
      } catch (err) {
        // Only an absent file is "not written yet"; a permission or I/O
        // failure is a filesystem fault the replay says so about.
        if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return null;
        throw err;
      }
    },
    writeFile: (p, body) => {
      mkdirSync(dirname(p), { recursive: true });
      writeFileSync(p, body);
    },
    mkdirp: (p) => mkdirSync(p, { recursive: true }),
    rm: (p) => rmSync(p, { force: true, recursive: true }),
    linkDir: (target, link) => {
      if (existsSync(link)) return;
      mkdirSync(dirname(link), { recursive: true });
      try {
        symlinkSync(target, link, "dir");
      } catch (err) {
        // A filesystem without symlinks leaves the session under-equipped
        // rather than unstartable — the same degradation rule the entrypoints
        // follow for a missing skills dir.
        return err instanceof Error ? err.message : String(err);
      }
    },
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    now: () => Date.now(),
  };
}

// ---- `qcr regression` ---------------------------------------------------------

export interface RegressionArgs {
  /** The case set to replay. Required: there is no default (`runRegressionCli`). */
  setPath?: string;
  /** Base clone to take the case trees out of. Defaults to the sandbox's own
   * reviewed-repo clone — named here so a machine without one can still run
   * the harness against a clone it does have. */
  clonePath?: string;
  changeUnderTest?: string;
  limit?: number;
  outPath?: string;
  json: boolean;
}

const REGRESSION_USAGE =
  "usage: qcr regression --set <path> [--clone <path>] [--change <name>] [--limit <n>] [--out <path>] [--json]";

/** Why `qcr regression` takes no default set: the one committed set
 * (tests/fixtures/regression-cases.json) is SYNTHETIC — invented PRs and heads
 * that exist in no repository, there to exercise the instrument — so a run
 * over it could only fetch the reviewed repo's unrelated PRs and refuse. */
export const NO_DEFAULT_SET =
  "qcr regression needs --set <path>: a case set built from the reviewed repository's own past reviews " +
  "(scripts/build-regression-set.mjs, in a checkout). The committed tests/fixtures/regression-cases.json is " +
  "a synthetic fixture whose PRs and heads exist in no repository, so it can never replay.";

/** Flag parsing, split out so it is testable without a config or a clone. */
export function parseRegressionArgs(rest: string[], json: boolean): RegressionArgs {
  const usage = (why?: string): Error => new Error(REGRESSION_USAGE + (why ? `\n(${why})` : ""));
  // Every token is a flag this verb knows, each value flag with its operand:
  // a bound the parser dropped (`--limit` last, `--limit --out x`, `--limt 3`)
  // would otherwise run the whole case set.
  const values = new Map<string, string>();
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i]!;
    if (!["--set", "--clone", "--change", "--limit", "--out"].includes(a))
      throw usage(`unknown argument ${a}`);
    const v = rest[++i];
    if (v === undefined || v.startsWith("--")) throw usage(`${a} needs a value`);
    values.set(a, v);
  }
  const flag = (name: string): string | undefined => values.get(name);
  const limitRaw = flag("--limit");
  const limit = limitRaw === undefined ? undefined : Number(limitRaw);
  if (limit !== undefined && (!Number.isInteger(limit) || limit <= 0))
    throw usage("--limit must be a positive whole number of cases");
  return {
    ...(flag("--set") !== undefined ? { setPath: flag("--set") } : {}),
    ...(flag("--clone") !== undefined ? { clonePath: flag("--clone") } : {}),
    ...(flag("--change") !== undefined ? { changeUnderTest: flag("--change") } : {}),
    ...(limit !== undefined ? { limit } : {}),
    ...(flag("--out") !== undefined ? { outPath: flag("--out") } : {}),
    json,
  };
}

export interface RegressionCliDeps {
  /** Read + validate the case set `--set` names. */
  loadCaseSet: (path: string) => CaseSet;
  /** The gate this run is judged against. Built by the CALLER so the safety
   * assertion is about a real object rather than a sentence in a config. */
  gate: ReplayGate;
  /** Build the replay. Async so the caller can probe for pi/tmux first and
   * throw `ReplayUnavailable` with a useful message. `log` is where the
   * replay's own progress goes: stdout, or stderr under `--json`
   * (`runRegressionCli` picks it). */
  makeReplay: (
    gate: ReplayGate,
    log: (line: string) => void,
  ) => Promise<(c: RegressionCase) => Promise<SandboxFinding[]>>;
  reportPath: (ranAt: string) => string;
  writeReport: (path: string, body: string) => void;
  /** stdout: the run's answer — and, without `--json`, progress and refusals
   * too. Under `--json` it carries the one JSON document and nothing else. */
  log: (line: string) => void;
  /** stderr: under `--json`, every line that is not the JSON document — the
   * replay's progress, a refusal, an unavailable replay. */
  logErr: (line: string) => void;
  run?: typeof runRegression;
}

/** Where `qcr regression` writes its report when `--out` names no file: the
 * operator reports dir (src/homes.ts `operatorReportsDir`), a checkout's
 * reports/ or the operator state dir's (`stateDir`) for the read-only image
 * and an installed package. */
export function regressionReportPath(
  root: string,
  stateDir: string,
  ranAt: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): string {
  return join(
    operatorReportsDir(root, stateDir, env),
    `regression-${ranAt.replace(/[:.]/g, "-")}.md`,
  );
}

/**
 * `qcr regression` — run the case set and write the investigation.
 *
 * The exit code is ALWAYS 0 for a completed run, whatever it found: the module
 * has no blocking verdict and this entrypoint must not invent one by the back
 * door. The only non-zero codes are 2 (refused — a safety assertion failed, and
 * that is loud on purpose) and 3 (unavailable — run it where pi lives).
 */
export async function runRegressionCli(
  args: RegressionArgs,
  deps: RegressionCliDeps,
): Promise<number> {
  // A consumer parses stdout under --json: one document, so every other line
  // goes to stderr.
  const note = args.json ? deps.logErr : deps.log;
  if (args.setPath === undefined) {
    note(NO_DEFAULT_SET);
    return 2;
  }
  let run: RegressionRun;
  try {
    const set = deps.loadCaseSet(args.setPath);
    const cases = args.limit ? set.cases.slice(0, args.limit) : set.cases;
    // Before building anything expensive — a clone fetch, a pi session — check
    // that this run is allowed to happen at all.
    assertReplaySafe(cases, deps.gate);
    const replay = await deps.makeReplay(deps.gate, note);
    run = await (deps.run ?? runRegression)(cases, {
      replay,
      gate: deps.gate,
      ...(args.changeUnderTest !== undefined ? { changeUnderTest: args.changeUnderTest } : {}),
    });
  } catch (err) {
    if (err instanceof ReplayRefused) {
      note(String(err.message));
      return 2;
    }
    if (err instanceof ReplayUnavailable) {
      note(String(err.message));
      return 3;
    }
    throw err;
  }

  const path = args.outPath ?? deps.reportPath(run.ranAt);
  deps.writeReport(path, run.markdown);
  if (args.json) {
    deps.log(
      JSON.stringify({
        recommendation: run.recommendation,
        headline: run.headline,
        reviewer_skew: run.reviewerSkew,
        cases: run.cases.length,
        report: path,
      }),
    );
  } else {
    deps.log(`regression: ${run.recommendation} — ${run.headline}`);
    deps.log(`report: ${path}`);
  }
  return run.exitCode;
}

/** Read a case set from disk. Refuses an unreadable or malformed file
 * loudly — `parseCaseSet` already refuses an empty one. */
export function readCaseSet(path: string): CaseSet {
  return parseCaseSet(JSON.parse(readFileSync(path, "utf8")));
}
