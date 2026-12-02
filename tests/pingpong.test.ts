import { StateStore } from "../src/state.js";
import { describe, expect, it, beforeEach, afterEach, vi } from "vitest";
import { GitHubRequestError, type ReviewCommentFull } from "../src/github.js";
import Database from "better-sqlite3";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildWakeMessage,
  classifyThreadDecisionError,
  MAX_EXCHANGES_PER_FINDING,
  normalizeThreadOutcome,
  PingPongLedger,
  postReply,
  replyMarker,
  ReplyPrUnreadable,
  ThreadDecisionWatcher,
  threadIdOf,
  validateThreadDecision,
  wakeResponsePath,
  writeWakeResponse,
  type AuthorReplyEvent,
} from "../src/pingpong.js";

const event: AuthorReplyEvent = {
  pr: 77,
  comment_id: 5001,
  in_reply_to_id: 4000,
  body: "This is already handled upstream,\nsee the guard in helpers.py.",
  author: "some-dev",
  path: "app/x.py",
};

let db: Database.Database;
let ledger: PingPongLedger;

beforeEach(() => {
  db = new Database(":memory:");
  ledger = new PingPongLedger(db);
});
afterEach(() => db.close());

describe("thread identity", () => {
  it("uses the thread root, falling back to the comment itself", () => {
    expect(threadIdOf(event)).toBe(4000);
    expect(threadIdOf({ comment_id: 9, in_reply_to_id: 0 })).toBe(9);
  });
});

describe("one reply per author message", () => {
  it("claims a message exactly once", () => {
    expect(ledger.claimAuthorMessage(event)).toBe(true);
    expect(ledger.claimAuthorMessage(event)).toBe(false);
  });

  it("claims different messages in the same thread independently", () => {
    expect(ledger.claimAuthorMessage(event)).toBe(true);
    expect(ledger.claimAuthorMessage({ ...event, comment_id: 5002 })).toBe(true);
  });
});

describe("exchange cap", () => {
  it("allows three exchanges, marking the third as final", () => {
    expect(MAX_EXCHANGES_PER_FINDING).toBe(3);
    expect(ledger.discipline(4000)).toEqual({ allowed: true, exchanges: 0, final: false });
    ledger.recordExchange(4000, 77);
    expect(ledger.discipline(4000)).toEqual({ allowed: true, exchanges: 1, final: false });
    ledger.recordExchange(4000, 77);
    expect(ledger.discipline(4000)).toEqual({ allowed: true, exchanges: 2, final: true });
  });

  it("blocks the fourth exchange with the cap reason", () => {
    for (let i = 0; i < 3; i++) ledger.recordExchange(4000, 77);
    expect(ledger.discipline(4000)).toEqual({
      allowed: false,
      exchanges: 3,
      final: true,
      reason: "exchange-cap-reached",
    });
  });

  it("counts per thread, not per PR", () => {
    for (let i = 0; i < 3; i++) ledger.recordExchange(4000, 77);
    expect(ledger.discipline(4001).allowed).toBe(true);
  });

  it("persists across ledger instances on the same db", () => {
    ledger.recordExchange(4000, 77);
    expect(new PingPongLedger(db).exchanges(4000)).toBe(1);
  });
});

describe("the thread decision's outcome field", () => {
  const base = { pr: 77, thread_id: 4000, comment_id: 5001, resolution: "resolve", reply: "r" };
  it("folds the known spellings onto fixed | refuted | held", () => {
    expect(["fixed", "Fix", "addressed"].map(normalizeThreadOutcome)).toEqual([
      "fixed",
      "fixed",
      "fixed",
    ]);
    expect(["refuted", "REFUTE"].map(normalizeThreadOutcome)).toEqual(["refuted", "refuted"]);
    expect(["held", "hold", "upheld", "keep-open"].map(normalizeThreadOutcome)).toEqual([
      "held",
      "held",
      "held",
      "held",
    ]);
  });
  it("drops anything else — 'conceded' included, which means fixed and refuted alike — and never rejects", () => {
    for (const outcome of ["conceded", "unknown", "maybe", 3, null, "constructor", "toString"]) {
      const r = validateThreadDecision({ ...base, outcome });
      expect(r.ok).toBe(true);
      expect(r.ok && "outcome" in r.value).toBe(false);
    }
    const ok = validateThreadDecision({ ...base, outcome: "fixed" });
    expect(ok.ok && ok.value.outcome).toBe("fixed");
  });
  it("the wake asks for it in both shapes, as optional", () => {
    const msg = buildWakeMessage(event, {}, ledger.discipline(4000));
    expect(msg).toContain('"outcome":"fixed|refuted|held"');
    expect(msg).toContain("Leave it out when you cannot tell.");
    for (let i = 0; i < 3; i++) ledger.recordExchange(4000, 77);
    const capped = buildWakeMessage(event, {}, ledger.discipline(4000));
    expect(capped).toContain('"outcome":"fixed|refuted|held"');
  });
});

describe("buildWakeMessage", () => {
  it("carries thread context, the quoted message and the discipline rules", () => {
    const msg = buildWakeMessage(
      event,
      {
        finding_id: "F2",
        finding: "[blocker] missing await",
        head_sha: "abc123",
        worktree: "wt/pr-77",
      },
      ledger.discipline(4000),
    );

    expect(msg).toContain("# Author reply — PR #77");
    expect(msg).toContain("`4000`");
    expect(msg).toContain("ledger F2");
    expect(msg).toContain("app/x.py");
    expect(msg).toContain("@some-dev");
    expect(msg).toContain("abc123");
    expect(msg).toContain("Exchanges so far in this thread**: 0/3");
    expect(msg).toContain("[blocker] missing await");
    expect(msg).toContain("> This is already handled upstream,");
    expect(msg).toContain("> see the guard in helpers.py.");
    expect(msg).toContain("Post **one** reply");
    expect(msg).toContain("Never change a posted verdict");
    expect(msg).toContain("No new findings");
    expect(msg).toContain("human_requested");
  });

  it("warns that the reply is the last one when the cap is one away", () => {
    ledger.recordExchange(4000, 77);
    ledger.recordExchange(4000, 77);
    const msg = buildWakeMessage(event, {}, ledger.discipline(4000));
    expect(msg).toContain("exchange 3/3");
    expect(msg).toContain("Concede or hold in this reply");
  });

  // MUTATION: put the fixed "re-add the `AI review requested` label (or
  // re-request the `review` team)" back into the hold line — this fails.
  it("the hold names the repository's own review triggers, and none it does not have", () => {
    const both = buildWakeMessage(
      event,
      { review_request: { label: "needs-bot-review", team: "acme/reviewers" } },
      ledger.discipline(4000),
    );
    expect(both).toContain(
      "re-add the `needs-bot-review` label (or re-request the `acme/reviewers` team) when ready",
    );
    expect(both).not.toContain("AI review requested");
    // No [github] review_team: there is no team to re-request.
    const labelOnly = buildWakeMessage(
      event,
      { review_request: { label: "needs-bot-review", team: "" } },
      ledger.discipline(4000),
    );
    expect(labelOnly).toContain("re-add the `needs-bot-review` label when ready");
    expect(labelOnly).not.toContain("re-request the `");
    // Nothing known about the triggers: no trigger is named at all.
    const unknown = buildWakeMessage(event, {}, ledger.discipline(4000));
    expect(unknown).toContain("re-request a review when ready");
    expect(unknown).not.toContain("AI review requested");
    expect(unknown).not.toContain("`review` team");
  });

  it("tells the session not to reply at all once the cap is reached", () => {
    for (let i = 0; i < 3; i++) ledger.recordExchange(4000, 77);
    const msg = buildWakeMessage(event, {}, ledger.discipline(4000));
    expect(msg).toContain("**Do not reply again.**");
    expect(msg).not.toContain("Post **one** reply");
  });
});

