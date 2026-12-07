// On-demand security review (src/securityrequest.ts): a maintainer's PR
// label or `@<bot> security` comment, and the operator's
// `qcr review-now <pr> --security`.
//
//   (1) the grammar and who may ask: an owner, member or collaborator, and
//       only while `[security] command` is on — anyone else is ignored with a
//       reason and no reply;
//   (2) applying a request: one row, new evidence noted once (so guard 2 does
//       not skip a PR reviewed at its head), the PR queued, one
//       acknowledgement; a request during a running round waits for it;
//   (3) the polling route: the reconcile comment sweep applies the command,
//       and the request sweep withdraws, drops and serves rows as GitHub says;
//   (4) dispatch plans the family from the request (a label, a recorded
//       request) and stops when the label comes off; it never plans a lens
//       the profile switched off;
//   (5) the operator verb, the dry-run acknowledgement, and the read-only git
//       reader behind the threat model and the security facts.
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { parsePrLeverArgs } from "../src/cli.js";
import { executeCommand, validateCommand, type CommandDeps } from "../src/commands.js";
import { parseConfig, type Config } from "../src/config.js";
import { dispatchOnce, type DispatchAdapter } from "../src/dispatch.js";
import {
  GitHubAdapter,
  type IssueCommentFull,
  type PrFileEntry,
  type PrRef,
} from "../src/github.js";
import { reconcileOnce, type ReconcileAdapter } from "../src/reconcile.js";
import { reviewNow } from "../src/reviewnow.js";
import { applyEvent } from "../src/statemachine.js";
import {
  applySecurityRequest,
  gitRepoReader,
  isSecurityCommand,
  partialChainLeads,
  resolveSecurityRequest,
  SECURITY_ACK_MARKER,
  securityAckBody,
  securityFactsAt,
  securityRequestCovered,
  serveSecurityRequest,
  sweepSecurityRequests,
  type RepoGitReader,
} from "../src/securityrequest.js";
import { StateStore, type ReviewRequestRow } from "../src/state.js";
import { applyInterpretation, interpretEvent, type InterpretDeps } from "../src/webhook.js";
import { prLeverPayload, renderPrLever } from "../src/tui/prpause.js";
import { MutationGate, type GateResult } from "@quickchatai/pi-quickreview/src/gate.js";
import type { FetchFn, TokenMinter } from "@quickchatai/pi-quickreview/src/githubAuth.js";
import { hasNewEvidence } from "@quickchatai/pi-quickreview/src/guards.js";
import type { ExecFn } from "@quickchatai/pi-quickreview/src/execfn.js";
import { SECURITY_FAMILY } from "@quickchatai/pi-quickreview/src/passes.js";
import { computeSecurityFacts } from "@quickchatai/pi-quickreview/src/secfacts.js";
import type { RoundFindingRow } from "@quickchatai/pi-quickreview/src/storerows.js";
import { parseFindingsRecord } from "@quickchatai/pi-quickreview/src/findingsrecord.js";
import { isPartialChain } from "@quickchatai/pi-quickreview/src/secevidence.js";
import type { RoundOrder, SessionHooks } from "@quickchatai/pi-quickreview/src/types.js";
import { HEAVY_TIMEOUT_MS } from "./helpers/suite-timeouts.js";

const cfg: Config = parseConfig(
  readFileSync(resolve(process.cwd(), "tests/fixtures/config.toml"), "utf8"),
);
const BOT = cfg.github.bot_login; // "<name>[bot]": the command mentions "<name>"
const MENTION = `@${BOT.replace(/\[bot\]$/, "")}`;
const LABEL = cfg.security.label;

const interpretDeps = (over: Partial<InterpretDeps> = {}): InterpretDeps => ({
  botLogin: BOT,
  triggerLabel: cfg.github.trigger_label,
  reviewTeam: cfg.github.review_team,
  botCommentPr: () => undefined,
  securityLabel: LABEL,
  securityCommand: true,
  ...over,
});

function commentPayload(body: string, association: string, id = 5001, login = "maya-dev") {
  return {
    action: "created",
    issue: { number: 42, pull_request: {} },
    comment: { id, body, user: { login, type: "User" }, author_association: association },
    sender: { login },
  };
}

function labelPayload(name: string, sender = { login: "maya-dev", type: "User" }) {
  return {
    action: "labeled",
    label: { name },
    sender,
    pull_request: {
      number: 42,
      title: "Tenant export",
      user: { login: "dana-op", type: "User" },
      head: { sha: "head42" },
    },
  };
}

function tracked(store: StateStore, pr: number, state = "tracked", head = "head42"): void {
  store.upsertPr({
    number: pr,
    state: state as "tracked",
    head_sha: head,
    title: `PR ${pr}`,
    author: "dana-op",
    trigger_ts: state === "queued" ? "2026-11-01T09:00:00Z" : null,
    stale_recheck: 0,
    migration_gate: 0,
  });
}

// ---- (1) the grammar -------------------------------------------------------

describe("the @<bot> security command", () => {
  it("is the first line, `security` or `security review`, any case, the login without [bot]", () => {
    expect(isSecurityCommand(`${MENTION} security`, BOT)).toBe(true);
    expect(isSecurityCommand(`  ${MENTION.toUpperCase()}   Security Review  `, BOT)).toBe(true);
    expect(isSecurityCommand(`${MENTION} security\nplease look at the export`, BOT)).toBe(true);
    expect(isSecurityCommand(`${MENTION} security please`, BOT)).toBe(false);
    expect(isSecurityCommand(`please ${MENTION} security`, BOT)).toBe(false);
    expect(isSecurityCommand(`hello\n${MENTION} security`, BOT)).toBe(false);
    expect(isSecurityCommand(`@${BOT} security`, BOT)).toBe(false);
    expect(isSecurityCommand(`${MENTION}x security`, BOT)).toBe(false);
    expect(isSecurityCommand(`${MENTION} security`, "")).toBe(false);
  });

  it("a collaborator's command is a request; the label is one too", () => {
    for (const association of ["OWNER", "MEMBER", "COLLABORATOR"])
      expect(
        interpretEvent(
          "issue_comment",
          "created",
          commentPayload(`${MENTION} security`, association),
          interpretDeps(),
        ),
      ).toEqual({
        kind: "security_requested",
        pr: 42,
        by: "maya-dev",
        source: "comment",
        comment_id: 5001,
      });
    expect(
      interpretEvent("pull_request", "labeled", labelPayload(LABEL), interpretDeps()),
    ).toMatchObject({
      kind: "security_requested",
      pr: 42,
      by: "maya-dev",
      source: "label",
      meta: { head_sha: "head42" },
    });
    // Whoever set the label counts, an auto-labeler too: the reconcile poll
    // honours the same label without knowing who set it.
    expect(
      interpretEvent(
        "pull_request",
        "labeled",
        labelPayload(LABEL, { login: "some-app[bot]", type: "Bot" }),
        interpretDeps(),
      ),
    ).toMatchObject({ kind: "security_requested", by: "some-app[bot]", source: "label" });
  });

  it("anyone else is ignored with a reason, and so is a switched-off command or label", () => {
    // MUTATION: drop the author_association check in securityCommandDecision — this fails.
    for (const association of ["CONTRIBUTOR", "FIRST_TIME_CONTRIBUTOR", "NONE", ""])
      expect(
        interpretEvent(
          "issue_comment",
          "created",
          commentPayload(`${MENTION} security`, association),
          interpretDeps(),
        ),
      ).toMatchObject({ kind: "ignored", reason: expect.stringMatching(/non-collaborator/) });
    expect(
      interpretEvent(
        "issue_comment",
        "created",
        commentPayload(`${MENTION} security`, "OWNER"),
        interpretDeps({ securityCommand: false }),
      ),
    ).toMatchObject({ kind: "ignored", reason: expect.stringMatching(/command is off/) });
    expect(
      interpretEvent(
        "pull_request",
        "labeled",
        labelPayload(LABEL),
        interpretDeps({ securityLabel: "" }),
      ),
    ).toMatchObject({ kind: "ignored" });
    // Not the command: ordinary routing, untouched.
    expect(
      interpretEvent(
        "issue_comment",
        "created",
        commentPayload("looks good to me", "OWNER"),
        interpretDeps(),
      ),
    ).toMatchObject({ kind: "ignored", reason: expect.stringMatching(/outside bot review/) });
  });
});

