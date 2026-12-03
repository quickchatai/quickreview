// qcr checklist / qcr compare — production wiring of the cutover harnesses. Local
// runs exercise the offline halves; the live halves (tunnel, real searches,
// live rounds) light up on the VM where the daemon and pi are running.
import {
  botAccountLogin,
  isOwnContent,
  type GithubIdentity,
} from "@quickchatai/pi-quickreview/src/identity.js";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  runChecklist,
  type ChecklistDeps,
  type HttpPost,
  type TunnelProbeDeps,
} from "./checklist.js";
import { loadConfig, sandboxRoot, webhooksEnabled, type Config } from "./config.js";
import { dispatchOnce } from "./dispatch.js";
import { isMechanicalReviewBody } from "./mechanicalreview.js";
import { zoneDateString } from "./eod.js";
import type { GateResult } from "@quickchatai/pi-quickreview/src/gate.js";
import type { FileList, GitHubAdapter, PrRef } from "./github.js";
import { readDryrunDir, runCompare, type CompareDeps, type ReviewSnapshot } from "./compare.js";
import { operatorDir, operatorReportsDir, operatorStateDir } from "./homes.js";
import { runDirOf } from "./ipc/capability.js";
import { recheckFingerprint, runRecheck } from "./recheck.js";
import { reconcileOnce } from "./reconcile.js";
import { standingVerdict } from "@quickchatai/pi-quickreview/src/standing-review.js";
import { isBotAuthor } from "./statemachine.js";
import { StateStore } from "./state.js";
import { stubSessionHooks } from "./stubs.js";
import type { RoundOrder } from "@quickchatai/pi-quickreview/src/types.js";
import { createWorkerLiveness } from "./workerliveness.js";
import { applyInterpretation, interpretEvent } from "./webhook.js";
import { buildParts, type ProductionParts } from "./wire.js";
import { APP_SECRET_FILES } from "./secretfiles.js";

function dryGateResult(): GateResult {
  return { executed: false };
}

/** Offline push-with-old-approval simulation: the real reconcile and dispatch
 * paths run against a moved head and must stay quiet without an explicit
 * label/team review re-request. The fixture is a TRACKED PR whose approved
 * head is the old sha — an untracked PR is skipped by reconcile outright, and
 * a probe over one would pass without exercising anything. The pass asks the
 * push recheck at the moved head as the daemon's does (`onHeadPush` →
 * `runRecheck`, over an offline delta): under `trigger = "all"` that claim is
 * what keeps the pushed head from a full round, so a pass without it would
 * issue a round production never does. */
export function stalenessSimulation(
  cfg: Config,
  hooksRoot: string = join(operatorStateDir(sandboxRoot()), "checklist-sim"),
) {
  const store = new StateStore(":memory:");
  const issued: RoundOrder[] = [];
  const fixture = {
    number: 999901,
    head_sha: "fixture-head-sha",
    approved_sha: "fixture-approved-sha",
  };
  const prRef: PrRef = {
    number: fixture.number,
    title: "pushed approved PR fixture",
    author: "someone",
    head_sha: fixture.head_sha,
    base_ref: cfg.github.base_branch,
    updated_at: new Date().toISOString(),
    state: "open",
    draft: false,
    merged: false,
    labels: [],
  };
  // The push: one code line the PR owns, changed since the approval.
  const delta = [{ filename: "src/x.ts", additions: 1, deletions: 0, status: "modified" }];
  const adapter = {
    searchLabelTriggered: async () => [],
    searchTeamTriggered: async () => [],
    listOpenPrs: async () => [prRef],
    getPr: async () => prRef,
    listBotReviewComments: async () => [],
    listPrFiles: async () => delta,
    compareFiles: async () => delta,
    addLabel: async () => dryGateResult(),
    removeLabel: async () => dryGateResult(),
    deleteTeamReviewRequest: async () => dryGateResult(),
    createReview: async () => dryGateResult(),
  };
  const hooks = {
    ...stubSessionHooks(hooksRoot),
    async dispatchRound(order: RoundOrder) {
      issued.push(order);
    },
  };
  return {
    fixture,
    store,
    // Nothing owns a pushed head but "all" itself: a round there is its ask.
    everyHeadAsked: cfg.github.trigger === "all" && !(cfg.recheck.enabled && cfg.recheck.on_push),
    injectStalePr: (f: typeof fixture) => {
      // Reviewed and approved at the old head, one finished round behind it.
      store.upsertPr({
        number: f.number,
        state: "tracked",
        head_sha: f.approved_sha,
        title: prRef.title,
        author: prRef.author,
        trigger_ts: null,
        stale_recheck: 0,
        migration_gate: 0,
      });
      const round = store.startRound(f.number, "first", [], 60);
      store.finishRound(round, "APPROVE", null);
      store.recordReviewedHead(f.number, {
        head_sha: f.approved_sha,
        verdict: "APPROVE",
        posted_event: "APPROVE",
        round_no: 1,
      });
    },
    runStalenessReconcile: async () => {
      // reconcileOnce contains a failed step in its report rather than
      // throwing; a step that failed did not exercise the push, so "no round
      // issued" would be a pass for the wrong reason.
      const report = await reconcileOnce({
        cfg,
        store,
        adapter,
        hooks,
        log: () => {},
        onHeadPush: async (pr, head_sha) => {
          // The stub's inject seam, handed over as the daemon's is: the
          // recheck wakes through wakeOrHold (src/wakes.ts), never around it.
          await runRecheck(
            { cfg, store, adapter, inject: hooks.inject },
            { pr, trigger: "push", head_sha },
          );
        },
      });
      if (report.errors.length > 0)
        throw new Error(`reconcile failed in the simulation: ${report.errors.join("; ")}`);
      await dispatchOnce({ cfg, store, adapter, hooks, log: () => {} });
    },
    issuedOrders: () => issued.map((o) => ({ pr: o.pr, round_type: o.round_type })),
  };
}