describe("postReply", () => {
  it("does not repeat a reply whose decision receipt is already committed", async () => {
    const adapter = {
      createReviewCommentReply: vi
        .fn()
        .mockResolvedValue({ executed: true, response: { id: 6001 } }),
    };
    const store = { registerGatedBotComment: vi.fn(), logEvent: vi.fn() };
    const input = { pr: 77, thread_id: 4000, body: "Thanks.", decision_comment_id: 5001 };
    expect((await postReply({ adapter, store, ledger }, input)).posted).toBe(true);
    expect((await postReply({ adapter, store, ledger }, input)).posted).toBe(true);
    expect(adapter.createReviewCommentReply).toHaveBeenCalledTimes(1);
    expect(ledger.exchanges(4000)).toBe(1);
  });

  function deps(
    createReviewCommentReply: (n: number, commentId: number, body: string) => Promise<never>,
  ) {
    return {
      adapter: { createReviewCommentReply },
      store: { registerGatedBotComment: vi.fn(), logEvent: vi.fn() },
      ledger,
    };
  }

  it("posts through the gate, counts the exchange and registers the id", async () => {
    const fn = vi.fn().mockResolvedValue({ executed: true, response: { id: 6001 } });
    const d = deps(fn);
    const out = await postReply(d, { pr: 77, thread_id: 4000, body: "Holding this one." });

    expect(fn).toHaveBeenCalledWith(77, 4000, "Holding this one.");
    expect(out).toMatchObject({ posted: true, exchanges: 1, registered: 6001 });
    // A reply in thread 4000, never a thread of its own (`qcr why`).
    expect(d.store.registerGatedBotComment).toHaveBeenCalledWith(
      6001,
      77,
      "review_comment",
      null,
      4000,
    );
  });

  it("counts the exchange in dry-run too, without registering an id", async () => {
    const fn = vi.fn().mockResolvedValue({ executed: false, dryRunFile: "/tmp/r.json" });
    const d = deps(fn);
    const out = await postReply(d, { pr: 77, thread_id: 4000, body: "x" });

    expect(out.posted).toBe(true);
    expect(out.registered).toBeUndefined();
    expect(d.store.registerGatedBotComment).not.toHaveBeenCalled();
    expect(d.store.logEvent).toHaveBeenCalledWith(
      "pingpong_reply_intent",
      77,
      expect.objectContaining({ thread_id: 4000 }),
    );
  });

  it("a guard-refused reply is not posted and does not spend an exchange", async () => {
    const fn = vi.fn().mockResolvedValue({ executed: false, blocked: "pr-unreadable" });
    const d = deps(fn);
    const out = await postReply(d, { pr: 77, thread_id: 4000, body: "x" });

    expect(out).toMatchObject({ posted: false, exchanges: 0, blocked: "pr-unreadable" });
    expect(ledger.discipline(4000).exchanges).toBe(0);
    expect(d.store.logEvent).not.toHaveBeenCalledWith(
      "pingpong_reply_intent",
      expect.anything(),
      expect.anything(),
    );
  });

  it("suppresses the post once the exchange cap is reached", async () => {
    for (let i = 0; i < 3; i++) ledger.recordExchange(4000, 77);
    const fn = vi.fn();
    const d = deps(fn);
    const out = await postReply(d, { pr: 77, thread_id: 4000, body: "one more thing" });

    expect(fn).not.toHaveBeenCalled();
    expect(out).toEqual({ posted: false, exchanges: 3, reason: "exchange-cap-reached" });
    expect(d.store.logEvent).toHaveBeenCalledWith(
      "pingpong_reply_suppressed",
      77,
      expect.objectContaining({ reason: "exchange-cap-reached" }),
    );
  });
});