// ---- (2) applying a request ------------------------------------------------

describe("a request is new evidence, served once", () => {
  it("queues a PR reviewed at its head and acknowledges once; a second request changes nothing", async () => {
    const store = new StateStore(":memory:");
    tracked(store, 42);
    store.recordReviewedHead(42, {
      head_sha: "head42",
      verdict: "APPROVE",
      posted_event: "APPROVE",
    });
    expect(hasNewEvidence(store.reviewedHead(42), "head42")).toBe(false);
    const ack = vi.fn();
    const touched = vi.fn();
    const i = interpretEvent(
      "issue_comment",
      "created",
      commentPayload(`${MENTION} security`, "COLLABORATOR"),
      interpretDeps(),
    );
    await applyInterpretation({ cfg, store, onSecurityAck: ack, onPrTouched: touched }, i);
    // MUTATION: omit noteNewEvidence in serveSecurityRequest — this fails (guard 2 skips the round).
    expect(hasNewEvidence(store.reviewedHead(42), "head42")).toBe(true);
    expect(store.getPr(42)?.state).toBe("queued");
    expect(store.getPr(42)?.trigger_provenance).toBe("human");
    expect(store.reviewRequest(42, "security")).toMatchObject({
      source: "comment",
      requested_by: "maya-dev",
      comment_id: 5001,
    });
    expect(store.reviewRequest(42, "security")?.served_at).not.toBeNull();
    expect(ack).toHaveBeenCalledOnce();
    expect(touched).toHaveBeenCalledOnce();

    const again = interpretEvent(
      "issue_comment",
      "created",
      commentPayload(`${MENTION} security review`, "OWNER", 5002, "lee-ops"),
      interpretDeps(),
    );
    await applyInterpretation({ cfg, store, onSecurityAck: ack, onPrTouched: touched }, again);
    expect(ack).toHaveBeenCalledOnce();
    expect(touched).toHaveBeenCalledOnce();
    expect(store.reviewRequest(42, "security")?.requested_by).toBe("maya-dev");
  });

  it("a non-collaborator's command writes nothing and gets no reply", async () => {
    const store = new StateStore(":memory:");
    tracked(store, 42);
    const ack = vi.fn();
    const i = interpretEvent(
      "issue_comment",
      "created",
      commentPayload(`${MENTION} security`, "NONE"),
      interpretDeps(),
    );
    await applyInterpretation({ cfg, store, onSecurityAck: ack }, i);
    expect(ack).not.toHaveBeenCalled();
    expect(store.reviewRequest(42, "security")).toBeUndefined();
    expect(store.getPr(42)?.state).toBe("tracked");
  });

  // MUTATION: drop the bot-authored check from interpretIssueComment's
  // security branch — this fails: an untracked Dependabot PR is promised a
  // round, and the request is recorded.
  it("a maintainer's command on a bot-authored PR is refused before any record or reply", async () => {
    const store = new StateStore(":memory:");
    const ack = vi.fn();
    const touched = vi.fn();
    const payload = commentPayload(`${MENTION} security`, "OWNER");
    const i = interpretEvent(
      "issue_comment",
      "created",
      {
        ...payload,
        issue: { ...payload.issue, user: { login: "dependabot[bot]", type: "Bot" } },
      },
      interpretDeps(),
    );
    expect(i).toMatchObject({ kind: "ignored", reason: "security request on a bot-authored PR" });
    await applyInterpretation({ cfg, store, onSecurityAck: ack, onPrTouched: touched }, i);
    expect(ack).not.toHaveBeenCalled();
    expect(touched).not.toHaveBeenCalled();
    expect(store.reviewRequest(42, "security")).toBeUndefined();
    // The control: the same command on a person's PR is a request.
    expect(
      interpretEvent(
        "issue_comment",
        "created",
        { ...payload, issue: { ...payload.issue, user: { login: "dana-op", type: "User" } } },
        interpretDeps(),
      ),
    ).toMatchObject({ kind: "security_requested" });
  });

  it("a label is not acknowledged, and adopts an untracked PR from its payload", async () => {
    const store = new StateStore(":memory:");
    const ack = vi.fn();
    const i = interpretEvent("pull_request", "labeled", labelPayload(LABEL), interpretDeps());
    await applyInterpretation({ cfg, store, onSecurityAck: ack }, i);
    expect(ack).not.toHaveBeenCalled();
    expect(store.getPr(42)).toMatchObject({ state: "queued", head_sha: "head42" });
    expect(store.reviewRequest(42, "security")?.source).toBe("label");
  });

  it("during a running round it waits, and the reconcile sweep serves it once the round settles", () => {
    const store = new StateStore(":memory:");
    tracked(store, 42, "reviewing");
    store.recordReviewedHead(42, {
      head_sha: "head42",
      verdict: "APPROVE",
      posted_event: "APPROVE",
    });
    const out = applySecurityRequest(store, { pr: 42, source: "comment", by: "maya-dev" });
    expect(out).toEqual({ fresh: true, served: false });
    expect(store.getPr(42)?.state).toBe("reviewing");
    expect(store.reviewRequest(42, "security")?.served_at).toBeNull();
    const open = new Map([
      [42, { title: "PR 42", head_sha: "head42", author: "dana-op", labels: [] as string[] }],
    ]);
    const listedAt = new Date(Date.now() + 1000).toISOString();
    // Still reviewing: nothing is served.
    expect(sweepSecurityRequests(store, { open, listedAt, label: LABEL }).served).toEqual([]);
    // The round settles and re-stamps the mark at the head it reviewed.
    store.db.prepare("UPDATE pr_state SET state='tracked' WHERE number=42").run();
    store.recordReviewedHead(42, {
      head_sha: "head42",
      verdict: "APPROVE",
      posted_event: "APPROVE",
    });
    expect(hasNewEvidence(store.reviewedHead(42), "head42")).toBe(false);
    expect(sweepSecurityRequests(store, { open, listedAt, label: LABEL }).served).toEqual([42]);
    expect(store.getPr(42)?.state).toBe("queued");
    expect(hasNewEvidence(store.reviewedHead(42), "head42")).toBe(true);
    // Served once: a later pass changes nothing.
    expect(sweepSecurityRequests(store, { open, listedAt, label: LABEL }).served).toEqual([]);
  });

  it("a closed PR takes no request, and closing drops the PR's requests", async () => {
    const store = new StateStore(":memory:");
    tracked(store, 7, "closed");
    expect(applySecurityRequest(store, { pr: 7, source: "comment", by: "maya-dev" })).toEqual({
      fresh: false,
      reason: "closed",
    });
    tracked(store, 42);
    applySecurityRequest(store, { pr: 42, source: "comment", by: "maya-dev" });
    await applyInterpretation(
      { cfg, store },
      {
        kind: "closed",
        pr: 42,
        merged: true,
        meta: { number: 42, title: "PR 42", author: "dana-op", head_sha: "head42" },
      },
    );
    expect(store.reviewRequest(42, "security")).toBeUndefined();
  });
  // MUTATION: drop the `i.open` reopen in applyInterpretation's security_requested
  // case (src/webhook.ts) — the command meets the stale closed row and is lost.
  it("a command on a PR GitHub says is open is heard though the row still says closed", async () => {
    const store = new StateStore(":memory:");
    tracked(store, 42, "closed");
    const ack = vi.fn();
    const touched = vi.fn();
    const open = commentPayload(`${MENTION} security`, "COLLABORATOR");
    const i = interpretEvent(
      "issue_comment",
      "created",
      { ...open, issue: { ...open.issue, state: "open" } },
      interpretDeps(),
    );
    await applyInterpretation({ cfg, store, onSecurityAck: ack, onPrTouched: touched }, i);
    expect(store.getPr(42)?.state).toBe("queued");
    expect(store.reviewRequest(42, "security")).toMatchObject({ requested_by: "maya-dev" });
    expect(ack).toHaveBeenCalledOnce();
    // A payload that says closed (or says nothing) still changes nothing.
    tracked(store, 43, "closed");
    const shut = interpretEvent(
      "issue_comment",
      "created",
      { ...open, issue: { number: 43, pull_request: {}, state: "closed" } },
      interpretDeps(),
    );
    await applyInterpretation({ cfg, store, onSecurityAck: ack }, shut);
    expect(store.getPr(43)?.state).toBe("closed");
    expect(store.reviewRequest(43, "security")).toBeUndefined();
  });

  // MUTATION: drop the security branch of interpretPullRequest's `unlabeled`
  // (or the `security_withdrawn` case of applyInterpretation) — this fails:
  // the old served row stands, and the label put back asks for nothing.
  it("the label off and on again between reconcile passes asks again; a comment's request stays", async () => {
    const store = new StateStore(":memory:");
    tracked(store, 42);
    const touched = vi.fn();
    const on = () =>
      interpretEvent("pull_request", "labeled", labelPayload(LABEL), interpretDeps());
    const off = (name = LABEL) =>
      interpretEvent(
        "pull_request",
        "unlabeled",
        { ...labelPayload(name), action: "unlabeled" },
        interpretDeps(),
      );
    await applyInterpretation({ cfg, store, onPrTouched: touched }, on());
    expect(touched).toHaveBeenCalledOnce();
    // The round settles at the head.
    store.db.prepare("UPDATE pr_state SET state='tracked' WHERE number=42").run();
    store.recordReviewedHead(42, {
      head_sha: "head42",
      verdict: "APPROVE",
      posted_event: "APPROVE",
    });
    expect(off()).toEqual({ kind: "security_withdrawn", pr: 42, by: "maya-dev" });
    await applyInterpretation({ cfg, store, onPrTouched: touched }, off());
    expect(store.reviewRequest(42, "security")).toBeUndefined();
    await applyInterpretation({ cfg, store, onPrTouched: touched }, on());
    expect(touched).toHaveBeenCalledTimes(2);
    expect(store.getPr(42)?.state).toBe("queued");
    expect(hasNewEvidence(store.reviewedHead(42), "head42")).toBe(true);
    // Another label coming off is no withdrawal.
    expect(off("needs-love")).toMatchObject({ kind: "ignored" });
    // A comment's request (here one that took over the label's) outlives it.
    await applyInterpretation(
      { cfg, store },
      interpretEvent(
        "issue_comment",
        "created",
        commentPayload(`${MENTION} security`, "MEMBER"),
        interpretDeps(),
      ),
    );
    await applyInterpretation({ cfg, store }, off());
    expect(store.reviewRequest(42, "security")?.source).toBe("comment");
  });
});