/** Offline ping-pong plumbing probe: the real interpreter + apply path with an
 * isolated registry; the inject write lands in the real inject/ dir. The live
 * end-to-end (real author reply through the tunnel) is a VM item. */
function pingPongSimulation(cfg: Config, root: string) {
  const store = new StateStore(":memory:");
  const botCommentId = 424242;
  const pr = 999902;
  store.registerBotComment(botCommentId, pr);
  const event = {
    comment: {
      id: 555,
      in_reply_to_id: botCommentId,
      body: "author reply fixture",
      user: { login: "someone", type: "User" },
      path: "src/x.ts",
    },
    pull_request: {
      number: pr,
      title: "pingpong fixture",
      user: { login: "someone" },
      head: { sha: "abc" },
    },
    sender: { login: "someone", type: "User" },
  };
  // The wake drop-boxes where the daemon keeps them (src/homes.ts): a probe
  // never makes `<root>/inject` inside an installed package.
  const injectDir = operatorDir(root, "inject");
  return {
    injectDir,
    event,
    pr,
    interpret: async (payload: unknown) => {
      const i = interpretEvent("pull_request_review_comment", "created", payload, {
        botLogin: cfg.github.bot_login,
        triggerLabel: cfg.github.trigger_label,
        reviewTeam: cfg.github.review_team,
        botCommentPr: (id) => store.botCommentPr(id, "review_comment"),
      });
      await applyInterpretation(
        {
          cfg,
          store,
          onAuthorReply: async (reply) => {
            const dir = join(injectDir, `pr-${reply.pr}`);
            mkdirSync(dir, { recursive: true });
            const { writeFileSync } = await import("node:fs");
            writeFileSync(join(dir, `${Date.now()}-pingpong-probe.md`), reply.body);
          },
        },
        i,
      );
    },
  };
}

/** ② The daemon's side of the queue comparison: the PRs still OWED work.
 * Live, dispatch consumes the label and team request as the round starts, so
 * a `reviewing` row no longer shows in the manual searches; in dry-run nothing
 * is consumed, so it still does. The rows among them no label or team request
 * produced are `untriggeredQueueOf`'s, which the probe reports apart. */
export function derivedQueueOf(
  rows: ReadonlyArray<{ number: number; state: string }>,
  dryRun: boolean,
): number[] {
  return rows
    .filter((r) => r.state === "queued" || (dryRun && r.state === "reviewing"))
    .map((r) => r.number);
}

/** ② Does this PR's owed round stand on a label or team request, as far as
 * the store can tell? False only when it provably does not: the reconcile
 * passes observed both levels and found neither present, and no label or
 * team request has queued it since that observation (a webhook's, which
 * records no level). A PR whose levels were never both observed is counted:
 * unknown, never assumed absent. */