describe("structured thread decision", () => {
  let root: string;
  beforeEach(() => (root = mkdtempSync(join(tmpdir(), "qcr-thread-decision-"))));
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  const harness = () => {
    const createReviewCommentReply = vi
      .fn()
      .mockResolvedValue({ executed: true, response: { id: 6001 } });
    const resolveOwnReviewThread = vi
      .fn()
      .mockResolvedValue({ skipped: null, result: { executed: true } });
    const store = { registerGatedBotComment: vi.fn(), logEvent: vi.fn() };
    const watcher = new ThreadDecisionWatcher({
      adapter: { createReviewCommentReply, resolveOwnReviewThread },
      store,
      ledger,
      verdictDir: root,
    });
    return { watcher, createReviewCommentReply, resolveOwnReviewThread, store };
  };

  it("waits through a partial in-place write instead of archiving it malformed", async () => {
    ledger.claimAuthorMessage(event);
    const h = harness();
    const name = "pr-77-thread-4000-comment-5001.json";
    const path = join(root, name);
    writeFileSync(path, '{"pr":77');

    expect(await h.watcher.handleFile(name)).toBe(false);
    expect(h.store.logEvent).not.toHaveBeenCalledWith(
      "pingpong_decision_malformed",
      77,
      expect.anything(),
    );
    writeFileSync(
      path,
      JSON.stringify({
        pr: 77,
        thread_id: 4000,
        comment_id: 5001,
        resolution: "resolve",
        reply: "Addressed.",
      }),
    );
    expect(await h.watcher.handleFile(name)).toBe(true);
    expect(h.createReviewCommentReply).toHaveBeenCalledTimes(1);
    expect(h.resolveOwnReviewThread).toHaveBeenCalledTimes(1);
  });

  it("archives a genuinely malformed body only once it sat unchanged for the settle window", async () => {
    let now = new Date("2026-08-26T09:00:00Z");
    const store = { registerGatedBotComment: vi.fn(), logEvent: vi.fn() };
    const watcher = new ThreadDecisionWatcher({
      adapter: { createReviewCommentReply: vi.fn(), resolveOwnReviewThread: vi.fn() },
      store,
      ledger,
      verdictDir: root,
      now: () => now,
      malformedSettleMs: 250,
    });
    for (const [name, body] of [
      ["pr-77-thread-4000-comment-5001.json", '{"pr":77'],
      ["pr-77-thread-4000-comment-5002.json", '{"pr":77}'], // parses, wrong shape
    ] as const) {
      writeFileSync(join(root, name), body);
      expect(await watcher.handleFile(name)).toBe(false);
      // The same partial bytes seen again inside the window are still provisional.
      now = new Date(now.getTime() + 100);
      expect(await watcher.handleFile(name)).toBe(false);
      expect(store.logEvent).not.toHaveBeenCalledWith(
        "pingpong_decision_malformed",
        77,
        expect.objectContaining({ file: name }),
      );
      now = new Date(now.getTime() + 150);
      expect(await watcher.handleFile(name)).toBe(true);
      expect(store.logEvent).toHaveBeenCalledWith(
        "pingpong_decision_malformed",
        77,
        expect.objectContaining({ file: name }),
      );
      watcher.stop();
    }
  });

  // The decision file's optional `outcome` is the session's own
  // account of the finding's fate. It is recorded on the applied event — the
  // outcome capture's strongest evidence for the thread — and changes nothing
  // the daemon does with the decision.
  it("records the decision's outcome on the applied event, and nothing else changes", async () => {
    ledger.claimAuthorMessage(event);
    const h = harness();
    const name = "pr-77-thread-4000-comment-5001.json";
    writeFileSync(
      join(root, name),
      JSON.stringify({
        pr: 77,
        thread_id: 4000,
        comment_id: 5001,
        resolution: "resolve",
        reply: "Agreed — it does not apply here.",
        outcome: "Refuted",
      }),
    );
    expect(await h.watcher.handleFile(name)).toBe(true);
    expect(h.resolveOwnReviewThread).toHaveBeenCalledWith(77, 4000);
    expect(h.store.logEvent).toHaveBeenCalledWith(
      "pingpong_decision_applied",
      77,
      expect.objectContaining({ thread_id: 4000, comment_id: 5001, outcome: "refuted" }),
    );
  });

  it("a decision without an outcome applies exactly as before and records none", async () => {
    ledger.claimAuthorMessage(event);
    const h = harness();
    const name = "pr-77-thread-4000-comment-5001.json";
    writeFileSync(
      join(root, name),
      JSON.stringify({
        pr: 77,
        thread_id: 4000,
        comment_id: 5001,
        resolution: "keep_open",
        reply: "Holding.",
      }),
    );
    expect(await h.watcher.handleFile(name)).toBe(true);
    expect(h.resolveOwnReviewThread).not.toHaveBeenCalled();
    expect(h.store.logEvent).toHaveBeenCalledWith(
      "pingpong_decision_applied",
      77,
      expect.objectContaining({ resolution: "keep_open", outcome: null }),
    );
  });

  it("posts the checked response and resolves the claimed bot thread", async () => {
    ledger.claimAuthorMessage(event);
    const h = harness();
    const name = "pr-77-thread-4000-comment-5001.json";
    writeFileSync(
      join(root, name),
      JSON.stringify({
        pr: 77,
        thread_id: 4000,
        comment_id: 5001,
        resolution: "resolve",
        reply: "Agreed — the guard covers this case.",
        reason: "verified helpers.py guard",
      }),
    );

    expect(await h.watcher.handleFile(name)).toBe(true);
    expect(h.createReviewCommentReply).toHaveBeenCalledWith(
      77,
      4000,
      `Agreed — the guard covers this case.\n\n${replyMarker(5001)}`,
    );
    expect(h.resolveOwnReviewThread).toHaveBeenCalledWith(77, 4000);
    expect(h.store.logEvent).toHaveBeenCalledWith(
      "pingpong_thread_resolved",
      77,
      expect.objectContaining({ thread_id: 4000 }),
    );
  });

  it("retries a reply the PR-state guard could not verify, instead of dropping it", async () => {
    ledger.claimAuthorMessage(event);
    let now = new Date("2026-08-26T09:00:00Z");
    const createReviewCommentReply = vi
      .fn()
      .mockResolvedValueOnce({ executed: false, blocked: "pr-unreadable" })
      .mockResolvedValueOnce({ executed: true, response: { id: 6001 } });
    const resolveOwnReviewThread = vi.fn().mockResolvedValue({ skipped: null });
    const store = { registerGatedBotComment: vi.fn(), logEvent: vi.fn(), logAnomaly: vi.fn() };
    const watcher = new ThreadDecisionWatcher({
      adapter: { createReviewCommentReply, resolveOwnReviewThread },
      store,
      ledger,
      verdictDir: root,
      now: () => now,
    });
    const name = "pr-77-thread-4000-comment-5001.json";
    writeFileSync(
      join(root, name),
      JSON.stringify({
        pr: 77,
        thread_id: 4000,
        comment_id: 5001,
        resolution: "resolve",
        reply: "That addresses it.",
      }),
    );

    expect(await watcher.handleFile(name)).toBe(false);
    expect(resolveOwnReviewThread).not.toHaveBeenCalled();
    // An unreadable PR state is transient: the long schedule (about a minute
    // first), and no strike spent.
    expect(ledger.retry(5001)).toMatchObject({ attempts: 0, transient_attempts: 1 });
    now = new Date("2026-08-26T09:00:31Z");
    expect(await watcher.handleFile(name)).toBe(false);
    now = new Date("2026-08-26T09:01:01Z");
    expect(await watcher.handleFile(name)).toBe(true);
    expect(createReviewCommentReply).toHaveBeenCalledTimes(2);
    expect(ledger.discipline(4000).exchanges).toBe(1);
  });

  it("accounts one reply when its local completion checkpoint fails after a successful POST", async () => {
    ledger.claimAuthorMessage(event);
    let now = new Date("2026-08-26T09:00:00Z");
    const createReviewCommentReply = vi
      .fn()
      .mockResolvedValue({ executed: true, response: { id: 6001 } });
    const mark = ledger.markDecisionStep.bind(ledger);
    let failed = false;
    vi.spyOn(ledger, "markDecisionStep").mockImplementation((id, step) => {
      if (step === "reply_posted" && !failed) {
        failed = true;
        throw new Error("local checkpoint unavailable");
      }
      mark(id, step);
    });
    const watcher = new ThreadDecisionWatcher({
      adapter: {
        createReviewCommentReply,
        resolveOwnReviewThread: vi.fn().mockResolvedValue({ skipped: null }),
        listRecentReviewComments: vi.fn().mockResolvedValue([
          {
            id: 6001,
            user: "qc-bot[bot]",
            body: `That addresses it.\n\n${replyMarker(event.comment_id)}`,
            in_reply_to_id: event.in_reply_to_id,
          },
        ]),
      },
      botLogin: "qc-bot[bot]",
      store: { registerGatedBotComment: vi.fn(), logEvent: vi.fn() },
      ledger,
      verdictDir: root,
      now: () => now,
    });
    const name = "pr-77-thread-4000-comment-5001.json";
    writeFileSync(
      join(root, name),
      JSON.stringify({
        pr: 77,
        thread_id: 4000,
        comment_id: 5001,
        resolution: "keep_open",
        reply: "That addresses it.",
      }),
    );
    expect(await watcher.handleFile(name)).toBe(false);
    now = new Date("2026-08-26T09:00:31Z");
    expect(await watcher.handleFile(name)).toBe(true);
    expect(createReviewCommentReply).toHaveBeenCalledTimes(1);
    expect(ledger.exchanges(4000)).toBe(1);
    expect(ledger.decisionProgress(5001).reply_posted).toBe(true);
  });

  it("rolls back local registry and exchange writes with a failed reply receipt", async () => {
    const state = new StateStore(":memory:");
    try {
      const local = new PingPongLedger(state.db);
      local.claimAuthorMessage(event);
      const mark = local.markDecisionStep.bind(local);
      vi.spyOn(local, "markDecisionStep").mockImplementation((id, step) => {
        if (step === "reply_posted") throw new Error("receipt unavailable");
        mark(id, step);
      });
      const watcher = new ThreadDecisionWatcher({
        adapter: {
          createReviewCommentReply: vi
            .fn()
            .mockResolvedValue({ executed: true, response: { id: 6001 } }),
          resolveOwnReviewThread: vi.fn(),
        },
        store: state,
        ledger: local,
        verdictDir: root,
      });
      const name = "pr-77-thread-4000-comment-5001.json";
      writeFileSync(
        join(root, name),
        JSON.stringify({
          pr: 77,
          thread_id: 4000,
          comment_id: 5001,
          resolution: "keep_open",
          reply: "Thanks.",
        }),
      );
      expect(await watcher.handleFile(name)).toBe(false);
      expect(local.exchanges(4000)).toBe(0);
      expect(state.botCommentPr(6001)).toBeUndefined();
      expect(
        state.recentEvents(100).filter((e) => e.kind === "pingpong_reply_posted"),
      ).toHaveLength(0);
    } finally {
      state.close();
    }
  });

  it("a retry after a lost reply response finds the landed reply and does not post it again", async () => {
    // GitHub committed the POST but the answer was lost.
    // Reposting would be a duplicate on the thread and one past the cap.
    ledger.claimAuthorMessage(event);
    ledger.recordExchange(4000, 77);
    ledger.recordExchange(4000, 77);
    let now = new Date("2026-08-26T09:00:00Z");
    const createReviewCommentReply = vi
      .fn()
      .mockRejectedValueOnce(new Error("fetch failed: socket hang up"))
      .mockResolvedValue({ executed: true, response: { id: 6002 } });
    const resolveOwnReviewThread = vi.fn().mockResolvedValue({ skipped: null });
    const listRecentReviewComments = vi.fn().mockResolvedValue([
      { id: 6001, user: "qc-bot[bot]", body: "That addresses it.", in_reply_to_id: 4000 },
      { id: 5001, user: "some-dev", body: event.body, in_reply_to_id: 4000 },
    ]);
    const store = { registerGatedBotComment: vi.fn(), logEvent: vi.fn(), logAnomaly: vi.fn() };
    const watcher = new ThreadDecisionWatcher({
      adapter: { createReviewCommentReply, resolveOwnReviewThread, listRecentReviewComments },
      botLogin: "qc-bot[bot]",
      store,
      ledger,
      verdictDir: root,
      now: () => now,
    });
    const name = "pr-77-thread-4000-comment-5001.json";
    writeFileSync(
      join(root, name),
      JSON.stringify({
        pr: 77,
        thread_id: 4000,
        comment_id: 5001,
        resolution: "resolve",
        reply: "That addresses it.",
      }),
    );

    expect(await watcher.handleFile(name)).toBe(false);
    // The first attempt did not read: a fresh decision posts without a GET.
    expect(listRecentReviewComments).not.toHaveBeenCalled();
    // A dropped connection is transient: the long schedule, a minute first.
    now = new Date("2026-08-26T09:01:01Z");
    expect(await watcher.handleFile(name)).toBe(true);
    expect(createReviewCommentReply).toHaveBeenCalledTimes(1);
    expect(ledger.discipline(4000).exchanges).toBe(3);
    expect(store.registerGatedBotComment).toHaveBeenCalledWith(
      6001,
      77,
      "review_comment",
      null,
      4000,
    );
    expect(resolveOwnReviewThread).toHaveBeenCalledTimes(1);
  });

  it("a retry whose earlier reply never landed posts it (a stale bot reply to an OLDER message does not count)", async () => {
    ledger.claimAuthorMessage(event);
    let now = new Date("2026-08-26T09:00:00Z");
    const createReviewCommentReply = vi
      .fn()
      .mockRejectedValueOnce(new Error("fetch failed"))
      .mockResolvedValue({ executed: true, response: { id: 6002 } });
    const resolveOwnReviewThread = vi.fn().mockResolvedValue({ skipped: null });
    const listRecentReviewComments = vi.fn().mockResolvedValue([
      // Same body, but it answers an earlier author message (id < 5001).
      { id: 4500, user: "qc-bot[bot]", body: "That addresses it.", in_reply_to_id: 4000 },
    ]);
    const store = { registerGatedBotComment: vi.fn(), logEvent: vi.fn(), logAnomaly: vi.fn() };
    const watcher = new ThreadDecisionWatcher({
      adapter: { createReviewCommentReply, resolveOwnReviewThread, listRecentReviewComments },
      botLogin: "qc-bot[bot]",
      store,
      ledger,
      verdictDir: root,
      now: () => now,
    });
    const name = "pr-77-thread-4000-comment-5001.json";
    writeFileSync(
      join(root, name),
      JSON.stringify({
        pr: 77,
        thread_id: 4000,
        comment_id: 5001,
        resolution: "keep_open",
        reply: "That addresses it.",
      }),
    );
    expect(await watcher.handleFile(name)).toBe(false);
    now = new Date("2026-08-26T09:00:31Z");
    expect(await watcher.handleFile(name)).toBe(true);
    expect(listRecentReviewComments).toHaveBeenCalledTimes(1);
    // The lookup reads back to the author message the reply answers, however
    // many comments landed after it.
    expect(listRecentReviewComments).toHaveBeenCalledWith(77, 5001);
    expect(createReviewCommentReply).toHaveBeenCalledTimes(2);
    expect(ledger.discipline(4000).exchanges).toBe(1);
  });

  const recovering = (listRecentReviewComments: (n: number) => Promise<unknown[]>) => {
    const createReviewCommentReply = vi
      .fn()
      .mockResolvedValue({ executed: true, response: { id: 6009 } });
    const resolveOwnReviewThread = vi.fn().mockResolvedValue({ skipped: null });
    const store = { registerGatedBotComment: vi.fn(), logEvent: vi.fn(), logAnomaly: vi.fn() };
    const watcher = new ThreadDecisionWatcher({
      adapter: {
        createReviewCommentReply,
        resolveOwnReviewThread,
        listRecentReviewComments: listRecentReviewComments as (
          n: number,
        ) => Promise<ReviewCommentFull[]>,
      },
      botLogin: "qc-bot[bot]",
      store,
      ledger,
      verdictDir: root,
      now: () => new Date("2026-08-26T09:00:00Z"),
    });
    const name = "pr-77-thread-4000-comment-5001.json";
    writeFileSync(
      join(root, name),
      JSON.stringify({
        pr: 77,
        thread_id: 4000,
        comment_id: 5001,
        resolution: "keep_open",
        reply: "That addresses it.",
      }),
    );
    return { watcher, name, createReviewCommentReply, store };
  };

  it("a process that died mid-POST is reconciled at restart — no caught failure needed", async () => {
    ledger.claimAuthorMessage(event);
    // The previous process started the POST, GitHub took it, the process died.
    ledger.markDecisionStep(5001, "reply_attempted");
    const list = vi.fn().mockResolvedValue([
      {
        id: 6001,
        user: "qc-bot[bot]",
        body: `That addresses it.\n\n${replyMarker(5001)}`,
        in_reply_to_id: 4000,
      },
    ]);
    const h = recovering(list);
    expect(await h.watcher.handleFile(h.name)).toBe(true);
    expect(list).toHaveBeenCalledTimes(1);
    expect(h.createReviewCommentReply).not.toHaveBeenCalled();
    expect(ledger.decisionProgress(5001)).toMatchObject({ reply_posted: true });
  });

  it("a reconcile read that fails is delivery unknown — the reply is not posted again", async () => {
    ledger.claimAuthorMessage(event);
    ledger.markDecisionStep(5001, "reply_attempted");
    const h = recovering(vi.fn().mockRejectedValue(new Error("HTTP 502")));
    expect(await h.watcher.handleFile(h.name)).toBe(false);
    expect(h.createReviewCommentReply).not.toHaveBeenCalled();
    // A 502 is transient: it waits on the long schedule and spends no strike.
    expect(ledger.retry(5001)).toMatchObject({ attempts: 0, transient_attempts: 1 });
    expect(ledger.decisionProgress(5001).reply_posted).toBe(false);
  });

  it("another decision's reply with the same words is not this decision's", async () => {
    ledger.claimAuthorMessage(event);
    ledger.claimAuthorMessage({ ...event, comment_id: 5002 });
    ledger.markDecisionStep(5001, "reply_attempted");
    const h = recovering(
      vi.fn().mockResolvedValue([
        {
          id: 6003,
          user: "qc-bot[bot]",
          body: `That addresses it.\n\n${replyMarker(5002)}`,
          in_reply_to_id: 4000,
        },
      ]),
    );
    expect(await h.watcher.handleFile(h.name)).toBe(true);
    expect(h.createReviewCommentReply).toHaveBeenCalledWith(
      77,
      4000,
      `That addresses it.\n\n${replyMarker(5001)}`,
    );
  });

  it("does not duplicate the reply when thread resolution retries", async () => {
    ledger.claimAuthorMessage(event);
    let now = new Date("2026-08-26T09:00:00Z");
    const createReviewCommentReply = vi
      .fn()
      .mockResolvedValue({ executed: true, response: { id: 6001 } });
    const resolveOwnReviewThread = vi
      .fn()
      .mockRejectedValueOnce(new Error("graphql timeout"))
      .mockResolvedValueOnce({ skipped: null });
    const store = { registerGatedBotComment: vi.fn(), logEvent: vi.fn(), logAnomaly: vi.fn() };
    const watcher = new ThreadDecisionWatcher({
      adapter: { createReviewCommentReply, resolveOwnReviewThread },
      store,
      ledger,
      verdictDir: root,
      now: () => now,
    });
    const name = "pr-77-thread-4000-comment-5001.json";
    writeFileSync(
      join(root, name),
      JSON.stringify({
        pr: 77,
        thread_id: 4000,
        comment_id: 5001,
        resolution: "resolve",
        reply: "That addresses it.",
      }),
    );

    expect(await watcher.handleFile(name)).toBe(false);
    now = new Date("2026-08-26T09:00:31Z");
    expect(await watcher.handleFile(name)).toBe(true);
    expect(createReviewCommentReply).toHaveBeenCalledTimes(1);
    expect(resolveOwnReviewThread).toHaveBeenCalledTimes(2);
  });

  it("opens one global breaker on rate limit and preserves every later decision", async () => {
    let now = new Date("2026-08-26T09:00:00Z");
    const resolveOwnReviewThread = vi
      .fn()
      .mockRejectedValue(new Error('graphql errors: [{"code":"graphql_rate_limit"}]'));
    const store = { registerGatedBotComment: vi.fn(), logEvent: vi.fn(), logAnomaly: vi.fn() };
    const watcher = new ThreadDecisionWatcher({
      adapter: { createReviewCommentReply: vi.fn(), resolveOwnReviewThread },
      store,
      ledger,
      verdictDir: root,
      now: () => now,
    });
    for (let i = 0; i < 44; i++) {
      const comment = 6000 + i;
      ledger.claimAuthorMessage({ ...event, comment_id: comment });
      writeFileSync(
        join(root, `pr-77-thread-4000-comment-${comment}.json`),
        JSON.stringify({
          pr: 77,
          thread_id: 4000,
          comment_id: comment,
          resolution: "resolve",
          reply: "",
        }),
      );
    }

    await watcher.sweep();
    await watcher.sweep();
    expect(resolveOwnReviewThread).toHaveBeenCalledTimes(1);
    expect(watcher.status()).toMatchObject({ breaker_state: "open", pending: 44, failed: 0 });
    now = new Date("2026-08-26T09:01:01Z");
    await watcher.sweep();
    expect(resolveOwnReviewThread).toHaveBeenCalledTimes(2);
  });

  it("closes a half-open global breaker when the probe fails for a non-rate reason", async () => {
    let now = new Date("2026-08-26T09:00:00Z");
    const resolveOwnReviewThread = vi
      .fn()
      .mockRejectedValueOnce(new Error('graphql errors: [{"code":"graphql_rate_limit"}]'))
      .mockRejectedValueOnce(new Error("refusing to resolve thread: root author is example-review"))
      .mockResolvedValue({ skipped: null });
    const store = { registerGatedBotComment: vi.fn(), logEvent: vi.fn(), logAnomaly: vi.fn() };
    const watcher = new ThreadDecisionWatcher({
      adapter: { createReviewCommentReply: vi.fn(), resolveOwnReviewThread },
      store,
      ledger,
      verdictDir: root,
      now: () => now,
    });
    for (const comment of [6000, 6001, 6002]) {
      ledger.claimAuthorMessage({ ...event, comment_id: comment });
      writeFileSync(
        join(root, `pr-77-thread-4000-comment-${comment}.json`),
        JSON.stringify({
          pr: 77,
          thread_id: 4000,
          comment_id: comment,
          resolution: "resolve",
          reply: "",
        }),
      );
    }

    await watcher.sweep();
    expect(watcher.status().breaker_state).toBe("open");
    now = new Date("2026-08-26T09:01:01Z");
    await watcher.sweep();

    expect(watcher.status().breaker_state).toBe("closed");
    expect(ledger.retry(6001)).toMatchObject({ attempts: 1, terminal: false });
    expect(store.logEvent).toHaveBeenCalledWith(
      "pingpong_breaker_closed",
      77,
      expect.objectContaining({ reason: "non-rate probe failure" }),
    );
    now = new Date("2026-08-26T09:01:06Z");
    await watcher.sweep();
    expect(resolveOwnReviewThread).toHaveBeenCalledTimes(3);
    watcher.stop();
  });

  it("an expired cooldown with nothing to process leaves the breaker open and logs no probe", async () => {
    let now = new Date("2026-08-26T09:00:00Z");
    const resolveOwnReviewThread = vi
      .fn()
      .mockRejectedValue(new Error('graphql errors: [{"code":"graphql_rate_limit"}]'));
    const store = { registerGatedBotComment: vi.fn(), logEvent: vi.fn(), logAnomaly: vi.fn() };
    const watcher = new ThreadDecisionWatcher({
      adapter: { createReviewCommentReply: vi.fn(), resolveOwnReviewThread },
      store,
      ledger,
      verdictDir: root,
      now: () => now,
    });
    ledger.claimAuthorMessage(event);
    const name = "pr-77-thread-4000-comment-5001.json";
    writeFileSync(
      join(root, name),
      JSON.stringify({
        pr: 77,
        thread_id: 4000,
        comment_id: 5001,
        resolution: "resolve",
        reply: "",
      }),
    );
    await watcher.sweep();
    expect(watcher.status().breaker_state).toBe("open");
    rmSync(join(root, name));
    now = new Date("2026-08-26T09:10:00Z");
    await watcher.sweep();
    expect(watcher.status().breaker_state).toBe("open");
    expect(store.logEvent).not.toHaveBeenCalledWith("pingpong_breaker_half_open", null, {});
    watcher.stop();
  });

  it("a replayed decision does not repeat the human-request callback", async () => {
    ledger.claimAuthorMessage(event);
    const onHumanRequested = vi.fn();
    const store = { registerGatedBotComment: vi.fn(), logEvent: vi.fn(), logAnomaly: vi.fn() };
    const watcher = new ThreadDecisionWatcher({
      adapter: { createReviewCommentReply: vi.fn(), resolveOwnReviewThread: vi.fn() },
      store,
      ledger,
      verdictDir: root,
      onHumanRequested,
    });
    const name = "pr-77-thread-4000-comment-5001.json";
    const body = JSON.stringify({
      pr: 77,
      thread_id: 4000,
      comment_id: 5001,
      resolution: "keep_open",
      reply: "",
      human_requested: true,
    });
    writeFileSync(join(root, name), body);
    expect(await watcher.handleFile(name)).toBe(true);
    // the archive step did not complete: the same file is still there
    writeFileSync(join(root, name), body);
    expect(await watcher.handleFile(name)).toBe(true);
    expect(onHumanRequested).toHaveBeenCalledTimes(1);
  });

  it("bounds non-rate retries and preserves an exhausted decision under failed", async () => {
    ledger.claimAuthorMessage(event);
    let now = new Date("2026-08-26T09:00:00Z");
    const resolveOwnReviewThread = vi.fn().mockRejectedValue(new Error("graphql timeout"));
    const store = { registerGatedBotComment: vi.fn(), logEvent: vi.fn(), logAnomaly: vi.fn() };
    const watcher = new ThreadDecisionWatcher({
      adapter: { createReviewCommentReply: vi.fn(), resolveOwnReviewThread },
      store,
      ledger,
      verdictDir: root,
      now: () => now,
    });
    const name = "pr-77-thread-4000-comment-5001.json";
    writeFileSync(
      join(root, name),
      JSON.stringify({
        pr: 77,
        thread_id: 4000,
        comment_id: 5001,
        resolution: "resolve",
        reply: "",
      }),
    );

    expect(await watcher.handleFile(name)).toBe(false);
    now = new Date("2026-08-26T09:00:31Z");
    expect(await watcher.handleFile(name)).toBe(false);
    now = new Date("2026-08-26T09:02:32Z");
    expect(await watcher.handleFile(name)).toBe(false);

    expect(resolveOwnReviewThread).toHaveBeenCalledTimes(3);
    expect(watcher.status()).toMatchObject({ pending: 0, failed: 1 });
    expect(store.logAnomaly).toHaveBeenCalledWith(
      "pingpong_decision_retry_exhausted",
      77,
      null,
      expect.stringContaining("comment 5001"),
      expect.any(String),
    );
    expect(watcher.retryFailed(5001)).toMatchObject({ ok: true, file: name });
    expect(watcher.status()).toMatchObject({ pending: 1, failed: 0 });
    watcher.stop();
  });

  it("a run of 502s does not quarantine: the long schedule, no strike spent, then the terminal path", async () => {
    ledger.claimAuthorMessage(event);
    let now = new Date("2026-08-26T09:00:00Z");
    const resolveOwnReviewThread = vi
      .fn()
      .mockRejectedValue(new GitHubRequestError("POST", "/graphql", 502, "Bad Gateway"));
    const store = { registerGatedBotComment: vi.fn(), logEvent: vi.fn(), logAnomaly: vi.fn() };
    const watcher = new ThreadDecisionWatcher({
      adapter: { createReviewCommentReply: vi.fn(), resolveOwnReviewThread },
      store,
      ledger,
      verdictDir: root,
      now: () => now,
    });
    const name = "pr-77-thread-4000-comment-5001.json";
    writeFileSync(
      join(root, name),
      JSON.stringify({
        pr: 77,
        thread_id: 4000,
        comment_id: 5001,
        resolution: "resolve",
        reply: "",
      }),
    );

    // About 1, 2, 5, 15, 30, 60, 60 minutes: seven waits, eight attempts.
    const waitsMin = [1, 2, 5, 15, 30, 60, 60];
    for (const [i, wait] of waitsMin.entries()) {
      expect(await watcher.handleFile(name)).toBe(false);
      expect(ledger.retry(5001)).toMatchObject({
        attempts: 0,
        transient_attempts: i + 1,
        terminal: false,
      });
      expect(watcher.status()).toMatchObject({ failed: 0 });
      // Not before its time.
      now = new Date(now.getTime() + wait * 60_000 - 1000);
      expect(await watcher.handleFile(name)).toBe(false);
      expect(resolveOwnReviewThread).toHaveBeenCalledTimes(i + 1);
      now = new Date(now.getTime() + 1000);
    }
    expect(store.logAnomaly).not.toHaveBeenCalled();
    // The eighth failure spends the schedule: the existing terminal path.
    expect(await watcher.handleFile(name)).toBe(false);
    expect(resolveOwnReviewThread).toHaveBeenCalledTimes(8);
    expect(watcher.status()).toMatchObject({ pending: 0, failed: 1 });
    expect(store.logAnomaly).toHaveBeenCalledWith(
      "pingpong_decision_retry_exhausted",
      77,
      null,
      expect.stringContaining("comment 5001"),
      expect.any(String),
    );
    watcher.stop();
  });

  // MUTATION: record the retry and open the breaker at the attempt's start
  // (`now`) instead of `failedAt` — this fails.
  it("cooldowns run from when the failure arrived, not from when the attempt began", async () => {
    ledger.claimAuthorMessage(event);
    let now = new Date("2026-08-26T09:00:00Z");
    // Each call spends three minutes (a read on its own retries) before failing.
    const slowly = (err: Error) => async () => {
      now = new Date(now.getTime() + 3 * 60_000);
      throw err;
    };
    const resolveOwnReviewThread = vi
      .fn()
      .mockImplementationOnce(
        slowly(new GitHubRequestError("POST", "/graphql", 502, "Bad Gateway")),
      )
      .mockImplementationOnce(
        slowly(new GitHubRequestError("POST", "/graphql", 429, "rate limit", 10 * 60_000)),
      );
    const store = { registerGatedBotComment: vi.fn(), logEvent: vi.fn(), logAnomaly: vi.fn() };
    const watcher = new ThreadDecisionWatcher({
      adapter: { createReviewCommentReply: vi.fn(), resolveOwnReviewThread },
      store,
      ledger,
      verdictDir: root,
      now: () => now,
    });
    const name = "pr-77-thread-4000-comment-5001.json";
    writeFileSync(
      join(root, name),
      JSON.stringify({
        pr: 77,
        thread_id: 4000,
        comment_id: 5001,
        resolution: "resolve",
        reply: "",
      }),
    );
    expect(await watcher.handleFile(name)).toBe(false);
    // The 502 arrived at 09:03; the first transient wait is a minute from then.
    expect(ledger.retry(5001).next_attempt_at).toBe("2026-08-26T09:04:00.000Z");
    now = new Date("2026-08-26T09:04:00Z");
    expect(await watcher.handleFile(name)).toBe(false);
    // The 429 arrived at 09:07 asking for ten minutes: the breaker holds until 09:17.
    expect(ledger.breaker().open_until).toBe("2026-08-26T09:17:00.000Z");
    watcher.stop();
  });

  it("only a refusal spends a strike; a transient failure between them does not", async () => {
    ledger.claimAuthorMessage(event);
    let now = new Date("2026-08-26T09:00:00Z");
    const resolveOwnReviewThread = vi
      .fn()
      .mockRejectedValueOnce(new GitHubRequestError("POST", "/graphql", 422, "Unprocessable"))
      .mockRejectedValueOnce(new GitHubRequestError("POST", "/graphql", 503, "Unavailable"))
      .mockRejectedValueOnce(new GitHubRequestError("POST", "/graphql", 422, "Unprocessable"));
    const store = { registerGatedBotComment: vi.fn(), logEvent: vi.fn(), logAnomaly: vi.fn() };
    const watcher = new ThreadDecisionWatcher({
      adapter: { createReviewCommentReply: vi.fn(), resolveOwnReviewThread },
      store,
      ledger,
      verdictDir: root,
      now: () => now,
    });
    const name = "pr-77-thread-4000-comment-5001.json";
    writeFileSync(
      join(root, name),
      JSON.stringify({
        pr: 77,
        thread_id: 4000,
        comment_id: 5001,
        resolution: "resolve",
        reply: "",
      }),
    );
    expect(await watcher.handleFile(name)).toBe(false);
    expect(ledger.retry(5001)).toMatchObject({ attempts: 1, transient_attempts: 0 });
    now = new Date("2026-08-26T09:00:31Z");
    expect(await watcher.handleFile(name)).toBe(false);
    expect(ledger.retry(5001)).toMatchObject({ attempts: 1, transient_attempts: 1 });
    now = new Date("2026-08-26T09:01:32Z");
    expect(await watcher.handleFile(name)).toBe(false);
    expect(ledger.retry(5001)).toMatchObject({ attempts: 2, terminal: false });
    expect(store.logAnomaly).not.toHaveBeenCalled();
    watcher.stop();
  });

  it("restores only exhausted App-alias decisions without reposting their reply", async () => {
    const h = harness();
    const failed = join(root, "failed");
    mkdirSync(failed);
    for (const [comment, owner] of [
      [5001, "example-review"],
      [5002, "alice"],
    ] as const) {
      ledger.claimAuthorMessage({ ...event, comment_id: comment });
      const name = `pr-77-thread-4000-comment-${comment}.json`;
      writeFileSync(
        join(failed, name),
        JSON.stringify({
          pr: 77,
          thread_id: 4000,
          comment_id: comment,
          resolution: "resolve",
          reply: "Already posted.",
        }),
      );
      ledger.markDecisionStep(comment, "reply_posted");
      for (let attempt = 0; attempt < 3; attempt++) {
        ledger.recordRetry(
          comment,
          new Date(`2026-08-26T09:0${attempt}:00Z`),
          `Error: refusing to resolve thread 4000 on #77: root author is ${owner}`,
        );
      }
    }

    expect(h.watcher.recoverOwnerAliasFailures("example-review")).toEqual({
      restored: 1,
      refused: 0,
    });
    expect(h.watcher.status()).toMatchObject({ pending: 1, failed: 1 });
    expect(ledger.retry(5001)).toMatchObject({ attempts: 0, terminal: false });
    expect(ledger.retry(5002)).toMatchObject({ attempts: 3, terminal: true });
    expect(await h.watcher.handleFile("pr-77-thread-4000-comment-5001.json")).toBe(true);
    expect(h.createReviewCommentReply).not.toHaveBeenCalled();
    expect(h.resolveOwnReviewThread).toHaveBeenCalledTimes(1);
    h.watcher.stop();
  });

  it("converges an interrupted alias replay in one startup", () => {
    const comment = 5001;
    ledger.claimAuthorMessage({ ...event, comment_id: comment });
    const name = "pr-77-thread-4000-comment-5001.json";
    writeFileSync(
      join(root, name),
      JSON.stringify({
        pr: 77,
        thread_id: 4000,
        comment_id: comment,
        resolution: "resolve",
        reply: "",
      }),
    );
    for (let attempt = 0; attempt < 3; attempt++) {
      ledger.recordRetry(
        comment,
        new Date(`2026-08-26T09:0${attempt}:00Z`),
        "Error: refusing to resolve thread 4000 on #77: root author is example-review",
      );
    }
    const store = { registerGatedBotComment: vi.fn(), logEvent: vi.fn(), logAnomaly: vi.fn() };
    const watcher = new ThreadDecisionWatcher({
      adapter: { createReviewCommentReply: vi.fn(), resolveOwnReviewThread: vi.fn() },
      store,
      ledger,
      verdictDir: root,
      ownerActorAlias: "example-review",
    });

    watcher.start();
    expect(watcher.status()).toMatchObject({ pending: 1, failed: 0 });
    expect(ledger.retry(comment)).toMatchObject({ attempts: 0, terminal: false });
    watcher.stop();
  });

  const decisionFile = (comment: number, reply: string, thread = 4000): string => {
    const name = `pr-77-thread-${thread}-comment-${comment}.json`;
    writeFileSync(
      join(root, name),
      JSON.stringify({
        pr: 77,
        thread_id: thread,
        comment_id: comment,
        resolution: "keep_open",
        reply,
      }),
    );
    return name;
  };

  // A POST whose answer was lost may be on the thread: until its retry finds
  // it (or posts it), its slot is taken. MUTATION: make `discipline` count
  // only receipted exchanges (drop `unconfirmedReplies`) — the second
  // decision posts a fourth reply, and this fails.
  it("a reply that may have landed holds its exchange slot: no other decision takes it", async () => {
    ledger.claimAuthorMessage(event);
    ledger.claimAuthorMessage({ ...event, comment_id: 5002 });
    ledger.recordExchange(4000, 77);
    ledger.recordExchange(4000, 77);
    let now = new Date("2026-08-26T09:00:00Z");
    const createReviewCommentReply = vi
      .fn()
      .mockRejectedValueOnce(new Error("fetch failed: socket hang up"))
      .mockResolvedValue({ executed: true, response: { id: 6002 } });
    const listRecentReviewComments = vi.fn().mockResolvedValue([
      {
        id: 6001,
        user: "qc-bot[bot]",
        body: `That addresses it.\n\n${replyMarker(5001)}`,
        in_reply_to_id: 4000,
      },
    ]);
    const store = { registerGatedBotComment: vi.fn(), logEvent: vi.fn(), logAnomaly: vi.fn() };
    const watcher = new ThreadDecisionWatcher({
      adapter: {
        createReviewCommentReply,
        resolveOwnReviewThread: vi.fn(),
        listRecentReviewComments,
      },
      botLogin: "qc-bot[bot]",
      store,
      ledger,
      verdictDir: root,
      now: () => now,
    });
    const first = decisionFile(5001, "That addresses it.");
    const second = decisionFile(5002, "And this one is fine too.");

    // The first decision's POST reached GitHub; its answer did not.
    expect(await watcher.handleFile(first)).toBe(false);
    expect(ledger.discipline(4000)).toMatchObject({ allowed: false, exchanges: 3 });
    now = new Date("2026-08-26T09:00:06Z");
    // The second decision finds the cap taken: no POST, the decision applies.
    expect(await watcher.handleFile(second)).toBe(true);
    expect(createReviewCommentReply).toHaveBeenCalledTimes(1);
    expect(store.logEvent).toHaveBeenCalledWith(
      "pingpong_reply_suppressed",
      77,
      expect.objectContaining({ thread_id: 4000, reason: "exchange-cap-reached" }),
    );
    // The first decision's retry finds its reply on the thread: three in all.
    now = new Date("2026-08-26T09:01:10Z");
    expect(await watcher.handleFile(first)).toBe(true);
    expect(createReviewCommentReply).toHaveBeenCalledTimes(1);
    expect(ledger.exchanges(4000)).toBe(3);
    expect(ledger.discipline(4000)).toMatchObject({ allowed: false, exchanges: 3 });
  });

  // MUTATION: drop the clear of a first attempt the gate refused — the
  // refused decision keeps the slot, the other decision's reply is
  // suppressed, and this fails.
  it("a reply the gate proved unsent holds no slot", async () => {
    ledger.claimAuthorMessage(event);
    ledger.claimAuthorMessage({ ...event, comment_id: 5002 });
    ledger.recordExchange(4000, 77);
    ledger.recordExchange(4000, 77);
    let now = new Date("2026-08-26T09:00:00Z");
    const createReviewCommentReply = vi
      .fn()
      .mockResolvedValueOnce({ executed: false, blocked: "pr-unreadable" })
      .mockResolvedValue({ executed: true, response: { id: 6003 } });
    const store = { registerGatedBotComment: vi.fn(), logEvent: vi.fn(), logAnomaly: vi.fn() };
    const watcher = new ThreadDecisionWatcher({
      adapter: { createReviewCommentReply, resolveOwnReviewThread: vi.fn() },
      store,
      ledger,
      verdictDir: root,
      now: () => now,
    });
    const refused = decisionFile(5002, "Second.");
    const other = decisionFile(5001, "First.");
    expect(await watcher.handleFile(refused)).toBe(false);
    expect(ledger.discipline(4000)).toMatchObject({ allowed: true, exchanges: 2 });
    now = new Date("2026-08-26T09:00:06Z");
    expect(await watcher.handleFile(other)).toBe(true);
    expect(createReviewCommentReply).toHaveBeenCalledTimes(2);
    expect(createReviewCommentReply.mock.calls[1]![2]).toContain(replyMarker(5001));
    expect(ledger.exchanges(4000)).toBe(3);
  });

  // MUTATION: classify every ReplyPrUnreadable as transient again — the
  // breaker stays closed, the other decision posts, and this fails.
  it("a rate limit behind the reply guard's PR read opens the breaker for GitHub's wait", async () => {
    ledger.claimAuthorMessage(event);
    ledger.claimAuthorMessage({ ...event, comment_id: 5002, in_reply_to_id: 4100 });
    let now = new Date("2026-08-26T09:00:00Z");
    const createReviewCommentReply = vi
      .fn()
      .mockResolvedValueOnce({
        executed: false,
        blocked: "pr-unreadable",
        blockedBy: {
          kind: "rate_limited",
          status: 403,
          retryAfterMs: 600_000,
          detail: "API rate limit exceeded",
        },
      })
      .mockResolvedValue({ executed: true, response: { id: 6004 } });
    const store = { registerGatedBotComment: vi.fn(), logEvent: vi.fn(), logAnomaly: vi.fn() };
    const watcher = new ThreadDecisionWatcher({
      adapter: { createReviewCommentReply, resolveOwnReviewThread: vi.fn() },
      store,
      ledger,
      verdictDir: root,
      now: () => now,
    });
    decisionFile(5001, "First.");
    decisionFile(5002, "Other thread.", 4100);
    try {
      await watcher.sweep();
      expect(ledger.breaker()).toMatchObject({
        state: "open",
        open_until: "2026-08-26T09:10:00.000Z",
      });
      // Past the ordinary transient wait, inside GitHub's: nothing is eligible.
      now = new Date("2026-08-26T09:02:00Z");
      await watcher.sweep();
      await watcher.sweep();
      expect(createReviewCommentReply).toHaveBeenCalledTimes(1);
      now = new Date("2026-08-26T09:10:01Z");
      await watcher.sweep();
      expect(createReviewCommentReply).toHaveBeenCalledTimes(2);
    } finally {
      watcher.stop();
    }
  });

  // The sweep's fairness cursor names a decision, not a position: archiving
  // the one it handled must not shift the next one past it. MUTATION: keep
  // the cursor as `files.indexOf(name) + 1` — the later message in thread
  // 4000 is handled first, takes the last slot, and this fails.
  it("archiving a decision does not skip the next: an earlier message keeps its thread's slot", async () => {
    ledger.claimAuthorMessage({ ...event, comment_id: 5000, in_reply_to_id: 3000 });
    ledger.claimAuthorMessage(event);
    ledger.claimAuthorMessage({ ...event, comment_id: 5002 });
    ledger.recordExchange(4000, 77);
    ledger.recordExchange(4000, 77);
    let now = new Date("2026-08-26T09:00:00Z");
    const createReviewCommentReply = vi
      .fn()
      .mockResolvedValue({ executed: true, response: { id: 6005 } });
    const store = { registerGatedBotComment: vi.fn(), logEvent: vi.fn(), logAnomaly: vi.fn() };
    const watcher = new ThreadDecisionWatcher({
      adapter: { createReviewCommentReply, resolveOwnReviewThread: vi.fn() },
      store,
      ledger,
      verdictDir: root,
      now: () => now,
    });
    decisionFile(5000, "Other thread.", 3000);
    decisionFile(5001, "First in 4000.");
    decisionFile(5002, "Second in 4000.");
    try {
      for (const at of ["09:00:00", "09:00:06", "09:00:12"]) {
        now = new Date(`2026-08-26T${at}Z`);
        await watcher.sweep();
      }
      expect(watcher.status().pending).toBe(0);
      expect(createReviewCommentReply.mock.calls.map((c) => [c[1], c[2]])).toEqual([
        [3000, expect.stringContaining(replyMarker(5000))],
        [4000, expect.stringContaining(replyMarker(5001))],
      ]);
    } finally {
      watcher.stop();
    }
  });

  it("pauses pending decisions during deployment drain", async () => {
    ledger.claimAuthorMessage(event);
    let draining = true;
    const h = harness();
    const watcher = new ThreadDecisionWatcher({
      adapter: {
        createReviewCommentReply: h.createReviewCommentReply,
        resolveOwnReviewThread: h.resolveOwnReviewThread,
      },
      store: h.store,
      ledger,
      verdictDir: root,
      isDraining: () => draining,
    });
    const name = "pr-77-thread-4000-comment-5001.json";
    writeFileSync(
      join(root, name),
      JSON.stringify({
        pr: 77,
        thread_id: 4000,
        comment_id: 5001,
        resolution: "resolve",
        reply: "",
      }),
    );

    await watcher.sweep();
    expect(h.resolveOwnReviewThread).not.toHaveBeenCalled();
    draining = false;
    await watcher.sweep();
    expect(h.resolveOwnReviewThread).toHaveBeenCalledTimes(1);
  });

  // The landed-reply lookup is a GitHub read that can take a while: a drain
  // acknowledged during it must still stop the POST that would follow.
  // MUTATION: drop the drain re-check after findLandedReply — the retry POSTs
  // during the drain and this fails.
  it("a retry re-checks the drain after its landed-reply lookup, before it POSTs", async () => {
    ledger.claimAuthorMessage(event);
    let now = new Date("2026-08-26T09:00:00Z");
    let draining = false;
    const createReviewCommentReply = vi
      .fn()
      .mockRejectedValueOnce(new Error("fetch failed: socket hang up"))
      .mockResolvedValue({ executed: true, response: { id: 6002 } });
    const resolveOwnReviewThread = vi.fn().mockResolvedValue({ skipped: null });
    // The operator starts the drain while the lookup is in flight.
    const listRecentReviewComments = vi
      .fn()
      .mockImplementationOnce(async () => {
        draining = true;
        return [];
      })
      .mockResolvedValue([]);
    const store = { registerGatedBotComment: vi.fn(), logEvent: vi.fn(), logAnomaly: vi.fn() };
    const watcher = new ThreadDecisionWatcher({
      adapter: { createReviewCommentReply, resolveOwnReviewThread, listRecentReviewComments },
      botLogin: "qc-bot[bot]",
      store,
      ledger,
      verdictDir: root,
      now: () => now,
      isDraining: () => draining,
    });
    const name = "pr-77-thread-4000-comment-5001.json";
    writeFileSync(
      join(root, name),
      JSON.stringify({
        pr: 77,
        thread_id: 4000,
        comment_id: 5001,
        resolution: "keep_open",
        reply: "That addresses it.",
      }),
    );
    expect(await watcher.handleFile(name)).toBe(false);
    now = new Date("2026-08-26T09:01:01Z");
    expect(await watcher.handleFile(name)).toBe(false);
    expect(listRecentReviewComments).toHaveBeenCalledTimes(1);
    expect(createReviewCommentReply).toHaveBeenCalledTimes(1);
    expect(ledger.decisionProgress(5001).reply_posted).toBe(false);
    // Once the drain is over the decision proceeds, looking again first.
    draining = false;
    expect(await watcher.handleFile(name)).toBe(true);
    expect(listRecentReviewComments).toHaveBeenCalledTimes(2);
    expect(createReviewCommentReply).toHaveBeenCalledTimes(2);
    expect(ledger.discipline(4000).exchanges).toBe(1);
  });

  // The capped wake tells the session to write `reply: ""`: that author
  // message is a cap hit as much as a reply the daemon refuses, and the
  // ping-pong depth metric (`cap_hits`) counts both, once per message.
  // MUTATION: record the cap hit only inside postReply (skip it for an empty
  // reply) — the correctly silent decision counts nothing and this fails.
  it("an author message in a capped thread counts one cap hit when the session writes no reply", async () => {
    for (let i = 0; i < MAX_EXCHANGES_PER_FINDING; i++) ledger.recordExchange(4000, 77);
    ledger.claimAuthorMessage(event);
    let now = new Date("2026-08-26T09:00:00Z");
    const createReviewCommentReply = vi.fn();
    const resolveOwnReviewThread = vi
      .fn()
      .mockRejectedValueOnce(new GitHubRequestError("POST", "/graphql", 502, "upstream"))
      .mockResolvedValue({ skipped: null });
    const store = { registerGatedBotComment: vi.fn(), logEvent: vi.fn() };
    const watcher = new ThreadDecisionWatcher({
      adapter: { createReviewCommentReply, resolveOwnReviewThread },
      store,
      ledger,
      verdictDir: root,
      now: () => now,
    });
    const name = "pr-77-thread-4000-comment-5001.json";
    writeFileSync(
      join(root, name),
      JSON.stringify({
        pr: 77,
        thread_id: 4000,
        comment_id: 5001,
        resolution: "resolve",
        reply: "",
      }),
    );
    // The resolve fails once: the retry must not count the same message twice.
    expect(await watcher.handleFile(name)).toBe(false);
    now = new Date("2026-08-26T09:01:01Z");
    expect(await watcher.handleFile(name)).toBe(true);
    expect(createReviewCommentReply).not.toHaveBeenCalled();
    expect(ledger.capHits(4000)).toBe(1);
    expect(store.logEvent).toHaveBeenCalledWith(
      "pingpong_reply_suppressed",
      77,
      expect.objectContaining({ thread_id: 4000, reason: "exchange-cap-reached", cap_hits: 1 }),
    );

    // A second message whose session replies anyway is refused and counted once.
    const second = { ...event, comment_id: 5002 };
    ledger.claimAuthorMessage(second);
    const name2 = "pr-77-thread-4000-comment-5002.json";
    writeFileSync(
      join(root, name2),
      JSON.stringify({
        pr: 77,
        thread_id: 4000,
        comment_id: 5002,
        resolution: "keep_open",
        reply: "One more thing.",
      }),
    );
    now = new Date("2026-08-26T09:02:00Z");
    expect(await watcher.handleFile(name2)).toBe(true);
    expect(createReviewCommentReply).not.toHaveBeenCalled();
    expect(ledger.capHits(4000)).toBe(2);
  });

  it("an empty reply in a thread below the cap is the session's choice, not a cap hit", async () => {
    ledger.claimAuthorMessage(event);
    const h = harness();
    const name = "pr-77-thread-4000-comment-5001.json";
    writeFileSync(
      join(root, name),
      JSON.stringify({
        pr: 77,
        thread_id: 4000,
        comment_id: 5001,
        resolution: "keep_open",
        reply: "",
      }),
    );
    expect(await h.watcher.handleFile(name)).toBe(true);
    expect(ledger.capHits(4000)).toBe(0);
    expect(h.store.logEvent).not.toHaveBeenCalledWith(
      "pingpong_reply_suppressed",
      expect.anything(),
      expect.anything(),
    );
  });

  it("rejects a session file that does not match a claimed author message", async () => {
    const h = harness();
    const name = "pr-77-thread-4000-comment-9999.json";
    writeFileSync(
      join(root, name),
      JSON.stringify({
        pr: 77,
        thread_id: 4000,
        comment_id: 9999,
        resolution: "resolve",
        reply: "done",
      }),
    );
    expect(await h.watcher.handleFile(name)).toBe(true);
    expect(h.createReviewCommentReply).not.toHaveBeenCalled();
    expect(h.resolveOwnReviewThread).not.toHaveBeenCalled();
    expect(h.store.logEvent).toHaveBeenCalledWith(
      "pingpong_decision_rejected",
      77,
      expect.any(Object),
    );
  });
});