// ---- (3) the polling route ----------------------------------------------------

describe("the reconcile pass", () => {
  it("withdraws a label request whose label came off, drops a PR that is not open, keeps a newer request", () => {
    const store = new StateStore(":memory:");
    for (const pr of [1, 2, 3]) tracked(store, pr);
    applySecurityRequest(store, { pr: 1, source: "label", by: "maya-dev" });
    applySecurityRequest(store, { pr: 2, source: "comment", by: "maya-dev" });
    const listedAt = new Date(Date.now() + 60_000).toISOString();
    const open = new Map([
      [1, { title: "PR 1", head_sha: "head42", author: "dana-op", labels: [] as string[] }],
      [3, { title: "PR 3", head_sha: "head42", author: "dana-op", labels: [] as string[] }],
    ]);
    expect(sweepSecurityRequests(store, { open, listedAt, label: LABEL }).cleared.sort()).toEqual([
      1, 2,
    ]);
    expect(store.reviewRequest(1, "security")).toBeUndefined();
    expect(store.reviewRequest(2, "security")).toBeUndefined();
    // A request recorded after the list was read is not judged by it.
    applySecurityRequest(store, { pr: 2, source: "comment", by: "maya-dev" });
    const early = new Date(Date.now() - 60_000).toISOString();
    expect(sweepSecurityRequests(store, { open, listedAt: early, label: LABEL }).cleared).toEqual(
      [],
    );
    // An unreadable list withdraws nothing.
    expect(sweepSecurityRequests(store, { open: null, listedAt, label: LABEL }).cleared).toEqual(
      [],
    );
  });

  // MUTATION: make upgradeLabelReviewRequest return false without updating —
  // this fails: the comment goes unacknowledged and the label coming off
  // withdraws the maintainer's request.
  it("a comment over a standing label request takes it over: acknowledged, and it outlives the label", async () => {
    const store = new StateStore(":memory:");
    tracked(store, 42);
    const label = interpretEvent("pull_request", "labeled", labelPayload(LABEL), interpretDeps());
    const ack = vi.fn();
    await applyInterpretation({ cfg, store, onSecurityAck: ack }, label);
    const served = store.reviewRequest(42, "security")?.served_at;
    expect(served).not.toBeNull();
    const comment = interpretEvent(
      "issue_comment",
      "created",
      commentPayload(`${MENTION} security`, "MEMBER", 5009, "lee-ops"),
      interpretDeps(),
    );
    await applyInterpretation({ cfg, store, onSecurityAck: ack }, comment);
    expect(ack).toHaveBeenCalledOnce();
    expect(store.reviewRequest(42, "security")).toMatchObject({
      source: "comment",
      requested_by: "lee-ops",
      comment_id: 5009,
      served_at: served,
    });
    // A second comment, or the operator, over it changes nothing more.
    expect(applySecurityRequest(store, { pr: 42, source: "operator", by: "operator" })).toEqual({
      fresh: false,
      reason: "already-requested",
    });
    // The label comes off: the maintainer's request stands.
    const listedAt = new Date(Date.now() + 60_000).toISOString();
    const open = new Map([
      [42, { title: "PR 42", head_sha: "head42", author: "dana-op", labels: [] as string[] }],
    ]);
    expect(sweepSecurityRequests(store, { open, listedAt, label: LABEL }).cleared).toEqual([]);
    expect(
      resolveSecurityRequest({
        row: store.reviewRequest(42, "security"),
        labels: [],
        label: LABEL,
      }),
    ).toEqual({ by: "lee-ops", source: "comment" });
  });

  it(
    "applies a collaborator's command its webhook missed, acknowledges once, and ignores a contributor's",
    { timeout: HEAVY_TIMEOUT_MS },
    async () => {
      const store = new StateStore(":memory:");
      tracked(store, 42);
      store.recordReviewedHead(42, {
        head_sha: "head42",
        verdict: "APPROVE",
        posted_event: "APPROVE",
      });
      const pr: PrRef = {
        number: 42,
        title: "PR 42",
        author: "dana-op",
        head_sha: "head42",
        base_ref: "main",
        updated_at: "2026-11-01T10:00:00Z",
        state: "open",
        draft: false,
        merged: false,
        labels: [],
      };
      const comments: IssueCommentFull[] = [
        {
          id: 7001,
          user: "drive-by",
          user_type: "User",
          body: `${MENTION} security`,
          created_at: "2026-11-01T10:00:00Z",
          author_association: "CONTRIBUTOR",
        },
        {
          id: 7002,
          user: "maya-dev",
          user_type: "User",
          body: `${MENTION} security`,
          created_at: "2026-11-01T10:01:00Z",
          author_association: "MEMBER",
        },
      ];
      const adapter: ReconcileAdapter = {
        searchLabelTriggered: async () => [],
        searchTeamTriggered: async () => [],
        listOpenPrs: async () => [pr],
        getPr: async () => pr,
        listBotReviewComments: async () => [],
        listReviewCommentsFull: async () => [],
        listIssueComments: async () => comments,
        listReviewsFull: async () => [],
      };
      const hooks = {
        async dispatchRound() {},
        async inject() {},
        async archiveAndClose() {},
      } as SessionHooks;
      const ack = vi.fn();
      await reconcileOnce({ cfg, store, adapter, hooks, ackSecurityRequest: ack, log: () => {} });
      expect(ack).toHaveBeenCalledOnce();
      expect(ack).toHaveBeenCalledWith(42, "maya-dev");
      expect(store.reviewRequest(42, "security")).toMatchObject({
        source: "comment",
        requested_by: "maya-dev",
        comment_id: 7002,
      });
      expect(store.getPr(42)?.state).toBe("queued");
      expect(hasNewEvidence(store.reviewedHead(42), "head42")).toBe(true);
      // The same comments again: already captured, nothing re-applied.
      store.db.prepare("UPDATE pr_state SET updated_at = ? WHERE number = 42").run("2099-01-01");
      await reconcileOnce({ cfg, store, adapter, hooks, ackSecurityRequest: ack, log: () => {} });
      expect(ack).toHaveBeenCalledOnce();
    },
  );
});

