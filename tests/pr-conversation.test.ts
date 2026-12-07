import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StateStore } from "../src/state.js";
import type { GateResult } from "@quickchatai/pi-quickreview/src/gate.js";
import { flushHeldWakes } from "../src/wakes.js";
import { PrConversation } from "../src/pr-conversation.js";
import { GitHubRequestError } from "@quickchatai/pi-quickreview/src/githubcore.js";

describe("blocked author's PR conversation", () => {
  let store: StateStore;
  let dir: string;
  let time: Date;
  const inject = vi.fn(async (_pr: number, _message: string) => {});
  const post = vi.fn(async (_pr: number, _body: string): Promise<GateResult> => ({
    executed: true,
    response: { id: 999 },
  }));
  const list = vi.fn(
    async (_pr: number) => [] as Array<{ id: number; user: string; body: string }>,
  );
  let conversation: PrConversation;
  beforeEach(() => {
    vi.resetAllMocks();
    inject.mockResolvedValue(undefined);
    post.mockResolvedValue({ executed: true, response: { id: 999 } });
    list.mockResolvedValue([]);
    time = new Date("2026-10-02T12:00:00Z");
    store = new StateStore(":memory:", () => time);
    store.upsertPr({
      number: 77,
      state: "awaiting_author",
      title: "Audit",
      author: "alice",
      head_sha: "abc",
      trigger_ts: null,
      stale_recheck: 0,
      migration_gate: 0,
    });
    store.recordReviewedHead(77, { head_sha: "abc", verdict: "REQUEST_CHANGES", round_no: 4 });
    dir = mkdtempSync(join(tmpdir(), "pr-conversation-"));
    conversation = new PrConversation({
      store,
      verdictDir: dir,
      botLogin: "review[bot]",
      inject,
      adapter: { createIssueComment: post, listIssueComments: list },
      now: () => time,
    });
  });
  afterEach(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const objection = {
    pr: 77,
    comment_id: 100,
    author: "alice",
    body: "Please reconsider this blocker.",
    created_at: "2026-10-02T12:00:00Z",
  };
  const answer = (id = 100, reply = "This is pre-existing debt; I concede this finding.") =>
    writeFileSync(
      join(dir, `pr-77-conversation-comment-${id}.json`),
      JSON.stringify({ pr: 77, comment_id: id, reply }),
    );
  const advance = (ms = 60_000) => {
    time = new Date(time.getTime() + ms);
  };

  it("delivers the objection once, posts a top-level answer, and preserves the standing verdict", async () => {
    expect(
      await conversation.accept({
        pr: 77,
        comment_id: 100,
        author: "alice",
        body: "This predates my PR. Please reconsider.",
        created_at: time.toISOString(),
      }),
    ).toBe(true);
    expect(inject).toHaveBeenCalledTimes(1);
    expect(inject.mock.calls[0]?.[1]).toContain("This predates my PR");
    expect(inject.mock.calls[0]?.[1]).toContain("pr-77-conversation-comment-100.json");
    expect(
      await conversation.accept({
        pr: 77,
        comment_id: 100,
        author: "alice",
        body: "This predates my PR. Please reconsider.",
        created_at: time.toISOString(),
      }),
    ).toBe(false);
    writeFileSync(
      join(dir, "pr-77-conversation-comment-100.json"),
      JSON.stringify({
        pr: 77,
        comment_id: 100,
        reply: "You are right: this predates the audit. I concede this finding.",
      }),
    );
    await conversation.sweep();
    expect(post).toHaveBeenCalledOnce();
    expect(post.mock.calls[0]?.[0]).toBe(77);
    expect(post.mock.calls[0]?.[1]).toContain("I concede this finding");
    await conversation.sweep();
    expect(post).toHaveBeenCalledOnce();
    expect(store.getPr(77)?.state).toBe("awaiting_author");
    expect(store.reviewedHead(77)?.verdict).toBe("REQUEST_CHANGES");
    expect(store.isBotComment(999)).toBe(true);
  });

  it.each([
    { author: "bob" },
    { author: "review[bot]" },
    { pr: 99 },
    { body: " " },
    { body: "[feedback] The review is noisy" },
    { comment_id: -1 },
    { created_at: null },
    { created_at: "invalid" },
    { created_at: "2026-09-01T00:00:00Z" },
  ])("refuses unrelated or invalid intake %j", async (patch) => {
    expect(await conversation.accept({ ...objection, ...patch })).toBe(false);
    expect(inject).not.toHaveBeenCalled();
    expect(store.reviewedHead(77)?.last_author_reply_at).toBeNull();
  });

  it.each(["APPROVE", "COMMENT", "NEEDS_HUMAN"])(
    "does not wake without a standing blocker (%s)",
    async (verdict) => {
      store.recordReviewedHead(77, { head_sha: "abc", verdict });
      expect(await conversation.accept(objection)).toBe(false);
      expect(inject).not.toHaveBeenCalled();
    },
  );

  it("fails closed for an unknown posting adapter", async () => {
    const missing = new PrConversation({
      store,
      verdictDir: dir,
      botLogin: "review[bot]",
      inject,
      adapter: {},
    });
    expect(await missing.accept(objection)).toBe(false);
  });

  it("accepts a shell-stamped blocking review and case-insensitive verified author", async () => {
    store.recordReviewedHead(77, { head_sha: "new", posted_event: "REQUEST_CHANGES" });
    expect(await conversation.accept({ ...objection, author: "ALICE" })).toBe(true);
  });

  it("holds while a round is running and delivers only after it finishes", async () => {
    const round = store.startRound(77, "first", ["pass-baseline"], 75);
    await conversation.accept(objection);
    expect(inject).not.toHaveBeenCalled();
    expect(store.heldWakes(77)).toHaveLength(1);
    advance(10 * 60_000);
    await conversation.sweep();
    expect(inject).not.toHaveBeenCalled();
    store.finishRound(round, "REQUEST_CHANGES", null);
    await flushHeldWakes({ store, inject }, 77);
    expect(inject).toHaveBeenCalledOnce();
  });

  it("holds a failed injection and does not lose the claimed objection to duplicate delivery", async () => {
    inject.mockRejectedValueOnce(new Error("session unavailable"));
    await conversation.accept(objection);
    expect(store.heldWakes(77)).toHaveLength(1);
    advance(6 * 60_000);
    await conversation.sweep();
    expect(inject).toHaveBeenCalledTimes(1);
    await flushHeldWakes({ store, inject }, 77);
    expect(inject).toHaveBeenCalledTimes(2);
    expect(store.heldWakes(77)).toHaveLength(0);
    expect(await conversation.accept(objection)).toBe(false);
  });

  it("retains and recovers an evicted wake rather than silently losing the objection", async () => {
    inject.mockRejectedValueOnce(new Error("session unavailable"));
    await conversation.accept(objection);
    for (let i = 0; i < 6; i++) store.holdWake(77, `later ${i}`, "other");
    advance(6 * 60_000);
    await conversation.sweep();
    expect(
      inject.mock.calls.some((c) => c[1].includes("pr-77-conversation-comment-100.json")),
    ).toBe(true);
    expect(conversation.context(77)).toContain("pending");
  });

  it("persists an obligation across daemon restart and carries it into an explicit review", async () => {
    await conversation.accept(objection);
    conversation = new PrConversation({
      store,
      verdictDir: dir,
      botLogin: "review[bot]",
      inject,
      adapter: { createIssueComment: post, listIssueComments: list },
      now: () => time,
    });
    expect(await conversation.accept(objection)).toBe(false);
    expect(conversation.context(77)).toContain("Please reconsider this blocker");
    answer();
    await conversation.sweep();
    expect(post).toHaveBeenCalledOnce();
    expect(conversation.context(77)).toContain("I concede this finding");
  });

  it("does not restamp new evidence on replay after another explicit review", async () => {
    await conversation.accept(objection);
    expect(store.reviewedHead(77)?.last_author_reply_at).not.toBeNull();
    store.recordReviewedHead(77, { head_sha: "abc", verdict: "REQUEST_CHANGES" });
    advance();
    expect(await conversation.accept(objection)).toBe(false);
    expect(store.reviewedHead(77)?.last_author_reply_at).toBeNull();
  });

  it("recovers a landed reply after its POST response was lost, without posting twice", async () => {
    await conversation.accept(objection);
    answer();
    post.mockRejectedValueOnce(new Error("response lost"));
    await conversation.sweep();
    const landedBody = post.mock.calls[0]![1];
    list.mockResolvedValue([{ id: 888, user: "review[bot]", body: landedBody }]);
    advance();
    await conversation.sweep();
    expect(post).toHaveBeenCalledTimes(1);
    expect(store.isBotComment(888)).toBe(true);
    expect(conversation.context(77)).toContain("answered");
  });

  it("never blindly reposts after an unreadable reconciliation read", async () => {
    await conversation.accept(objection);
    answer();
    list.mockRejectedValue(new Error("API unknown"));
    await conversation.sweep();
    expect(post).not.toHaveBeenCalled();
    advance();
    await conversation.sweep();
    expect(post).not.toHaveBeenCalled();
  });

  it("locks the first answer across a failed POST even if a later file changes it", async () => {
    await conversation.accept(objection);
    answer();
    post.mockRejectedValueOnce(new Error("temporary"));
    await conversation.sweep();
    answer(100, "different answer");
    // The failed POST's outcome is unknown: it is posted again only once
    // GitHub has shown twice, apart, that it is not there.
    for (let i = 0; i < 4 && post.mock.calls.length < 2; i++) {
      advance();
      await conversation.sweep();
    }
    expect(post.mock.calls[1]![1]).toBe(post.mock.calls[0]![1]);
  });

  it("rejects unclaimed or cross-PR response files without posting", async () => {
    answer(101);
    await conversation.accept(objection);
    writeFileSync(
      join(dir, "pr-78-conversation-comment-100.json"),
      JSON.stringify({ pr: 78, comment_id: 100, reply: "forged" }),
    );
    await conversation.sweep();
    expect(post).not.toHaveBeenCalled();
  });

  it("allows an in-place JSON write to settle before rejecting it", async () => {
    await conversation.accept(objection);
    writeFileSync(join(dir, "pr-77-conversation-comment-100.json"), "{");
    await conversation.sweep();
    answer();
    await conversation.sweep();
    expect(post).toHaveBeenCalledOnce();
  });

  it("rejects a broken answer only after it sat unchanged past the settle window", async () => {
    await conversation.accept(objection);
    const file = join(dir, "pr-77-conversation-comment-100.json");
    writeFileSync(file, '{"pr": 77, "comm');
    await conversation.sweep();
    // A second sweep moments later (the reconcile sweep beside the verdict
    // sweep) sees the same stalled bytes: the writer may still be mid-file.
    advance(300);
    await conversation.sweep();
    expect(existsSync(file)).toBe(true);
    expect(store.prEvents(77, ["pr_conversation_decision_rejected"])).toEqual([]);
    advance(3_000);
    await conversation.sweep();
    expect(existsSync(file)).toBe(false);
    expect(store.prEvents(77, ["pr_conversation_decision_rejected"])).toHaveLength(1);
  });

  it("preserves an answer on unreadable PR state without consuming it", async () => {
    await conversation.accept(objection);
    answer();
    post.mockResolvedValueOnce({ executed: false, blocked: "pr-unreadable" });
    await conversation.sweep();
    expect(conversation.context(77)).toContain("pending");
    advance();
    await conversation.sweep();
    expect(post).toHaveBeenCalledTimes(2);
    expect(conversation.context(77)).toContain("answered");
  });

  // MUTATION: throw the guard's unreadable refusal without its `blockedBy`
  // again — the answer is retried a minute later, inside GitHub's wait, and
  // this fails.
  it("an unreadable PR state behind a rate limit waits out GitHub's requested wait", async () => {
    await conversation.accept(objection);
    answer();
    post.mockResolvedValueOnce({
      executed: false,
      blocked: "pr-unreadable",
      blockedBy: { kind: "rate_limited", status: 429, retryAfterMs: 10 * 60_000, detail: "x" },
    });
    await conversation.sweep();
    advance();
    await conversation.sweep();
    expect(post).toHaveBeenCalledTimes(1);
    advance(9 * 60_000 + 1_000);
    await conversation.sweep();
    expect(post).toHaveBeenCalledTimes(2);
    expect(conversation.context(77)).toContain("answered");
  });

  it("does not answer after a PR closes, and dry-run records one intent", async () => {
    await conversation.accept(objection);
    answer();
    post.mockResolvedValue({ executed: false, dryRunFile: "intent.json" });
    await conversation.sweep();
    expect(post).toHaveBeenCalledOnce();
    await conversation.sweep();
    expect(post).toHaveBeenCalledOnce();
    await conversation.accept({ ...objection, comment_id: 101 });
    answer(101);
    store.db.prepare("UPDATE pr_state SET state = 'closed' WHERE number = 77").run();
    await conversation.sweep();
    expect(post).toHaveBeenCalledOnce();
    expect(await conversation.accept({ ...objection, comment_id: 102 })).toBe(false);
  });

  it("recovers recent captured author comments after downtime, not feedback or history", async () => {
    advance(1000);
    for (const c of [
      { comment_id: 100, author: "alice", body: "Please reconsider" },
      { comment_id: 101, author: "bob", body: "unrelated" },
      { comment_id: 102, author: "alice", body: "[feedback] Too noisy", tagged: true },
      { comment_id: 103, author: "alice", body: "older", created_at: "2026-09-01T00:00:00Z" },
      { comment_id: 104, author: "alice", body: "unknown timestamp", created_at: null },
    ])
      store.recordPrComment({
        pr: 77,
        source: "issue_comment",
        created_at: time.toISOString(),
        ...c,
      });
    await conversation.sweep();
    expect(inject).toHaveBeenCalledOnce();
    await conversation.sweep();
    expect(inject).toHaveBeenCalledOnce();
  });

  // MUTATION: drop the `isSecurityCommand` clause from `PrConversation.accept`
  // — the recovery sweep claims the security command and this fails.
  // MUTATION: drop the STATE_REQUEST clause from `PrConversation.accept` — the
  // recovery sweep claims the state-machines command and this fails.
  it.each(["@review security\nplease", "@review state-machines\nplease"])(
    "never claims the author's review-request command %j as a reply, on intake or recovery",
    async (body) => {
      const command = { ...objection, comment_id: 300, body };
      expect(await conversation.accept(command)).toBe(false);
      advance(1000);
      store.recordPrComment({
        ...command,
        source: "issue_comment",
        created_at: time.toISOString(),
      });
      await conversation.sweep();
      expect(inject).not.toHaveBeenCalled();
      expect(post).not.toHaveBeenCalled();
      expect(store.reviewedHead(77)?.last_author_reply_at).toBeNull();
      expect(
        store.db.prepare("SELECT COUNT(*) AS n FROM pr_conversation WHERE comment_id = 300").get(),
      ).toEqual({ n: 0 });
      // The control: an ordinary author comment beside it is still recovered.
      store.recordPrComment({
        ...objection,
        source: "issue_comment",
        created_at: time.toISOString(),
      });
      await conversation.sweep();
      expect(inject).toHaveBeenCalledOnce();
      expect(inject.mock.calls[0]?.[1]).toContain("comment 100");
    },
  );

  it("pre-review chatter cannot starve the bounded recovery batch", async () => {
    for (let i = 0; i < 30; i++)
      store.recordPrComment({
        ...objection,
        comment_id: 200 + i,
        source: "issue_comment",
        created_at: "2026-10-02T11:30:00Z",
      });
    advance(1000);
    store.recordPrComment({
      ...objection,
      source: "issue_comment",
      created_at: time.toISOString(),
    });
    await conversation.sweep();
    expect(inject).toHaveBeenCalledOnce();
    expect(inject.mock.calls[0]?.[1]).toContain("comment 100");
  });

  it("recovers an objection missed before a later blocking review re-stamps the head", async () => {
    const first = store.startRound(77, "first", ["pass-baseline"], 75);
    store.finishRound(first, "REQUEST_CHANGES", null);
    advance(1000);
    store.recordPrComment({
      ...objection,
      source: "issue_comment",
      created_at: time.toISOString(),
    });
    advance(1000);
    store.recordReviewedHead(77, { head_sha: "abc", verdict: "REQUEST_CHANGES", round_no: 5 });
    await conversation.sweep();
    expect(inject).toHaveBeenCalledOnce();
  });

  // An objection written while an earlier blocking review stood answers
  // that review, at its head, not the head the mark was later re-stamped at.
  // MUTATION: insert `mark.head_sha` for every accepted comment in accept() — this fails.
  it("labels a recovered objection with the head of the blocking review that stood when it was written", async () => {
    const first = store.startRound(77, "first", ["pass-baseline"], 75, { head_sha: "old1234" });
    store.finishRound(first, "REQUEST_CHANGES", null);
    advance(1000);
    store.recordPrComment({
      ...objection,
      source: "issue_comment",
      created_at: time.toISOString(),
    });
    advance(1000);
    store.recordReviewedHead(77, { head_sha: "new5678", verdict: "REQUEST_CHANGES", round_no: 5 });
    await conversation.sweep();
    expect(inject).toHaveBeenCalledOnce();
    expect(inject.mock.calls[0]?.[1]).toContain("Reviewed head: old1234;");
    expect(conversation.context(77)).toContain("reviewed head old1234;");
  });

  // Honest unknown: a round that never recorded its head is not labelled
  // with the mark's.
  it("labels the head unknown when the blocking review that stood never recorded one", async () => {
    const first = store.startRound(77, "first", ["pass-baseline"], 75);
    store.finishRound(first, "REQUEST_CHANGES", null);
    advance(1000);
    store.recordPrComment({
      ...objection,
      source: "issue_comment",
      created_at: time.toISOString(),
    });
    advance(1000);
    store.recordReviewedHead(77, { head_sha: "new5678", verdict: "REQUEST_CHANGES", round_no: 5 });
    await conversation.sweep();
    expect(inject.mock.calls[0]?.[1]).toContain("Reviewed head: unknown;");
    expect(inject.mock.calls[0]?.[1]).not.toContain("new5678;");
    expect(conversation.context(77)).toContain("reviewed head unknown;");
  });

  // An objection older than the latest review is not an author reply SINCE
  // it: recovering it must not unlock a re-review of the reviewed head.
  // MUTATION: call `noteAuthorReply` for a historical comment in accept() — this fails.
  it("a recovered objection older than the latest review is not new evidence against it", async () => {
    const first = store.startRound(77, "first", ["pass-baseline"], 75, { head_sha: "abc" });
    store.finishRound(first, "REQUEST_CHANGES", null);
    advance(1000);
    store.recordPrComment({
      ...objection,
      source: "issue_comment",
      created_at: time.toISOString(),
    });
    advance(1000);
    store.recordReviewedHead(77, { head_sha: "abc", verdict: "REQUEST_CHANGES", round_no: 5 });
    await conversation.sweep();
    expect(inject).toHaveBeenCalledOnce();
    expect(store.reviewedHead(77)?.last_author_reply_at).toBeNull();
    // The control: a reply written after the latest review is new evidence.
    advance(1000);
    expect(
      await conversation.accept({ ...objection, comment_id: 101, created_at: time.toISOString() }),
    ).toBe(true);
    expect(store.reviewedHead(77)?.last_author_reply_at).toBe(time.toISOString());
  });

  // Requests are never claimed, so they stay recovery candidates on every
  // sweep: the bounded batch must be counted in replies, not in rows.
  // MUTATION: put `LIMIT 25` back on the recovery query — this fails.
  it("a run of review-request commands cannot starve the bounded recovery batch", async () => {
    advance(1000);
    for (let i = 0; i < 30; i++)
      store.recordPrComment({
        ...objection,
        comment_id: 200 + i,
        body: i % 2 ? "@review security" : "@review state-machines",
        source: "issue_comment",
        created_at: time.toISOString(),
      });
    advance(1000);
    store.recordPrComment({
      ...objection,
      comment_id: 300,
      source: "issue_comment",
      created_at: time.toISOString(),
    });
    await conversation.sweep();
    expect(inject).toHaveBeenCalledOnce();
    expect(inject.mock.calls[0]?.[1]).toContain("comment 300");
  });

  // A daemon that stops during the POST leaves its outcome unknown, and a
  // read just after the restart may not show the comment yet: nothing is
  // posted until GitHub has had time to show it, and then has shown twice,
  // apart, that it is not there.
  // MUTATION: drop the uncertain-attempt check before createIssueComment in sweep() — this fails.
  it("a restart during the POST does not post the answer again on one read that misses it", async () => {
    await conversation.accept(objection);
    answer();
    let landed: string | null = null;
    post.mockImplementationOnce(async (_pr, body) => {
      landed = body;
      return new Promise<GateResult>(() => {}); // the daemon stops mid-POST
    });
    void conversation.sweep();
    await vi.waitFor(() => expect(post).toHaveBeenCalledOnce());
    expect(landed).not.toBeNull();
    const restarted = new PrConversation({
      store,
      verdictDir: dir,
      botLogin: "review[bot]",
      inject,
      adapter: { createIssueComment: post, listIssueComments: list },
      now: () => time,
    });
    // GitHub's list lags: the comment that landed is not shown yet.
    advance(10_000);
    await restarted.sweep();
    expect(post).toHaveBeenCalledOnce();
    advance(3 * 60_000);
    await restarted.sweep();
    expect(post).toHaveBeenCalledOnce();
    // It shows up: confirmed from GitHub, never posted twice.
    list.mockResolvedValue([{ id: 888, user: "review[bot]", body: landed! }]);
    advance(60_000);
    await restarted.sweep();
    expect(post).toHaveBeenCalledOnce();
    expect(store.isBotComment(888)).toBe(true);
    expect(restarted.context(77)).toContain("answered");
  });

  // The control: when GitHub shows twice, apart, that the answer is not
  // there, it is posted.
  it("posts again only after two reads apart, past the quiet window, miss the earlier POST", async () => {
    await conversation.accept(objection);
    answer();
    post.mockRejectedValueOnce(
      new GitHubRequestError("POST", "/repos/o/r/issues/77/comments", 502, "Bad Gateway"),
    );
    await conversation.sweep();
    expect(post).toHaveBeenCalledOnce();
    for (let i = 0; i < 4; i++) {
      advance(60_000);
      await conversation.sweep();
    }
    expect(post).toHaveBeenCalledTimes(2);
    expect(post.mock.calls[1]![1]).toBe(post.mock.calls[0]![1]);
    expect(conversation.context(77)).toContain("answered");
  });

  it("accepts a late valid answer without reissuing work after delivery exhaustion", async () => {
    await conversation.accept(objection);
    for (let i = 0; i < 3; i++) {
      advance(6 * 60_000);
      await conversation.sweep();
    }
    expect(conversation.context(77)).toContain("failed");
    answer();
    await conversation.sweep();
    expect(post).toHaveBeenCalledOnce();
    expect(inject).toHaveBeenCalledTimes(3);
  });

  it("a run of 502s does not fail the answer: the long schedule, no strike, then the anomaly", async () => {
    await conversation.accept(objection);
    answer();
    list.mockRejectedValue(
      new GitHubRequestError("GET", "/repos/o/r/issues/77/comments", 502, "Bad Gateway"),
    );
    // About 1, 2, 5, 15, 30, 60, 60 minutes: seven waits, eight attempts.
    for (const waitMin of [1, 2, 5, 15, 30, 60, 60]) {
      await conversation.sweep();
      expect(conversation.context(77)).toContain("pending");
      // Not before its time: no read inside the wait.
      const reads = list.mock.calls.length;
      advance(waitMin * 60_000 - 1000);
      await conversation.sweep();
      expect(list.mock.calls.length).toBe(reads);
      advance(1000);
    }
    expect(store.anomalies().some((e) => e.kind === "pr_conversation_failed")).toBe(false);
    const row = store.db
      .prepare("SELECT attempts, transient_attempts FROM pr_conversation WHERE comment_id = 100")
      .get() as { attempts: number; transient_attempts: number };
    expect(row).toEqual({ attempts: 0, transient_attempts: 7 });
    // The eighth failure spends the schedule: the existing terminal path.
    await conversation.sweep();
    expect(list).toHaveBeenCalledTimes(8);
    expect(conversation.context(77)).toContain("failed");
    expect(post).not.toHaveBeenCalled();
    expect(store.anomalies().some((e) => e.kind === "pr_conversation_failed")).toBe(true);
  });

  it("a rate limit waits as long as GitHub asked, when that is longer than the schedule", async () => {
    await conversation.accept(objection);
    answer();
    list.mockRejectedValueOnce(
      new GitHubRequestError("GET", "/repos/o/r/issues/77/comments", 429, "slow down", 10 * 60_000),
    );
    await conversation.sweep();
    advance(9 * 60_000);
    await conversation.sweep();
    expect(post).not.toHaveBeenCalled();
    advance(60_000);
    await conversation.sweep();
    expect(post).toHaveBeenCalledOnce();
    expect(conversation.context(77)).toContain("answered");
  });

  it("a refusal (4xx) still spends one of three strikes", async () => {
    await conversation.accept(objection);
    answer();
    list.mockRejectedValue(
      new GitHubRequestError("GET", "/repos/o/r/issues/77/comments", 404, "Not Found"),
    );
    for (let i = 0; i < 3; i++) {
      advance(3 * 60_000);
      await conversation.sweep();
    }
    expect(conversation.context(77)).toContain("failed");
    expect(store.anomalies().some((e) => e.kind === "pr_conversation_failed")).toBe(true);
  });

  it("retains failed response work with an observable anomaly after finite retries", async () => {
    await conversation.accept(objection);
    answer();
    list.mockRejectedValue(new Error("API failure"));
    for (let i = 0; i < 3; i++) {
      advance(3 * 60_000);
      await conversation.sweep();
    }
    expect(conversation.context(77)).toContain("failed");
    expect(post).not.toHaveBeenCalled();
    expect(store.anomalies().some((e) => e.kind === "pr_conversation_failed")).toBe(true);
  });
});