export function standsOnTriggerRequest(store: Pick<StateStore, "db">, pr: number): boolean {
  const levels = store.db
    .prepare("SELECT kind, present, observed_at FROM trigger_levels WHERE pr = ?")
    .all(pr) as Array<{ kind: string; present: number; observed_at: string }>;
  const label = levels.find((l) => l.kind === "label");
  const team = levels.find((l) => l.kind === "team_request");
  if (!label || !team) return true;
  if (label.present === 1 || team.present === 1) return true;
  const since = label.observed_at < team.observed_at ? label.observed_at : team.observed_at;
  return (
    store.db
      .prepare(
        `SELECT 1 FROM events
          WHERE pr = ? AND kind = 'pr_transition' AND ts >= ?
            AND json_valid(payload) AND json_extract(payload, '$.event') = 'trigger'
            AND json_extract(payload, '$.source') IN ('label', 'team_request')
          LIMIT 1`,
      )
      .get(pr, since) !== undefined
  );
}

/** ② The derived rows no label or team request produced: owed work queued by
 * `[github] trigger = "all"`, a CI-green retry, a staleness recheck, a
 * pushed-head successor, a request by comment or `qcr review-now`. No trigger
 * search lists them, so the probe reports them as queued otherwise and never
 * counts them as extra. Which rows they are is `standsOnTriggerRequest`'s one
 * answer: a row whose backing is unknown stays in the comparison. */
export function untriggeredQueueOf(
  rows: ReadonlyArray<{ number: number; state: string }>,
  dryRun: boolean,
  store: Pick<StateStore, "db">,
): number[] {
  return derivedQueueOf(rows, dryRun).filter((pr) => !standsOnTriggerRequest(store, pr));
}

/** What the manual side reads to judge a search hit the way reconcile does. */
export type TriggerEligibilityStore = Pick<
  StateStore,
  "getPr" | "lastVerdictHead" | "reviewedHead" | "hasRecheck" | "triggerLevel"
>;

/** ② The manual searches' side: every search hit reconcile would queue, with
 * reconcile's own skips applied in its own order — a bot's PR, a closed row
 * a lagging search still lists, a paused row, standing trigger residue at a
 * head a push recheck already claimed after an approval, and (dry-run, where
 * nothing is consumed) a PR reviewed at the head its last verdict was applied
 * to. A queued or reviewing row is kept: it is already owed. A hit whose
 * trigger level the store holds as absent is a fresh edge the next pass acts
 * on, so residue suppression does not apply to it. A PR whose trigger was
 * withdrawn is in no search result, so it is never counted. */
export function manualQueueOf(
  found: ReadonlyArray<{ number: number; user?: { login?: string; type?: string } | null }>,
  kind: "label" | "team_request",
  dryRun: boolean,
  botLogin: string,
  store: TriggerEligibilityStore,
): number[] {
  return found
    .filter((item) => {
      const pr = item.number;
      if (isBotAuthor(item.user?.login ?? "", botLogin) || item.user?.type === "Bot") return false;
      const r = store.getPr(pr);
      if (r === undefined) return true;
      if (r.state === "closed") return false;
      if (r.state === "queued" || r.state === "reviewing") return true;
      if (r.paused) return false;
      const fresh = store.triggerLevel(pr, kind) === false;
      const reviewed = store.reviewedHead(pr);
      const pushHandled =
        !fresh &&
        reviewed !== undefined &&
        standingVerdict(reviewed) === "APPROVE" &&
        reviewed.head_sha !== r.head_sha &&
        store.hasRecheck(pr, recheckFingerprint({ trigger: "push" }, r.head_sha));
      if (pushHandled) return false;
      return !(dryRun && r.head_sha !== "" && store.lastVerdictHead(pr) === r.head_sha);
    })
    .map((item) => item.number);
}

/** ① What the tunnel probe is given: the daemon's own port, and — unless the
 * install takes no webhooks (`[ingress] shape = "polling"`), which has no
 * secret and whose route refuses every delivery — the webhook secret. */
export function tunnelProbeDeps(
  cfg: Pick<Config, "server" | "ingress" | "github">,
  post: HttpPost,
): TunnelProbeDeps {
  const polling = !webhooksEnabled(cfg);
  let secret = "";
  if (!polling) {
    try {
      secret = readFileSync(
        join(cfg.github.secrets_dir, APP_SECRET_FILES.webhookSecret),
        "utf8",
      ).trim();
    } catch {
      // No secrets on this machine — the tunnel probe will fail with detail.
    }
  }
  return {
    url: `http://127.0.0.1:${cfg.server.port}/webhook`,
    webhookSecret: secret,
    hostname: cfg.server.hostname,
    polling,
    post,
  };
}