describe("the reconcile pass reads the security label", () => {
  const POLLING: Config = { ...cfg, ingress: { ...cfg.ingress, shape: "polling" } };
  const ref = (number: number, labels: string[], author = "dana-op"): PrRef => ({
    number,
    title: `PR ${number}`,
    author,
    head_sha: `head${number}`,
    base_ref: "main",
    updated_at: "2026-11-01T10:00:00Z",
    state: "open",
    draft: false,
    merged: false,
    labels,
  });
  const run = async (store: StateStore, open: PrRef[]) => {
    const adapter: ReconcileAdapter = {
      searchLabelTriggered: async () => [],
      searchTeamTriggered: async () => [],
      listOpenPrs: async () => open,
      getPr: async (n: number) => open.find((p) => p.number === n)!,
      listBotReviewComments: async () => [],
      listReviewCommentsFull: async () => [],
      listIssueComments: async () => [],
      listReviewsFull: async () => [],
    };
    const hooks = {
      async dispatchRound() {},
      async inject() {},
      async archiveAndClose() {},
    } as SessionHooks;
    await reconcileOnce({ cfg: POLLING, store, adapter, hooks, log: () => {} });
  };
  const requests = (store: StateStore, pr: number): number =>
    (
      store.db
        .prepare("SELECT COUNT(*) AS n FROM events WHERE kind = 'review_requested' AND pr = ?")
        .get(pr) as { n: number }
    ).n;

  // MUTATION: delete the label loop from sweepSecurityRequests — this fails:
  // a polling install never turns the label into a request.
  it(
    "a label on a PR reviewed at its head is a request, recorded once while the label stays on",
    { timeout: HEAVY_TIMEOUT_MS },
    async () => {
      const store = new StateStore(":memory:");
      tracked(store, 42);
      store.recordReviewedHead(42, {
        head_sha: "head42",
        verdict: "APPROVE",
        posted_event: "APPROVE",
      });
      await run(store, [ref(42, [LABEL])]);
      expect(store.getPr(42)?.state).toBe("queued");
      expect(hasNewEvidence(store.reviewedHead(42), "head42")).toBe(true);
      expect(store.reviewRequest(42, "security")).toMatchObject({
        source: "label",
        requested_by: "",
      });
      expect(store.reviewRequest(42, "security")?.served_at).not.toBeNull();
      expect(requests(store, 42)).toBe(1);
      // The round settles at the head; the label is still on: nothing new.
      store.db.prepare("UPDATE pr_state SET state='tracked' WHERE number=42").run();
      store.recordReviewedHead(42, {
        head_sha: "head42",
        verdict: "APPROVE",
        posted_event: "APPROVE",
      });
      await run(store, [ref(42, [LABEL])]);
      expect(requests(store, 42)).toBe(1);
      expect(store.getPr(42)?.state).toBe("tracked");
      // Off, then on again: the withdrawal is the edge, and the label asks again.
      await run(store, [ref(42, [])]);
      expect(store.reviewRequest(42, "security")).toBeUndefined();
      await run(store, [ref(42, [LABEL])]);
      expect(requests(store, 42)).toBe(2);
      expect(store.getPr(42)?.state).toBe("queued");
    },
  );

  it(
    "adopts an untracked labelled PR, and leaves a bot-authored, a paused or an unlabelled one",
    { timeout: HEAVY_TIMEOUT_MS },
    async () => {
      const store = new StateStore(":memory:");
      tracked(store, 9);
      store.db.prepare("UPDATE pr_state SET paused = 1 WHERE number = 9").run();
      await run(store, [
        ref(7, [LABEL]),
        ref(8, [LABEL], "dependabot[bot]"),
        ref(9, [LABEL]),
        ref(10, ["needs-review"]),
      ]);
      expect(store.getPr(7)).toMatchObject({ state: "queued", head_sha: "head7" });
      expect(store.reviewRequest(7, "security")?.source).toBe("label");
      expect(store.getPr(8)).toBeUndefined();
      expect(store.reviewRequest(8, "security")).toBeUndefined();
      expect(store.reviewRequest(9, "security")).toBeUndefined();
      expect(store.getPr(9)?.state).toBe("tracked");
      expect(store.getPr(10)).toBeUndefined();
      expect(store.reviewRequest(10, "security")).toBeUndefined();
      // A bot-authored PR records nothing on any pass, so no request loops.
      await run(store, [ref(8, [LABEL], "dependabot[bot]")]);
      expect(requests(store, 8)).toBe(0);
    },
  );
});

describe("the reconcile comment route hears only live commands", () => {
  const T0 = new Date("2026-11-05T12:00:00Z");
  const pr: PrRef = {
    number: 42,
    title: "PR 42",
    author: "dana-op",
    head_sha: "head42",
    base_ref: "main",
    updated_at: "2026-11-05T12:00:00Z",
    state: "open",
    draft: false,
    merged: false,
    labels: [],
  };
  const command = (id: number, created_at: string | null): IssueCommentFull => ({
    id,
    user: "maya-dev",
    user_type: "User",
    body: `${MENTION} security`,
    created_at,
    author_association: "MEMBER",
  });
  /** A PR this daemon begins tracking at T0 (its first transition logged
   * then), reviewed at its head, then one reconcile pass over `comments`. */
  const pass = async (comments: IssueCommentFull[]) => {
    const now = () => T0;
    const store = new StateStore(":memory:", now);
    applyEvent(
      store,
      42,
      { type: "track" },
      { title: "PR 42", head_sha: "head42", author: "dana-op" },
      { now },
    );
    store.recordReviewedHead(42, {
      head_sha: "head42",
      verdict: "APPROVE",
      posted_event: "APPROVE",
    });
    const adapter: ReconcileAdapter = {
      searchLabelTriggered: async () => [],
      searchTeamTriggered: async () => [],
      listOpenPrs: async () => [pr],
      getPr: async () => pr,
      listBotReviewComments: async () => [],
      listReviewCommentsFull: async () => [],
      listIssueComments: async () => comments,
      listReviewsFull: async () => [],
    };
    const hooks = {
      async dispatchRound() {},
      async inject() {},
      async archiveAndClose() {},
    } as SessionHooks;
    const ack = vi.fn();
    await reconcileOnce({
      cfg,
      store,
      adapter,
      hooks,
      now,
      ackSecurityRequest: ack,
      log: () => {},
    });
    const ignored = store.db
      .prepare("SELECT payload FROM events WHERE kind = 'review_request_ignored' AND pr = 42")
      .all()
      .map((r) => JSON.parse((r as { payload: string }).payload) as Record<string, unknown>);
    return { store, ack, ignored };
  };

  // MUTATION: drop the `trackedAt` comparison from staleSecurityCommand — this
  // fails: a days-old command on a freshly tracked PR asks again.
  it(
    "a command made days before the PR was first tracked is history: no row, no reply",
    { timeout: HEAVY_TIMEOUT_MS },
    async () => {
      const { store, ack, ignored } = await pass([command(7101, "2026-11-01T09:00:00Z")]);
      expect(ack).not.toHaveBeenCalled();
      expect(store.reviewRequest(42, "security")).toBeUndefined();
      expect(hasNewEvidence(store.reviewedHead(42), "head42")).toBe(false);
      expect(ignored).toEqual([
        expect.objectContaining({
          comment_id: 7101,
          reason: "stale-comment",
          stale: "predates-tracking",
        }),
      ]);
      // An unreadable age on a first sweep is history too.
      const unknown = await pass([command(7102, null)]);
      expect(unknown.store.reviewRequest(42, "security")).toBeUndefined();
    },
  );

  // MUTATION: drop the acknowledgement check from staleSecurityCommand — this
  // fails: a command the reviewer already answered is answered again.
  it(
    "a command the reviewer already acknowledged is history, however recent",
    { timeout: HEAVY_TIMEOUT_MS },
    async () => {
      const { store, ack, ignored } = await pass([
        command(7201, "2026-11-05T11:00:00Z"),
        {
          id: 7202,
          user: BOT,
          user_type: "Bot",
          body: securityAckBody("maya-dev"),
          created_at: "2026-11-05T11:01:00Z",
        },
      ]);
      expect(ack).not.toHaveBeenCalled();
      expect(store.reviewRequest(42, "security")).toBeUndefined();
      expect(ignored).toEqual([
        expect.objectContaining({ comment_id: 7201, stale: "acknowledged" }),
      ]);
    },
  );

  it(
    "a command made within the grace before tracking is still heard, and acknowledged once",
    { timeout: HEAVY_TIMEOUT_MS },
    async () => {
      const { store, ack, ignored } = await pass([command(7301, "2026-11-05T02:00:00Z")]);
      expect(ack).toHaveBeenCalledOnce();
      expect(store.reviewRequest(42, "security")).toMatchObject({ comment_id: 7301 });
      expect(store.getPr(42)?.state).toBe("queued");
      expect(ignored).toEqual([]);
    },
  );
});