describe("thread decision failure classification", () => {
  it("classifies the REAL adapter error for a REST 429 by its status, not its wording", () => {
    // GitHubRequestError puts the request PATH between the method and the
    // status, so a reply route pushes `429` far past any word the text
    // heuristic keys on.
    const err = new GitHubRequestError(
      "POST",
      "/repos/exampleorg/example-app/pulls/77/comments/4000/replies",
      429,
      "Too Many Requests",
    );
    expect(classifyThreadDecisionError(err)).toBe("rate_limit");
    expect(
      classifyThreadDecisionError(
        new GitHubRequestError("POST", "/repos/o/r/pulls/77/comments/4000/replies", 422, "nope"),
      ),
    ).toBe("non_rate");
  });
  it("a reply refused because its PR read was rate limited is a rate limit, any other unreadable PR transient", () => {
    expect(
      classifyThreadDecisionError(
        new ReplyPrUnreadable("refused", { kind: "rate_limited", status: 429, detail: "x" }),
      ),
    ).toBe("rate_limit");
    expect(
      classifyThreadDecisionError(
        new ReplyPrUnreadable("refused", { kind: "rejected", status: 404, detail: "x" }),
      ),
    ).toBe("transient");
    expect(classifyThreadDecisionError(new ReplyPrUnreadable("refused"))).toBe("transient");
  });
  it.each([
    ["graphql → 429", "rate_limit"],
    ['graphql errors: [{"type":"RATE_LIMIT","code":"graphql_rate_limit"}]', "rate_limit"],
    ["github → 403: secondary rate limit", "rate_limit"],
    ["github → 403: forbidden", "non_rate"],
    ["comment 429 no longer exists", "non_rate"],
    ["graphql timeout", "non_rate"],
  ] as const)("classifies %s", (message, expected) => {
    expect(classifyThreadDecisionError(new Error(message))).toBe(expected);
  });
});

describe("human_requested wake response", () => {
  let root: string;
  beforeEach(() => (root = mkdtempSync(join(tmpdir(), "qcr-wake-"))));
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it("names the file so it cannot be read as a round verdict", () => {
    const path = wakeResponsePath(root, 77, "2026-08-13T18:00:00.000Z");
    expect(path).toBe(join(root, "verdict", "pr-77-wake-2026-08-13T18-00-00-000Z.json"));
    expect(path).not.toMatch(/round/);
  });

  it("preserves the legacy payload format", () => {
    const path = writeWakeResponse(root, {
      pr: 77,
      human_requested: true,
      reason: "author asked for a human",
      thread_id: 4000,
    });
    expect(JSON.parse(readFileSync(path, "utf8"))).toMatchObject({
      pr: 77,
      human_requested: true,
      reason: "author asked for a human",
      thread_id: 4000,
    });
  });
});