export async function cmdChecklist(parts?: ProductionParts): Promise<number> {
  const root = sandboxRoot();
  const cfg = loadConfig();
  const p = parts ?? buildParts(root, cfg);
  // The state the operator verbs open (`qcr install where` names it): the
  // daemon home for a package-manager install, `<root>/state` otherwise.
  const stateDir = operatorStateDir(root);
  const store = new StateStore(join(stateDir, "state.db"));
  const deps: ChecklistDeps = {
    tunnel: tunnelProbeDeps(cfg, async (url, headers, body) => {
      // Bounded: a tunnel that accepts the connection and never answers
      // must not hang the checklist. The body is read: the polling shape's
      // refusal is told apart from any other 404 by it.
      const res = await fetch(url, {
        method: "POST",
        headers,
        body,
        signal: AbortSignal.timeout(10_000),
      });
      return { status: res.status, text: await res.text() };
    }),
    queue: {
      labelTriggered: async () =>
        manualQueueOf(
          await p.adapter.searchLabelTriggered(),
          "label",
          cfg.dry_run,
          botAccountLogin(cfg.github),
          store,
        ),
      teamTriggered: async () =>
        manualQueueOf(
          await p.adapter.searchTeamTriggered(),
          "team_request",
          cfg.dry_run,
          botAccountLogin(cfg.github),
          store,
        ),
      derivedQueue: () => derivedQueueOf(store.allPrs(), cfg.dry_run),
      untriggeredQueue: () => untriggeredQueueOf(store.allPrs(), cfg.dry_run, store),
    },
    staleness: stalenessSimulation(cfg, join(stateDir, "checklist-sim")),
    pingPong: pingPongSimulation(cfg, root),
    digest: {
      digestDir: operatorDir(root, "digest"),
      statusPath: join(stateDir, "status.json"),
      today: zoneDateString(new Date(), cfg.eod.timezone),
    },
    tmux: {
      // Workers are the only PR host and the overseer is retired (rule 9):
      // judge the worker inventory, which is empty between rounds.
      listSessions: () => liveWorkerSessions(runDirOf(stateDir)),
      requireOverseer: false,
      requirePrSession: false,
    },
    restart: {
      statusPath: join(stateDir, "status.json"),
      // Dry pass: the workers a restarted daemon would find (their leases).
      adoptExistingSessions: () => liveWorkerSessions(runDirOf(stateDir)),
    },
    bot_login: cfg.github.bot_login,
    labels: {
      trigger: cfg.github.trigger_label,
      in_progress: cfg.github.in_progress_label,
      reviewed: cfg.github.reviewed_label,
    },
  };
  try {
    const run = await runChecklist(deps);
    return run.exitCode;
  } finally {
    store.close();
  }
}

/** The sessions workers run for now, from their leases. Leases that cannot be
 * read are UNKNOWN and throw, so the checklist reports a failed look rather
 * than an empty inventory. */
export function liveWorkerSessions(runDir: string): string[] {
  const names = createWorkerLiveness({ runDir }).liveSessions();
  if (names === null) throw new Error("the worker leases could not be read (liveness unknown)");
  return names;
}

/** GitHub files every thread reply under a COMMENTED review of its own with
 * no body. Such a wrapper (no body, no comment that opens a thread) is a
 * reply, never a round's review. */
function replyWrapper(
  review: { id: number; state: string; body: string },
  comments: readonly { pull_request_review_id: number | null; in_reply_to_id: number | null }[],
): boolean {
  return (
    review.state === "COMMENTED" &&
    review.body.trim() === "" &&
    !comments.some((c) => c.pull_request_review_id === review.id && c.in_reply_to_id === null)
  );
}

/** The old flow's latest substantive review. "Ours" is the identity rule's
 * answer (`isOwnContent`): by login in app mode, and in own-account mode by
 * the person's login AND the reviewer's marker or footer, so the person's own
 * reviews are never taken for the reviewer's. */