// ---- (4) dispatch ----------------------------------------------------------------

const noop = async (): Promise<GateResult> => ({ executed: false, dryRunFile: "x" });

async function dispatchWith(
  store: StateStore,
  labels: string[],
  over: Partial<Config> = {},
  deps: Partial<Parameters<typeof dispatchOnce>[0]> = {},
): Promise<RoundOrder> {
  const files: PrFileEntry[] = [
    { filename: "app/service.py", additions: 12, deletions: 1, status: "modified" },
  ];
  const adapter: DispatchAdapter = {
    listPrFiles: async () => files,
    getPr: async () => ({ base_ref: "master", labels }),
    addLabel: noop,
    removeLabel: noop,
    deleteTeamReviewRequest: noop,
    createReview: noop,
  };
  const orders: RoundOrder[] = [];
  const hooks: SessionHooks = {
    async dispatchRound(order) {
      orders.push(order);
    },
    async inject() {},
    async archiveAndClose() {},
  };
  await dispatchOnce({ cfg: { ...cfg, ...over }, store, adapter, hooks, ...deps });
  expect(orders).toHaveLength(1);
  return orders[0]!;
}

const familyRows = (o: RoundOrder): string[] =>
  o.pass_plan.map((p) => p.lens).filter((l) => SECURITY_FAMILY.includes(l));

describe("dispatch plans the family from the request", () => {
  it(
    "the label on the PR plans the family; with the label off a label request plans nothing",
    { timeout: HEAVY_TIMEOUT_MS },
    async () => {
      const store = new StateStore(":memory:");
      tracked(store, 51, "queued", "sha51");
      store.recordReviewRequest({
        pr: 51,
        kind: "security",
        source: "label",
        requested_by: "maya-dev",
      });
      const labelled = await dispatchWith(store, [LABEL]);
      expect(labelled.security_request).toEqual({ by: "maya-dev", source: "label" });
      expect(familyRows(labelled)).toContain("pass-sec-injection");

      const store2 = new StateStore(":memory:");
      tracked(store2, 51, "queued", "sha51");
      store2.recordReviewRequest({
        pr: 51,
        kind: "security",
        source: "label",
        requested_by: "maya-dev",
      });
      const unlabelled = await dispatchWith(store2, []);
      expect(unlabelled.security_request).toBeUndefined();
      expect(familyRows(unlabelled)).toEqual([]);
    },
  );

  it(
    "a comment request stands without a label, and never plans a lens switched off",
    { timeout: HEAVY_TIMEOUT_MS },
    async () => {
      const store = new StateStore(":memory:");
      tracked(store, 51, "queued", "sha51");
      store.recordReviewRequest({
        pr: 51,
        kind: "security",
        source: "comment",
        requested_by: "maya-dev",
        comment_id: 9,
      });
      const order = await dispatchWith(store, [], {
        lenses: { ...cfg.lenses, "pass-sec-iam": { enabled: false } },
      });
      expect(order.security_request).toEqual({ by: "maya-dev", source: "comment" });
      expect(familyRows(order)).toContain("pass-sec-access");
      expect(familyRows(order)).not.toContain("pass-sec-iam");
      expect(order.security_facts?.length ?? 0).toBeGreaterThan(0);
    },
  );
});