function oldReviewFetcher(adapter: GitHubAdapter, github: GithubIdentity) {
  return async (pr: number): Promise<ReviewSnapshot | null> => {
    const all = await adapter.listReviewsFull(pr);
    const prComments = await adapter.listReviewCommentsFull(pr);
    const reviews = all.filter(
      (r) =>
        isOwnContent(github, r.user, r.body) &&
        ["APPROVED", "CHANGES_REQUESTED", "COMMENTED"].includes(r.state) &&
        !(r.state === "COMMENTED" && isMechanicalReviewBody(r.body)) &&
        !replyWrapper(r, prComments),
    );
    const latest = reviews[reviews.length - 1];
    if (!latest) return null;
    const comments = prComments.filter((c) => c.pull_request_review_id === latest.id);
    return {
      source: "old-flow",
      state: latest.state,
      body: latest.body,
      comments: comments.map((c) => ({ path: c.path, line: c.line ?? 0, body: c.body })),
      commit_id: latest.commit_id,
      ...(latest.submitted_at ? { submitted_at: latest.submitted_at } : {}),
    };
  };
}

/** The changed files of the revision a round reviewed, for gate (c), and the
 * revision they are the diff of. While the PR's head is still that commit (or
 * the record names none), the PR's own files, with the head read on both
 * sides of them, so a push landing in between pins nothing (null). Once the
 * PR moved on, `compare/<base>...<commit>`, the merge-base diff the PR showed
 * when the round read it, which a later push cannot change. Reads only. */
async function reviewedRevisionFiles(
  adapter: GitHubAdapter,
  pr: number,
  commitId: string | null,
): Promise<{ head_sha: string | null; files: FileList }> {
  const before = await adapter.getPr(pr);
  if (commitId !== null && before.head_sha !== commitId)
    return { head_sha: commitId, files: await adapter.compareFiles(before.base_ref, commitId) };
  const files = await adapter.listPrFiles(pr);
  const after = (await adapter.getPr(pr)).head_sha;
  return { head_sha: before.head_sha !== "" && before.head_sha === after ? after : null, files };
}

export async function cmdCompare(prs: number[], parts?: ProductionParts): Promise<number> {
  const root = sandboxRoot();
  // The operator verbs' state dir and reports dir (src/homes.ts): `<root>/state`
  // and `<root>/reports` in a checkout, never the tree of an installed package.
  // The release image's app root is read-only, so it (and an installed
  // package) writes its reports under the state dir, as `qcr regression` does.
  const stateDir = operatorStateDir(root);
  const outDir = operatorReportsDir(root, stateDir);
  const cfg = loadConfig();
  const p = parts ?? buildParts(root, cfg);
  const dryrunDir = join(stateDir, "dryrun");
  const deps: CompareDeps = {
    // Locally the pi session can't execute a round; the harness collects
    // whatever dry-run records prior rounds produced. On the VM, trigger the
    // rounds via the daemon (label the PRs) before running compare.
    dispatchDryRun: async (pr) => {
      console.log(
        `compare: not dispatching #${pr} — collect-only (trigger rounds via the daemon on the VM first)`,
      );
    },
    readRecords: (pr) =>
      readDryrunDir(dryrunDir).filter((r) => r.pr === pr || r.kind === "unparseable"),
    fetchOldReview: oldReviewFetcher(p.adapter, cfg.github),
    fetchPatches: async (pr, commitId) => {
      const read = await reviewedRevisionFiles(p.adapter, pr, commitId);
      return {
        head_sha: read.head_sha,
        patches: read.files
          .filter((f) => typeof f.patch === "string")
          .map((f) => ({ path: f.filename, patch: f.patch! })),
      };
    },
    readLedger: (pr) => {
      for (const candidate of [
        join(operatorDir(root, "archive"), `pr-${pr}`, "ledger.md"),
        join(stateDir, "ledgers", `pr-${pr}.md`),
      ]) {
        if (existsSync(candidate)) return readFileSync(candidate, "utf8");
      }
      return "";
    },
    // Deliberately NOT set. `qcr compare` is collect-only: the records on disk
    // were produced by some earlier daemon round through a gate this process
    // never held, so there is nothing here to observe. Reporting this process's
    // own gate would be a fabricated attestation about someone else's run.
    // The reports say the dry-run claim is UNVERIFIED, which is the truth.
    // observeDryRun: …
    outDir,
  };
  const run = await runCompare(prs, deps);
  return run.exitCode;
}