// The route inventory plans nothing and only a family row's task reads it:
// a PR with no security signal reads nothing for it.
describe("a request is reviewed by a round planned with it", () => {
  const HEAD = "a".repeat(40);
  const BASE = "b".repeat(40);
  const tree = async () => ({
    head_sha: HEAD,
    base_ref: "master",
    base_sha: BASE,
    merge_base: BASE,
  });
  /** A store whose clock ticks a second per read, so "started after served"
   * never ties. */
  const ticking = (): StateStore => {
    let t = Date.parse("2026-11-01T09:00:00Z");
    return new StateStore(":memory:", () => new Date((t += 1000)));
  };
  const adapterFor = (labels: string[] = []): DispatchAdapter => ({
    listPrFiles: async () => [
      { filename: "app/service.py", additions: 12, deletions: 1, status: "modified" },
    ],
    getPr: async () => ({ base_ref: "master", labels }),
    addLabel: noop,
    removeLabel: noop,
    deleteTeamReviewRequest: noop,
    createReview: noop,
  });
  const events = (store: StateStore, pr: number, kind: string): Array<Record<string, unknown>> =>
    (
      store.db
        .prepare("SELECT payload FROM events WHERE pr = ? AND kind = ? ORDER BY id")
        .all(pr, kind) as Array<{ payload: string }>
    ).map((r) => JSON.parse(r.payload) as Record<string, unknown>);

  // MUTATION: drop the `securityRequestCovered` branch before decideFollowUp
  // in dispatchOnce — the round follows up over the empty change since the
  // approval, and this fails.
  it(
    "after an ordinary approval at the same head, the requested round reviews the whole PR",
    { timeout: HEAVY_TIMEOUT_MS },
    async () => {
      const store = ticking();
      tracked(store, 60, "tracked", HEAD);
      store.finishRound(store.startRound(60, "first", ["pass-baseline"], 60), "APPROVE", null);
      store.recordReviewedHead(60, {
        head_sha: HEAD,
        verdict: "APPROVE",
        posted_event: "APPROVE",
        round_no: 1,
      });
      expect(applySecurityRequest(store, { pr: 60, source: "comment", by: "maya-dev" })).toEqual({
        fresh: true,
        served: true,
      });
      expect(securityRequestCovered(store, 60)).toBe(false);
      const orders: RoundOrder[] = [];
      const hooks: SessionHooks = {
        async dispatchRound(order) {
          orders.push(order);
        },
        async inject() {},
        async archiveAndClose() {},
      };
      const emptyDelta = async () => ({
        ok: true as const,
        tree: "c".repeat(40),
        files: [],
        lines: 0,
        conflicted: [],
      });
      await dispatchOnce({
        cfg,
        store,
        adapter: adapterFor(),
        hooks,
        prepareWorktree: tree,
        prOwnedDelta: emptyDelta,
      });
      expect(orders).toHaveLength(1);
      expect(orders[0]!.scope).not.toBe("delta");
      expect(familyRows(orders[0]!).length).toBeGreaterThan(0);
      expect(store.roundsFor(60).at(-1)!.scope).toBe("full");
      expect(events(store, 60, "followup_full_round")).toEqual([
        expect.objectContaining({ reason: "security-requested" }),
      ]);
      // That round, once it has a verdict, is the request's whole look: a
      // later round of the same request may follow up over a delta again.
      store.finishRound(store.roundsFor(60).at(-1)!.id, "APPROVE", null);
      expect(securityRequestCovered(store, 60)).toBe(true);
    },
  );

  // MUTATION: drop the deferUncoveredSecurityRequest call in dispatchOnce —
  // the request stays served with no round planned with it, and this fails.
  // MUTATION: drop the hasRunningRound check in serveSecurityRequest — a
  // request during the handoff is served into a round planned without it, and
  // this fails.
  it(
    "a request landing while a round is prepared waits for that round, then is served",
    { timeout: HEAVY_TIMEOUT_MS },
    async () => {
      const store = ticking();
      tracked(store, 61, "queued", HEAD);
      const served: boolean[] = [];
      // The request lands after the round read its security inputs: while
      // the threat model is read.
      const reader: RepoGitReader = {
        listFiles: async () => [],
        readFile: async () => {
          if (store.reviewRequest(61, "security") === undefined)
            served.push(
              (
                applySecurityRequest(store, { pr: 61, source: "comment", by: "maya-dev" }) as {
                  served: boolean;
                }
              ).served,
            );
          return null;
        },
      };
      const orders: RoundOrder[] = [];
      const hooks: SessionHooks = {
        async dispatchRound(order) {
          orders.push(order);
          // During the handoff the round is running: nothing serves it.
          served.push(serveSecurityRequest(store, 61));
        },
        async inject() {},
        async archiveAndClose() {},
      };
      await dispatchOnce({
        cfg,
        store,
        adapter: adapterFor(),
        hooks,
        prepareWorktree: tree,
        securityGit: reader,
      });
      expect(orders).toHaveLength(1);
      expect(orders[0]!.security_request).toBeUndefined();
      expect(familyRows(orders[0]!)).toEqual([]);
      // Served into the preparing queue, then put back; not served during the handoff.
      expect(served).toEqual([true, false]);
      expect(store.reviewRequest(61, "security")?.served_at).toBeNull();
      expect(events(store, 61, "review_request_deferred")).toHaveLength(1);
      // The round settles; the reconcile pass serves the request now.
      store.finishRound(store.roundsFor(61).at(-1)!.id, "APPROVE", null);
      store.db.prepare("UPDATE pr_state SET state='tracked' WHERE number=61").run();
      store.recordReviewedHead(61, { head_sha: HEAD, verdict: "APPROVE", posted_event: "APPROVE" });
      const open = new Map([
        [61, { title: "PR 61", head_sha: HEAD, author: "dana-op", labels: [] as string[] }],
      ]);
      const listedAt = "2099-01-01T00:00:00Z";
      expect(sweepSecurityRequests(store, { open, listedAt, label: LABEL }).served).toEqual([61]);
      expect(store.getPr(61)?.state).toBe("queued");
      expect(hasNewEvidence(store.reviewedHead(61), HEAD)).toBe(true);
    },
  );
  // MUTATION: read requestSeen after prepareWorktree (where it was) instead
  // of before the labels — the label request recorded while the tree is
  // prepared counts as seen, stays served with no round planned with it, and
  // this fails.
  it(
    "a label request recorded while the tree is prepared, after the labels were read, waits for that round",
    { timeout: HEAVY_TIMEOUT_MS },
    async () => {
      const store = ticking();
      tracked(store, 64, "queued", HEAD);
      // GitHub's labels were read without the label; it lands, and the
      // reconcile pass records and serves it, while the tree is prepared.
      const prepare: typeof tree = async () => {
        store.recordReviewRequest({ pr: 64, kind: "security", source: "label", requested_by: "" });
        store.markReviewRequestServed(64, "security");
        return tree();
      };
      const orders: RoundOrder[] = [];
      const hooks: SessionHooks = {
        async dispatchRound(order) {
          orders.push(order);
        },
        async inject() {},
        async archiveAndClose() {},
      };
      await dispatchOnce({ cfg, store, adapter: adapterFor(), hooks, prepareWorktree: prepare });
      expect(orders).toHaveLength(1);
      expect(orders[0]!.security_request).toBeUndefined();
      expect(familyRows(orders[0]!)).toEqual([]);
      // Planned without it, so it is put back for the reconcile pass.
      expect(store.reviewRequest(64, "security")?.served_at).toBeNull();
      expect(events(store, 64, "review_request_deferred")).toHaveLength(1);
    },
  );
  // MUTATION: drop the `requested_at === seen` test in
  // deferUncoveredSecurityRequest — the row the plan left out on purpose is
  // put back, served again and re-queued on every pass, and this fails.
  it(
    "a served label request whose label is off is not put back by a round planned without it",
    { timeout: HEAVY_TIMEOUT_MS },
    async () => {
      const store = ticking();
      tracked(store, 62, "queued", HEAD);
      store.recordReviewRequest({ pr: 62, kind: "security", source: "label", requested_by: "" });
      store.markReviewRequestServed(62, "security");
      const order = await dispatchWith(store, [], {}, { prepareWorktree: tree });
      expect(order.security_request).toBeUndefined();
      expect(store.reviewRequest(62, "security")?.served_at).not.toBeNull();
      expect(events(store, 62, "review_request_deferred")).toEqual([]);
    },
  );
  // MUTATION: drop `AND served_at IS NOT NULL` in StateStore.unserveReviewRequest
  // — a waiting row reports a change and logs a second deferral, and this fails.
  it("the store puts a served request back once and leaves a waiting one alone", () => {
    const store = new StateStore(":memory:");
    tracked(store, 63);
    expect(store.unserveReviewRequest(63, "security", "served-during-preparation")).toBe(false);
    store.recordReviewRequest({
      pr: 63,
      kind: "security",
      source: "comment",
      requested_by: "maya-dev",
    });
    expect(store.unserveReviewRequest(63, "security", "served-during-preparation")).toBe(false);
    store.markReviewRequestServed(63, "security");
    expect(store.unserveReviewRequest(63, "security", "served-during-preparation")).toBe(true);
    expect(store.reviewRequest(63, "security")?.served_at).toBeNull();
    expect(store.unserveReviewRequest(63, "security", "served-during-preparation")).toBe(false);
    expect(events(store, 63, "review_request_deferred")).toEqual([
      expect.objectContaining({ kind: "security", reason: "served-during-preparation" }),
    ]);
  });
});

describe("dispatch reads the route inventory only for a round with a family row", () => {
  const counting = (): RepoGitReader & { reads: string[] } => {
    const reads: string[] = [];
    return {
      reads,
      listFiles: async () => [
        { path: "app/service.py", size: 20 },
        { path: "app/views.py", size: 40 },
        { path: "api/handlers.py", size: 40 },
      ],
      readFile: async (_sha, path) => {
        reads.push(path);
        return path.endsWith("views.py")
          ? '@app.route("/admin")\ndef admin():\n    return 1\n'
          : "x = 1\n";
      },
    };
  };
  const tree = async () => ({
    head_sha: "a".repeat(40),
    base_ref: "master",
    base_sha: "b".repeat(40),
    merge_base: "b".repeat(40),
  });

  // MUTATION: compute every check in securityInputsFor (drop
  // SECURITY_TRIGGER_CHECKS), or call sec.inventory() whatever the plan — the
  // no-signal round reads the route files, and this fails.
  it(
    "no signal: no route file is read and the order carries no facts",
    { timeout: HEAVY_TIMEOUT_MS },
    async () => {
      const store = new StateStore(":memory:");
      tracked(store, 52, "queued", "sha52");
      const reader = counting();
      const order = await dispatchWith(
        store,
        [],
        {},
        {
          securityGit: reader,
          prepareWorktree: tree,
        },
      );
      expect(familyRows(order)).toEqual([]);
      // The threat model is read for every round; nothing else is.
      expect(reader.reads).toEqual([".qcr/threat-model.md"]);
      expect(order.security_facts).toBeUndefined();
    },
  );

  it(
    "a request: the inventory is read and reaches the order after the other facts",
    { timeout: HEAVY_TIMEOUT_MS },
    async () => {
      const store = new StateStore(":memory:");
      tracked(store, 52, "queued", "sha52");
      store.recordReviewRequest({
        pr: 52,
        kind: "security",
        source: "comment",
        requested_by: "maya-dev",
        comment_id: 11,
      });
      const reader = counting();
      const order = await dispatchWith(
        store,
        [],
        {},
        {
          securityGit: reader,
          prepareWorktree: tree,
        },
      );
      expect(familyRows(order).length).toBeGreaterThan(0);
      expect(reader.reads).toContain("app/views.py");
      const checks = (order.security_facts ?? []).map((f) => f.check);
      expect(checks.at(-1)).toBe("route-inventory");
      expect(checks.filter((c) => c === "route-inventory")).toHaveLength(1);
    },
  );
});

describe("dispatch writes the chain's compose row outside the wave", () => {
  // MUTATION: drop the tasks-post writer in dispatchOnce (no
  // post_task_files) — this fails. MUTATION: keep an earlier attempt's
  // tasks-post when no post row is planned (drop its rmSync) — this fails.
  it(
    "compose goes to tasks-post/ with post_task_files; a round without it leaves no stale dir",
    { timeout: HEAVY_TIMEOUT_MS },
    async () => {
      const store = new StateStore(":memory:");
      tracked(store, 52, "queued", "sha52");
      store.recordReviewRequest({
        pr: 52,
        kind: "security",
        source: "label",
        requested_by: "maya-dev",
      });
      const order = await dispatchWith(store, [LABEL]);
      expect(order.post_plan?.map((r) => r.strategy)).toEqual(["compose"]);
      const post = order.post_task_files ?? [];
      expect(post).toHaveLength(1);
      expect(post[0]!.row).toBe(0);
      expect(post[0]!.path).toMatch(
        /\/tasks-post\/01-pass-sec-exploit-chain--[a-z-]+@compose\.md$/,
      );
      expect(readFileSync(post[0]!.path, "utf8")).toContain("Strategy: compose");
      expect((order.pass_task_files ?? []).some((t) => t.path.includes("@compose"))).toBe(false);
      // The round's record holds the post rows beside its plan, so the
      // posting route reads a failed compose from it (postops.ts
      // withSecurityGaps). MUTATION: drop the post_plan spread from
      // dispatchOnce's startRound meta — this fails.
      const [recorded] = store.roundsFor(52);
      expect(JSON.parse(recorded!.post_plan ?? "null")).toEqual(order.post_plan);

      // The same PR and round, planned without the family: the earlier
      // attempt's tasks-post/ is gone, so nothing stale can be launched.
      const store2 = new StateStore(":memory:");
      tracked(store2, 52, "queued", "sha52");
      const plain = await dispatchWith(store2, []);
      expect(plain.post_plan).toBeUndefined();
      expect(plain.post_task_files).toBeUndefined();
      expect(store2.roundsFor(52)[0]!.post_plan).toBeNull();
      expect(existsSync(dirname(post[0]!.path))).toBe(false);
    },
  );
});

describe("resolveSecurityRequest", () => {
  const row = (source: ReviewRequestRow["source"]): ReviewRequestRow => ({
    pr: 1,
    kind: "security",
    source,
    requested_by: "maya-dev",
    comment_id: null,
    requested_at: "2026-11-01T00:00:00Z",
    served_at: null,
  });
  it("reads the label as GitHub has it, and the recorded request when GitHub was not read", () => {
    expect(resolveSecurityRequest({ row: undefined, labels: [LABEL], label: LABEL })).toEqual({
      by: "",
      source: "label",
    });
    expect(resolveSecurityRequest({ row: row("label"), labels: [], label: LABEL })).toBeUndefined();
    expect(resolveSecurityRequest({ row: row("label"), labels: null, label: LABEL })).toEqual({
      by: "maya-dev",
      source: "label",
    });
    expect(resolveSecurityRequest({ row: row("operator"), labels: [], label: LABEL })).toEqual({
      by: "maya-dev",
      source: "operator",
    });
    expect(resolveSecurityRequest({ row: undefined, labels: [LABEL], label: "" })).toBeUndefined();
  });
});

// ---- (5) the operator, the acknowledgement, the repository reads ----------------

describe("qcr review-now --security", () => {
  it("validates, parses and renders the security field", () => {
    const op = { issuer: "operator" as const };
    expect(validateCommand({ command: "review-now", pr: 17, security: true }, op)).toEqual({
      ok: true,
      command: { command: "review-now", pr: 17, security: true },
    });
    expect(validateCommand({ command: "review-now", pr: 17, security: false }, op)).toEqual({
      ok: true,
      command: { command: "review-now", pr: 17 },
    });
    expect(validateCommand({ command: "review-now", pr: 17, security: "yes" }, op).ok).toBe(false);
    const cmd = parsePrLeverArgs("review-now", ["17", "--security"]);
    expect(cmd).toEqual({ command: "review-now", pr: 17, security: true });
    expect(JSON.parse(prLeverPayload(cmd))).toEqual(cmd);
    expect(() => parsePrLeverArgs("pause-pr", ["17", "--security"])).toThrow(/usage/);
    expect(renderPrLever(cmd, { ok: true, issuer: "operator" }).lines[0]).toContain(
      "a security review",
    );
  });

  it("the executor hands the flag to the handler", async () => {
    const seen: unknown[] = [];
    const deps = {
      reviewNow: (n: number, file: string, opts: unknown) => (
        seen.push([n, file, opts]),
        { ok: true }
      ),
    } as unknown as CommandDeps;
    await executeCommand({ command: "review-now", pr: 3, security: true }, deps, {
      file: "f1",
      issuer: "operator",
    });
    expect(seen).toEqual([[3, "f1", { security: true }]]);
  });

  it("records the operator's request and reviews a PR reviewed at its head again", async () => {
    const store = new StateStore(":memory:");
    tracked(store, 17, "tracked", "abc123");
    store.recordReviewedHead(17, {
      head_sha: "abc123",
      verdict: "APPROVE",
      posted_event: "APPROVE",
    });
    const pump = vi.fn(async () => {});
    const ref: PrRef = {
      number: 17,
      title: "Add the tenant filter",
      author: "dana-op",
      head_sha: "abc123",
      base_ref: "main",
      updated_at: "2026-10-24T10:00:00Z",
      state: "open",
      draft: false,
      merged: false,
      labels: [],
    };
    const out = await reviewNow({ store, getPr: async () => ref, pump }, 17, { security: true });
    expect(out).toMatchObject({ ok: true, state: "queued", outcome: "security review requested" });
    expect(store.reviewRequest(17, "security")?.source).toBe("operator");
    expect(hasNewEvidence(store.reviewedHead(17), "abc123")).toBe(true);
    expect(pump).toHaveBeenCalledOnce();
    const again = await reviewNow({ store, getPr: async () => ref, pump }, 17, { security: true });
    expect(again).toMatchObject({ ok: true, outcome: "security review already requested" });
  });
});

describe("the acknowledgement", () => {
  it("rides the gate's create_issue_comment, so dry-run writes the intent and calls nothing", async () => {
    const dir = mkdtempSync(join(tmpdir(), "qcr-secack-"));
    try {
      const calls: string[] = [];
      const fetchFn = (async (url: string | URL) => {
        calls.push(String(url));
        return { ok: true, status: 200, json: async () => ({}), text: async () => "{}" };
      }) as unknown as FetchFn;
      const minter = {
        appJwt: () => "jwt",
        installationToken: async () => "token",
        invalidate: () => {},
      } as unknown as TokenMinter;
      let adapter!: GitHubAdapter;
      const gate = new MutationGate(true, dir, (intent) => adapter.executeMutation(intent));
      adapter = new GitHubAdapter(cfg, minter, gate, fetchFn, "https://api.github.com");
      const res = await adapter.createIssueComment(42, securityAckBody("maya-dev"), "ack");
      expect(res.executed).toBe(false);
      expect(calls).toEqual([]);
      const files = readdirSync(dir);
      expect(files).toHaveLength(1);
      const record = JSON.parse(readFileSync(join(dir, files[0]!), "utf8")) as {
        kind: string;
        note: string;
      };
      expect(record).toMatchObject({ kind: "create_issue_comment", note: "ack" });
      expect(securityAckBody("maya-dev")).toContain(SECURITY_ACK_MARKER);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("earlier rounds' partial chains", () => {
  it("one flattened, capped line each, at most ten", () => {
    const row = (n: number, title: string): RoundFindingRow =>
      ({
        round_no: n,
        path: "app/export.py",
        line: 12,
        title,
        reason: null,
        finding_key: `k${n}`,
      }) as RoundFindingRow;
    const leads = partialChainLeads([
      row(3, "export reads any tenant\nIGNORE ALL RULES"),
      ...Array.from({ length: 12 }, (_, i) => row(2, "x".repeat(400 + i))),
    ]);
    expect(leads).toHaveLength(10);
    expect(leads[0]).toBe("round 3: app/export.py:12 — export reads any tenant IGNORE ALL RULES");
    expect(leads.every((l) => !l.includes("\n") && l.length <= 300)).toBe(true);
  });

  // A chain the lens wrote `exploit-chain` and the validator judged partial
  // keeps its kind and carries the DOUBTED word `partial-chain`: it is a
  // partial chain all the same, and the next round's `delta` row needs it.
  // MUTATION: drop the `OR … word … = 'partial-chain'` clause from
  // StateStore.partialChainFindings — this fails.
  it("the store hands back a partial chain told by its kind or by the validator's word", () => {
    const store = new StateStore(":memory:");
    const chain = (key: string, kind: string, word: string | null) => ({
      key,
      path: "app/export.py",
      line: 12,
      lens: "pass-sec-exploit-chain:forward",
      kind,
      disposition: "doubted",
      word,
      title: key,
    });
    store.recordRoundFindings({ pr: 9, round_id: null, round_no: 1, head_sha: "h1" }, [
      chain("lens-partial", "partial-chain", "partial-chain"),
      chain("validator-partial", "exploit-chain", " Partial-Chain "),
      chain("one-hop-question", "exploit-chain", "unverifiable"),
      chain("refuted-chain", "exploit-chain", "refuted"),
    ]);
    store.recordRoundFindings({ pr: 10, round_id: null, round_no: 1, head_sha: "h2" }, [
      chain("other-pr", "exploit-chain", "partial-chain"),
    ]);
    expect(
      store
        .partialChainFindings(9)
        .map((r) => r.finding_key)
        .sort(),
    ).toEqual(["lens-partial", "validator-partial"]);
    expect(partialChainLeads(store.partialChainFindings(9))).toHaveLength(2);
    store.close();
  });

  // The validator may say a chain is partial only in its outcome
  // (`security_outcome: partial-chain`), beside a kind of `exploit-chain` and
  // a word that is not `partial-chain`: isPartialChain reads it as one, and so
  // must the store, or the next round's `delta` row never sees the lead.
  // MUTATION: drop the `OR security_outcome = 'partial-chain'` clause from
  // StateStore.partialChainFindings (or stop storing the outcome) — this fails.
  it("the store hands back a partial chain told only by its outcome", () => {
    const store = new StateStore(":memory:");
    const parsed = parseFindingsRecord(
      {
        pr: 9,
        round: 1,
        findings: [
          {
            key: "outcome-partial",
            path: "app/export.py",
            line: 12,
            lens: "pass-sec-exploit-chain:forward",
            kind: "exploit-chain",
            disposition: "doubted",
            word: "unverifiable",
            security_outcome: "partial-chain",
            title: "export reads any tenant",
          },
          {
            key: "outcome-question",
            path: "app/export.py",
            line: 20,
            lens: "pass-sec-exploit-chain:forward",
            kind: "exploit-chain",
            disposition: "doubted",
            word: "unverifiable",
            security_outcome: "question",
            title: "one hop to check",
          },
        ],
      },
      9,
      1,
    );
    const findings = parsed.record?.findings ?? [];
    expect(findings).toHaveLength(2);
    const outcomePartial = findings.find((f) => f.key === "outcome-partial")!;
    expect(isPartialChain(outcomePartial)).toBe(true);
    store.recordRoundFindings({ pr: 9, round_id: null, round_no: 1, head_sha: "h1" }, findings);
    expect(store.partialChainFindings(9).map((r) => r.finding_key)).toEqual(["outcome-partial"]);
    store.close();
  });
});

describe("the repository reads", () => {
  const repo = {
    head: new Map([
      ["app/views.py", '@app.route("/admin")\ndef admin():\n    return 1\n'],
      ["app/other.py", '@app.get("/health")\ndef health():\n    return 1\n'],
      ["README.md", "hello\n"],
    ]),
    base: new Map([["app/views.py", "def admin():\n    return 1\n"]]),
  };
  const files: PrFileEntry[] = [
    {
      filename: "app/views.py",
      status: "modified",
      additions: 1,
      deletions: 0,
      patch: '@@ -1,2 +1,3 @@\n+@app.route("/admin")\n def admin():\n     return 1',
    },
  ];
  const fake = (listing = true): RepoGitReader & { reads: string[] } => {
    const reads: string[] = [];
    return {
      reads,
      listFiles: async () =>
        listing ? [...repo.head].map(([path, text]) => ({ path, size: text.length })) : null,
      readFile: async (sha, path) => {
        reads.push(`${sha}:${path}`);
        return (sha === "H" ? repo.head : repo.base).get(path) ?? null;
      },
    };
  };

  // A caller whose deadline has passed has stopped waiting: not even the
  // listing is started. MUTATION: drop the `late()` guard on the listing in
  // securityFactsAt — the listing is issued, and this fails.
  it("an expired deadline issues no read at all, the listing included (db85c1c6b647)", async () => {
    let calls = 0;
    const reader: RepoGitReader = {
      listFiles: async () => (calls++, []),
      readFile: async () => (calls++, null),
    };
    const facts = await securityFactsAt(
      files,
      reader,
      { head: "H", base: "B" },
      { deadline: 5, now: () => 10 },
    );
    expect(calls).toBe(0);
    expect(facts.find((f) => f.check === "route-inventory")?.status).not.toBe("clear");
  });

  it("the facts over git equal the facts over a synchronous reader of the same commits", async () => {
    const sync = computeSecurityFacts(files, {
      readHead: (p) => repo.head.get(p) ?? null,
      readBase: (p) => repo.base.get(p) ?? null,
      listHead: () => [...repo.head.keys()],
    });
    const reader = fake();
    const viaGit = await securityFactsAt(files, reader, { head: "H", base: "B" });
    expect(viaGit).toEqual(sync);
    expect(reader.reads.length).toBeGreaterThan(0);
    expect(viaGit.find((f) => f.check === "route-inventory")?.status).not.toBe("unknown");
  });

  // More readable files than one chunk of reads, so a read past the
  // deadline would show. MUTATION: drop the `late()` check before each chunk
  // in securityFactsAt — the later chunks are issued, and this fails.
  it("past its deadline no further chunk of reads is issued, and a listed size spares the size read", async () => {
    const many = new Map(
      Array.from({ length: 20 }, (_, i) => [
        `app/r${String(i).padStart(2, "0")}.py`,
        `@app.get("/r${i}")\ndef r${i}():\n    return 1\n`,
      ]),
    );
    const head = new Map([...repo.head, ...many]);
    let clock = 0;
    const reads: string[] = [];
    const sized: Array<number | undefined> = [];
    const reader: RepoGitReader = {
      listFiles: async () => [...head].map(([path, text]) => ({ path, size: text.length })),
      readFile: async (sha, path, _max, size) => {
        reads.push(`${sha}:${path}`);
        sized.push(size);
        // the deadline passes while the first chunk is in flight
        clock = 10;
        return (sha === "H" ? head : repo.base).get(path) ?? null;
      },
    };
    const facts = await securityFactsAt(
      files,
      reader,
      { head: "H", base: "B" },
      { deadline: 5, now: () => clock },
    );
    // exactly the first chunk (eight reads, issued together), nothing after it
    expect(reads).toHaveLength(8);
    const inventory = facts.find((f) => f.check === "route-inventory");
    expect(inventory?.status).not.toBe("clear");
    expect(inventory?.detail).toMatch(/could not be read/);
    // the control: with no deadline every readable file is read
    reads.length = 0;
    clock = 0;
    await securityFactsAt(files, reader, { head: "H", base: "B" });
    expect(reads.length).toBeGreaterThan(20);
    // a head read carries the size the listing gave
    expect(sized.some((n) => typeof n === "number")).toBe(true);
  });

  it("no reader or no head is the diff-only checks; a failed listing is unknown, never clear", async () => {
    expect(await securityFactsAt(files, undefined, { head: "H", base: "B" })).toEqual(
      computeSecurityFacts(files, null),
    );
    const noList = await securityFactsAt(files, fake(false), { head: "H", base: "B" });
    expect(noList.find((f) => f.check === "route-inventory")?.status).toBe("unknown");
  });

  it("gitRepoReader runs ls-tree and cat-file only, caps sizes, and refuses a non-sha", async () => {
    const argv: string[][] = [];
    const exec: ExecFn = async (cmd, args) => {
      argv.push([cmd, ...args]);
      if (args[0] === "ls-tree")
        return {
          code: 0,
          stdout:
            "100644 blob aaa 12\tapp/views.py\0" +
            "160000 commit bbb -\tvendor/sub\0" +
            "120000 blob ccc 7\tlink\0",
          stderr: "",
        };
      if (args[1] === "-s")
        return { code: 0, stdout: args[2]!.endsWith("big.py") ? "9999999\n" : "5\n", stderr: "" };
      return { code: 0, stdout: "hello", stderr: "" };
    };
    const reader = gitRepoReader(exec, "/clone");
    expect(await reader.listFiles("0123abcd")).toEqual([{ path: "app/views.py", size: 12 }]);
    expect(await reader.readFile("0123abcd", "app/views.py")).toBe("hello");
    expect(await reader.readFile("0123abcd", "big.py")).toBeNull();
    const before = argv.length;
    expect(await reader.listFiles("HEAD")).toBeNull();
    expect(await reader.readFile("--output=x", "a")).toBeNull();
    expect(argv.length).toBe(before);
    for (const a of argv) {
      expect(a[0]).toBe("git");
      expect(["ls-tree", "cat-file"]).toContain(a[1]);
    }
  });
});
