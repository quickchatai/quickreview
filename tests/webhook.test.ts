import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { parseConfig, type Config } from "../src/config.js";
import { StateStore } from "../src/state.js";
import {
  applyInterpretation,
  handleDelivery,
  interpretEvent,
  signBody,
  verifySignature,
  type Interpretation,
} from "../src/webhook.js";
import { HEAVY_TIMEOUT_MS } from "./helpers/suite-timeouts.js";

const cfg: Config = parseConfig(
  readFileSync(resolve(process.cwd(), "tests/fixtures/config.toml"), "utf8"),
);
const BOT = cfg.github.bot_login; // example-review[bot]
const SECRET = "it's a secret to everybody";

const deps = (botCommentPr: (id: number) => number | undefined = () => undefined) => ({
  botLogin: BOT,
  triggerLabel: cfg.github.trigger_label,
  reviewTeam: cfg.github.review_team,
  botCommentPr,
});

// ---- fixture payloads (GitHub's webhook payload shapes) -------------------

const prBody = (over: Record<string, unknown> = {}) => ({
  number: 4242,
  title: "Add retry to the ingest worker",
  user: { login: "alice", type: "User" },
  head: { sha: "deadbeefcafe" },
  merged: false,
  ...over,
});

const labeledPayload = (labelName: string) => ({
  action: "labeled",
  number: 4242,
  label: { id: 1, name: labelName, color: "ededed" },
  pull_request: prBody(),
  repository: { full_name: cfg.github.repo },
  sender: { login: "alice", type: "User" },
  installation: { id: 555 },
});

const reviewRequestedPayload = (team: string | null, reviewer?: string) => ({
  action: "review_requested",
  number: 4242,
  ...(team ? { requested_team: { id: 9, slug: team, name: team } } : {}),
  ...(reviewer ? { requested_reviewer: { login: reviewer, type: "User" } } : {}),
  pull_request: prBody(),
  sender: { login: "alice", type: "User" },
});

const synchronizePayload = () => ({
  action: "synchronize",
  number: 4242,
  before: "1111111111",
  after: "2222222222",
  pull_request: prBody({ head: { sha: "2222222222" } }),
  sender: { login: "alice", type: "User" },
});

const closedPayload = (merged: boolean) => ({
  action: "closed",
  number: 4242,
  pull_request: prBody({ merged }),
  sender: { login: "alice", type: "User" },
});

const reviewCommentPayload = (over: Record<string, unknown> = {}) => ({
  action: "created",
  comment: {
    id: 900001,
    in_reply_to_id: 800001,
    pull_request_review_id: 70001,
    path: "workers/ingest.py",
    diff_hunk: "@@ -1,3 +1,7 @@",
    body: "This is intentional — the retry is idempotent.",
    user: { login: "alice", type: "User" },
    ...(over.comment as object),
  },
  pull_request: prBody(),
  sender: { login: "alice", type: "User", ...(over.sender as object) },
});

const issueCommentPayload = (over: { isPr?: boolean; body?: string; user?: object } = {}) => ({
  action: "created",
  issue: {
    number: 4242,
    title: "Add retry to the ingest worker",
    ...(over.isPr === false
      ? {}
      : { pull_request: { url: "https://api.github.com/repos/x/y/pulls/4242" } }),
  },
  comment: {
    id: 910001,
    body: over.body ?? "@example-review please take another look",
    user: over.user ?? { login: "alice", type: "User" },
  },
  sender: over.user ?? { login: "alice", type: "User" },
});

// ---- signature verification ---------------------------------------------

describe("verifySignature", () => {
  const raw = Buffer.from(JSON.stringify({ hello: "world" }));

  it("accepts a correct signature", () => {
    expect(verifySignature(raw, signBody(raw, SECRET), SECRET)).toBe(true);
  });

  it("rejects a wrong secret", () => {
    expect(verifySignature(raw, signBody(raw, "wrong"), SECRET)).toBe(false);
  });

  it("rejects a tampered body (signature is over the RAW bytes)", () => {
    const sig = signBody(raw, SECRET);
    expect(verifySignature(Buffer.from(JSON.stringify({ hello: "worlds" })), sig, SECRET)).toBe(
      false,
    );
  });

  it("rejects a missing header", () => {
    expect(verifySignature(raw, undefined, SECRET)).toBe(false);
  });

  it("rejects a wrong prefix", () => {
    const hex = createHmac("sha256", SECRET).update(raw).digest("hex");
    expect(verifySignature(raw, `sha1=${hex}`, SECRET)).toBe(false);
  });

  it("rejects a truncated signature without throwing (timingSafeEqual length guard)", () => {
    const sig = signBody(raw, SECRET);
    expect(() => verifySignature(raw, sig.slice(0, 20), SECRET)).not.toThrow();
    expect(verifySignature(raw, sig.slice(0, 20), SECRET)).toBe(false);
    expect(verifySignature(raw, `${sig}00`, SECRET)).toBe(false);
  });
});

// ---- delivery handling: dedupe + persistence ----------------------------

function delivery(
  store: StateStore,
  payload: unknown,
  event: string,
  guid: string,
  secret = SECRET,
) {
  const raw = Buffer.from(JSON.stringify(payload));
  return handleDelivery(
    { cfg, store, secret: SECRET, onInterpretation: () => {} },
    { signature: signBody(raw, secret), guid, event },
    raw,
  );
}

describe("handleDelivery", () => {
  it("hands the delivery's parsed action back with its interpretation", () => {
    const store = new StateStore(":memory:");
    const res = delivery(store, synchronizePayload(), "pull_request", "g-action");
    expect(res.interpretation?.kind).toBe("synchronize");
    expect(res.action).toBe("synchronize");
    store.close();
  });

  it("403s a bad signature and logs the rejection", () => {
    const store = new StateStore(":memory:");
    const res = delivery(
      store,
      labeledPayload(cfg.github.trigger_label),
      "pull_request",
      "g1",
      "wrong-secret",
    );
    expect(res.status).toBe(403);
    expect(res.interpretation).toBeUndefined();
    const kinds = (
      store.db.prepare("SELECT kind FROM events").all() as Array<{ kind: string }>
    ).map((e) => e.kind);
    expect(kinds).toContain("webhook_rejected");
    store.close();
  });

  it(
    "caps and throttles bad-signature rows so an unauthenticated flood cannot fill the state volume",
    { timeout: HEAVY_TIMEOUT_MS },
    () => {
      // The endpoint is public through the tunnel and a rejection is logged
      // before any dedupe. Uncapped header values and one row per request let a
      // sender without the secret write ~8KB rows at line rate, forever.
      const store = new StateStore(":memory:");
      let t = 1_000_000;
      const deps = { cfg, store, secret: SECRET, onInterpretation: () => {}, now: () => t };
      const raw = Buffer.from("{}");
      const huge = "x".repeat(8192);
      for (let i = 0; i < 500; i++) {
        const res = handleDelivery(deps, { signature: "sha256=bad", guid: huge, event: huge }, raw);
        expect(res.status).toBe(403);
      }
      const rows = () =>
        (
          store.db
            .prepare("SELECT payload FROM events WHERE kind = 'webhook_rejected' ORDER BY id")
            .all() as Array<{ payload: string }>
        ).map((r) => ({ len: r.payload.length, p: JSON.parse(r.payload) }));
      const first = rows();
      expect(first.length).toBeGreaterThan(0);
      expect(first.length).toBeLessThanOrEqual(20);
      for (const r of first) expect(r.len).toBeLessThan(1024);
      // The audit trail survives: the next window's first row says how many
      // were folded away rather than silently dropping them.
      t += 61_000;
      handleDelivery(deps, { signature: "sha256=bad", guid: "g", event: "push" }, raw);
      const after = rows();
      const last = after[after.length - 1]!.p;
      expect(last.guid).toBe("g");
      expect(last.suppressed_before).toBe(500 - first.length);
      store.close();
    },
  );

  it("the polling shape (no secret handed) refuses every delivery unread — even one signed with the empty key", () => {
    // `[ingress] shape = "polling"` (and so `[github] auth = "user"`): the
    // daemon passes secret "". Anyone can compute an HMAC under the empty key,
    // so it must authenticate nothing.
    // MUTATION: drop the empty-secret refusal in handleDelivery — this fails.
    const store = new StateStore(":memory:");
    const onInterpretation = vi.fn();
    const raw = Buffer.from(
      JSON.stringify({ action: "labeled", repository: { full_name: cfg.github.repo } }),
    );
    const res = handleDelivery(
      { cfg, store, secret: "", onInterpretation },
      { signature: signBody(raw, ""), guid: "g-poll", event: "pull_request" },
      raw,
    );
    expect(res).toEqual({ status: 404, reason: "webhooks-disabled" });
    expect(verifySignature(raw, signBody(raw, ""), "")).toBe(false);
    expect(onInterpretation).not.toHaveBeenCalled();
    expect(store.db.prepare("SELECT COUNT(*) c FROM events").get()).toMatchObject({ c: 0 });
    store.close();
  });

  it("drops an event from another repository the App is installed on", () => {
    // The App's installation spans many repos and every one of them delivers
    // here. A PR closed elsewhere whose NUMBER matches a tracked PR must not
    // drive this repo's closed transition or archive its live session.
    const store = new StateStore(":memory:");
    const foreignClose = {
      ...closedPayload(false),
      repository: { full_name: "example-org/other" },
    };
    const res = delivery(store, foreignClose, "pull_request", "g-foreign-1");
    expect(res.status).toBe(200);
    expect(res.reason).toBe("foreign-repository");
    expect(res.interpretation).toBeUndefined();
    const foreignTrigger = {
      ...labeledPayload(cfg.github.trigger_label),
      repository: { full_name: "example-org/other" },
    };
    expect(
      delivery(store, foreignTrigger, "pull_request", "g-foreign-2").interpretation,
    ).toBeUndefined();
    // Our own repo, in any letter case GitHub chooses to send, still lands.
    const ours = {
      ...labeledPayload(cfg.github.trigger_label),
      repository: { full_name: cfg.github.repo.toUpperCase() },
    };
    expect(delivery(store, ours, "pull_request", "g-foreign-3").interpretation?.kind).toBe(
      "trigger",
    );
    store.close();
  });

  it("dedupes a redelivered guid", () => {
    const store = new StateStore(":memory:");
    const first = delivery(store, labeledPayload(cfg.github.trigger_label), "pull_request", "g2");
    expect(first.status).toBe(200);
    expect(first.interpretation?.kind).toBe("trigger");
    const second = delivery(store, labeledPayload(cfg.github.trigger_label), "pull_request", "g2");
    expect(second.reason).toBe("duplicate");
    expect(second.interpretation).toBeUndefined();
    store.close();
  });

  it("400s missing headers and bad JSON", () => {
    const store = new StateStore(":memory:");
    const raw = Buffer.from("{not json");
    const base = { cfg, store, secret: SECRET, onInterpretation: () => {} };
    expect(
      handleDelivery(
        base,
        { signature: signBody(raw, SECRET), guid: "g3", event: "pull_request" },
        raw,
      ).status,
    ).toBe(400);
    const ok = Buffer.from("{}");
    expect(
      handleDelivery(
        base,
        { signature: signBody(ok, SECRET), guid: undefined, event: "pull_request" },
        ok,
      ).status,
    ).toBe(400);
    store.close();
  });

  it("persists the delivery row for dedupe", () => {
    const store = new StateStore(":memory:");
    delivery(store, synchronizePayload(), "pull_request", "g4");
    const rows = store.db.prepare("SELECT * FROM deliveries").all() as Array<{
      guid: string;
      event: string;
      action: string;
    }>;
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ guid: "g4", event: "pull_request", action: "synchronize" });
    store.close();
  });
});

// ---- interpretation ------------------------------------------------------

describe("interpretEvent — pull_request", () => {
  it("treats the trigger label as a trigger and other labels as noise", () => {
    const hit = interpretEvent(
      "pull_request",
      "labeled",
      labeledPayload(cfg.github.trigger_label),
      deps(),
    );
    expect(hit).toMatchObject({ kind: "trigger", pr: 4242, source: "label" });
    expect((hit as any).meta).toMatchObject({
      title: "Add retry to the ingest worker",
      author: "alice",
      head_sha: "deadbeefcafe",
    });
    expect(interpretEvent("pull_request", "labeled", labeledPayload("needs-qa"), deps()).kind).toBe(
      "ignored",
    );
  });

  // MUTATION: drop the closed-PR early return in interpretPullRequest
  // (src/webhook.ts) — a request on a closed, untracked PR becomes a trigger.
  it("never turns a request on a PR the payload says is closed into a trigger", () => {
    const teamSlug = cfg.github.review_team.split("/")[1]!;
    const label = {
      ...labeledPayload(cfg.github.trigger_label),
      pull_request: prBody({ state: "closed" }),
    };
    const team = { ...reviewRequestedPayload(teamSlug), pull_request: prBody({ state: "closed" }) };
    expect(interpretEvent("pull_request", "labeled", label, deps())).toMatchObject({
      kind: "ignored",
      pr: 4242,
    });
    expect(interpretEvent("pull_request", "review_requested", team, deps())).toMatchObject({
      kind: "ignored",
      pr: 4242,
    });
    const open = { ...label, pull_request: prBody({ state: "open" }) };
    expect(interpretEvent("pull_request", "labeled", open, deps()).kind).toBe("trigger");
  });

  it("triggers only on the configured review team", () => {
    const teamSlug = cfg.github.review_team.split("/")[1]!;
    expect(
      interpretEvent("pull_request", "review_requested", reviewRequestedPayload(teamSlug), deps()),
    ).toMatchObject({
      kind: "trigger",
      source: "team_request",
    });
    expect(
      interpretEvent("pull_request", "review_requested", reviewRequestedPayload("infra"), deps())
        .kind,
    ).toBe("ignored");
    expect(
      interpretEvent(
        "pull_request",
        "review_requested",
        reviewRequestedPayload(null, "mhale"),
        deps(),
      ).kind,
    ).toBe("ignored");
  });

  it("maps synchronize and closed", () => {
    expect(
      interpretEvent("pull_request", "synchronize", synchronizePayload(), deps()),
    ).toMatchObject({ kind: "synchronize", pr: 4242 });
    expect(interpretEvent("pull_request", "closed", closedPayload(true), deps())).toMatchObject({
      kind: "closed",
      merged: true,
    });
    expect(interpretEvent("pull_request", "closed", closedPayload(false), deps())).toMatchObject({
      kind: "closed",
      merged: false,
    });
  });

  it("never tracks a bot-authored PR", () => {
    const payload = labeledPayload(cfg.github.trigger_label);
    payload.pull_request = prBody({ user: { login: BOT, type: "Bot" } }) as any;
    expect(interpretEvent("pull_request", "labeled", payload, deps())).toMatchObject({
      kind: "ignored",
      reason: "bot-authored PR",
    });
  });

  it("ignores unhandled actions and events", () => {
    expect(interpretEvent("pull_request", "assigned", labeledPayload("x"), deps()).kind).toBe(
      "ignored",
    );
    expect(interpretEvent("push", null, {}, deps()).kind).toBe("ignored");
  });
});

describe("interpretEvent — review comments", () => {
  it("detects a human reply inside this PR's bot thread via the registry", () => {
    const i = interpretEvent(
      "pull_request_review_comment",
      "created",
      reviewCommentPayload(),
      deps((id) => (id === 800001 ? 4242 : undefined)),
    );
    expect(i).toMatchObject({
      kind: "author_reply",
      pr: 4242,
      in_reply_to_id: 800001,
      author: "alice",
      // The replied thread's file — the path the repo-fact lessons match on.
      path: "workers/ingest.py",
    });
    // A payload without a path carries none (never an empty string).
    const bare = interpretEvent(
      "pull_request_review_comment",
      "created",
      reviewCommentPayload({ comment: { path: undefined } }),
      deps((id) => (id === 800001 ? 4242 : undefined)),
    );
    expect(bare.kind).toBe("author_reply");
    expect("path" in bare).toBe(false);
  });

  it("ignores another identity's thread and a bot thread registered to another PR", () => {
    expect(
      interpretEvent(
        "pull_request_review_comment",
        "created",
        reviewCommentPayload(),
        deps(() => undefined),
      ).kind,
    ).toBe("ignored");
    expect(
      interpretEvent(
        "pull_request_review_comment",
        "created",
        reviewCommentPayload(),
        deps(() => 99),
      ).kind,
    ).toBe("ignored");
  });

  it("ignores an @mention outside a bot-owned thread", () => {
    const payload = reviewCommentPayload({
      comment: { in_reply_to_id: undefined, body: "hey @example-review what about nulls?" },
    });
    expect(interpretEvent("pull_request_review_comment", "created", payload, deps())).toMatchObject(
      {
        kind: "ignored",
        reason: "not a reply in this PR's bot thread",
      },
    );
  });

  it("registers the bot's own comments instead of replying to itself", () => {
    const payload = reviewCommentPayload({
      comment: { id: 800002, user: { login: BOT, type: "Bot" } },
      sender: { login: BOT, type: "Bot" },
    });
    expect(
      interpretEvent(
        "pull_request_review_comment",
        "created",
        payload,
        deps(() => 4242),
      ),
    ).toMatchObject({
      kind: "bot_comment",
      comment_id: 800002,
      scope: "review_comment",
    });
  });

  // The echo of the bot's own reply in a thread can register it before the
  // daemon's write does: it must say which thread, or the reply counts as a
  // thread of its own (`qcr why`). MUTATION: drop in_reply_to from the
  // bot_comment interpretation — this fails.
  it("registers the bot's own reply as a reply in its thread, never a thread of its own", async () => {
    const payload = reviewCommentPayload({
      comment: { id: 800003, in_reply_to_id: 800002, user: { login: BOT, type: "Bot" } },
      sender: { login: BOT, type: "Bot" },
    });
    const i = interpretEvent(
      "pull_request_review_comment",
      "created",
      payload,
      deps(() => 4242),
    );
    expect(i).toMatchObject({ kind: "bot_comment", comment_id: 800003, in_reply_to: 800002 });
    const store = new StateStore(":memory:");
    try {
      await applyInterpretation({ cfg, store }, i);
      expect(store.isBotComment(800003, "review_comment")).toBe(true);
      expect(store.botThreadCount((i as { pr: number }).pr)).toBe(0);
    } finally {
      store.close();
    }
  });

  it("ignores other bots", () => {
    const payload = reviewCommentPayload({
      comment: { user: { login: "coderabbit[bot]", type: "Bot" } },
    });
    expect(
      interpretEvent(
        "pull_request_review_comment",
        "created",
        payload,
        deps(() => 4242),
      ),
    ).toMatchObject({
      kind: "ignored",
      reason: "other-bot comment",
    });
  });
});

describe("interpretEvent — issue comments", () => {
  it("routes a blocked PR author's unmentioned objection without triggering a round", () => {
    const payload = issueCommentPayload({
      body: "This predates the PR; please reconsider the blocker.",
    });
    expect(
      interpretEvent("issue_comment", "created", payload, {
        ...deps(),
        blockedPrAuthor: () => "alice",
      }),
    ).toMatchObject({ kind: "author_pr_comment", pr: 4242, comment_id: 910001, author: "alice" });
  });

  it.each([
    {
      body: "[feedback] This review is noisy",
      user: { login: "alice", type: "User" },
      expected: "feedback_comment",
    },
    { body: "please reconsider", user: { login: "bob", type: "User" }, expected: "ignored" },
    { body: "please reconsider", user: { login: "other[bot]", type: "Bot" }, expected: "ignored" },
    { body: " ", user: { login: "alice", type: "User" }, expected: "ignored" },
  ])(
    "preserves exclusion/diversion ahead of blocked-author routing: $expected",
    ({ body, user, expected }) => {
      expect(
        interpretEvent("issue_comment", "created", issueCommentPayload({ body, user }), {
          ...deps(),
          blockedPrAuthor: () => "alice",
        }).kind,
      ).toBe(expected);
    },
  );

  it("routes a signed top-level objection against stored standing-review evidence", async () => {
    const store = new StateStore(":memory:");
    store.upsertPr({
      number: 4242,
      state: "awaiting_author",
      head_sha: "abc",
      title: "T",
      author: "alice",
      trigger_ts: null,
      stale_recheck: 0,
      migration_gate: 0,
    });
    store.recordReviewedHead(4242, { head_sha: "abc", verdict: "REQUEST_CHANGES" });
    const response = delivery(
      store,
      issueCommentPayload({ body: "This predates the PR" }),
      "issue_comment",
      "author-pr-comment",
    );
    expect(response.interpretation?.kind).toBe("author_pr_comment");
    const received = vi.fn();
    const touched = vi.fn();
    await applyInterpretation(
      { cfg, store, onAuthorPrComment: received, onPrTouched: touched },
      response.interpretation!,
    );
    expect(received).toHaveBeenCalledOnce();
    expect(touched).not.toHaveBeenCalled();
    expect(store.getPr(4242)?.state).toBe("awaiting_author");
    expect(store.prComments(4242)).toHaveLength(1);
    store.close();
  });

  it("ignores top-level comments on issues and PRs", () => {
    expect(
      interpretEvent("issue_comment", "created", issueCommentPayload({ isPr: false }), deps()).kind,
    ).toBe("ignored");
    expect(interpretEvent("issue_comment", "created", issueCommentPayload(), deps())).toMatchObject(
      {
        kind: "ignored",
        pr: 4242,
        reason: "top-level PR comment is outside bot review threads",
      },
    );
  });

  it("a plain PR comment from anyone but a blocked author is noise", () => {
    expect(
      interpretEvent("issue_comment", "created", issueCommentPayload({ body: "rebased" }), deps())
        .kind,
    ).toBe("ignored");
  });

  it("registers the bot's own PR comment", () => {
    const payload = issueCommentPayload({
      user: { login: BOT, type: "Bot" },
      body: "Round 1 summary",
    });
    expect(interpretEvent("issue_comment", "created", payload, deps())).toMatchObject({
      kind: "bot_comment",
      scope: "issue_comment",
    });
  });
});

// ---- applyInterpretation → store ----------------------------------------

describe("applyInterpretation", () => {
  function tracked(store: StateStore): void {
    store.upsertPr({
      number: 4242,
      state: "awaiting_author",
      head_sha: "old",
      title: "T",
      author: "alice",
      trigger_ts: null,
      stale_recheck: 0,
      migration_gate: 0,
    });
  }

  it("records a head push only for the winning head refresh", async () => {
    const store = new StateStore(":memory:");
    try {
      tracked(store);
      const interpretation = interpretEvent(
        "pull_request",
        "synchronize",
        synchronizePayload(),
        deps(),
      );
      await applyInterpretation({ cfg, store }, interpretation);
      await applyInterpretation({ cfg, store }, interpretation);
      expect(
        store.db.prepare("SELECT COUNT(*) AS n FROM events WHERE kind='head_push'").get(),
      ).toEqual({ n: 1 });
    } finally {
      store.close();
    }
  });

  it("records a close once while allowing idempotent cleanup to retry", async () => {
    const store = new StateStore(":memory:");
    try {
      tracked(store);
      const cleanup = vi.fn();
      const interpretation = interpretEvent("pull_request", "closed", closedPayload(false), deps());
      await applyInterpretation({ cfg, store, onClosed: cleanup }, interpretation);
      await applyInterpretation({ cfg, store, onClosed: cleanup }, interpretation);
      expect(cleanup).toHaveBeenCalledTimes(2);
      expect(
        store.db.prepare("SELECT COUNT(*) AS n FROM events WHERE kind='pr_closed'").get(),
      ).toEqual({ n: 1 });
    } finally {
      store.close();
    }
  });

  it("records GitHub's merge time on a merged close — the learner's post-merge window starts there", async () => {
    const store = new StateStore(":memory:");
    try {
      tracked(store);
      const payload = {
        ...closedPayload(true),
        pull_request: prBody({ merged: true, merged_at: "2026-08-12T07:30:00Z" }),
      };
      await applyInterpretation(
        { cfg, store },
        interpretEvent("pull_request", "closed", payload, deps()),
      );
      const row = store.db
        .prepare("SELECT payload FROM events WHERE kind='pr_closed' AND pr=4242")
        .get() as { payload: string };
      expect(JSON.parse(row.payload)).toEqual({
        merged: true,
        merged_at: "2026-08-12T07:30:00Z",
        source: "webhook",
      });
    } finally {
      store.close();
    }
  });

  it("repairs interrupted closed cleanup without publishing another close fact", async () => {
    const store = new StateStore(":memory:");
    try {
      tracked(store);
      const round = store.startRound(4242, "first", ["pass-baseline"], 75);
      store.recordSuccessor({
        pr: 4242,
        predecessor_round_id: round,
        head_sha: "new",
        provenance: "human",
        reason: "legacy close interrupted",
      });
      // The old daemon could stop after publishing closed but before cleanup.
      store.upsertPr({
        ...store.getPr(4242)!,
        state: "closed",
        head_sha: "authoritative-closed-head",
      });
      expect(store.successorFor(4242)).toBeDefined();
      const cleanup = vi.fn();
      await applyInterpretation(
        { cfg, store, onClosed: cleanup },
        interpretEvent("pull_request", "closed", closedPayload(true), deps()),
      );
      expect(store.successorFor(4242)).toBeUndefined();
      expect(store.getPr(4242)?.head_sha).toBe("authoritative-closed-head");
      expect(cleanup).toHaveBeenCalledTimes(1);
      expect(store.feedbackSignalsFor(4242)).toHaveLength(0);
      expect(
        store.db.prepare("SELECT COUNT(*) AS n FROM events WHERE kind='pr_closed'").get(),
      ).toEqual({ n: 0 });
    } finally {
      store.close();
    }
  });

  it("keeps the standing block when durable merged feedback cannot be recorded", async () => {
    const store = new StateStore(":memory:");
    try {
      tracked(store);
      const checkpoint = vi.spyOn(store, "recordFeedbackSignalRow").mockImplementationOnce(() => {
        throw new Error("feedback ledger unavailable");
      });
      const interpretation = interpretEvent("pull_request", "closed", closedPayload(true), deps());
      await expect(applyInterpretation({ cfg, store }, interpretation)).rejects.toThrow(
        "feedback ledger unavailable",
      );
      checkpoint.mockRestore();
      expect(store.getPr(4242)?.state).toBe("awaiting_author");
      expect(
        store.db.prepare("SELECT COUNT(*) AS n FROM events WHERE kind='pr_closed'").get(),
      ).toEqual({ n: 0 });
      await applyInterpretation({ cfg, store }, interpretation);
      expect(store.feedbackSignalsFor(4242)).toHaveLength(1);
    } finally {
      store.close();
    }
  });

  it("refreshes a pushed head without queuing or pumping a review", async () => {
    const store = new StateStore(":memory:");
    store.upsertPr({
      number: 4242,
      state: "awaiting_author",
      head_sha: "old",
      title: "T",
      author: "alice",
      trigger_ts: null,
      stale_recheck: 0,
      migration_gate: 0,
    });
    const touched = vi.fn();
    await applyInterpretation(
      { cfg, store, onPrTouched: touched },
      interpretEvent("pull_request", "synchronize", synchronizePayload(), deps()),
    );
    expect(store.getPr(4242)).toMatchObject({ state: "awaiting_author", head_sha: "2222222222" });
    expect(touched).not.toHaveBeenCalled();
    store.close();
  });

  // A push still in flight when the close was observed is history: it must not
  // put its head and title back over the close's snapshot.
  it("lets a late synchronize change nothing on a closed PR", async () => {
    const store = new StateStore(":memory:");
    store.upsertPr({
      number: 4242,
      state: "closed",
      head_sha: "closedhead",
      title: "Closed title",
      author: "alice",
      trigger_ts: null,
      stale_recheck: 0,
      migration_gate: 0,
    });
    await applyInterpretation(
      { cfg, store },
      interpretEvent("pull_request", "synchronize", synchronizePayload(), deps()),
    );
    expect(store.getPr(4242)).toMatchObject({
      state: "closed",
      head_sha: "closedhead",
      title: "Closed title",
    });
    expect(
      store.db.prepare("SELECT COUNT(*) AS c FROM events WHERE kind = 'head_push'").get(),
    ).toEqual({ c: 0 });
    store.close();
  });

  // The poll's head refresh skips PRs nobody triggered; the webhook keeps
  // the same admission boundary — a push or a close adopts nothing.
  it("adopts no row for a PR nobody triggered — not on a push, not on a close", async () => {
    const store = new StateStore(":memory:");
    const pushes: number[] = [];
    const closed: number[] = [];
    const hooks = {
      cfg,
      store,
      onSynchronize: (i: { pr: number }) => void pushes.push(i.pr),
      onClosed: (pr: number) => void closed.push(pr),
    };
    await applyInterpretation(
      hooks,
      interpretEvent("pull_request", "synchronize", synchronizePayload(), deps()),
    );
    await applyInterpretation(
      hooks,
      interpretEvent("pull_request", "closed", closedPayload(true), deps()),
    );
    expect(store.getPr(4242)).toBeUndefined();
    expect(pushes).toEqual([]);
    expect(closed).toEqual([]);
    store.close();
  });

  // A closed PR's session is archived and never reborn for a wake: a reply
  // after the close must not become a claimed obligation nothing can serve.
  it("routes no author reply on a closed PR", async () => {
    const store = new StateStore(":memory:");
    store.upsertPr({
      number: 4242,
      state: "closed",
      head_sha: "old",
      title: "T",
      author: "alice",
      trigger_ts: null,
      stale_recheck: 0,
      migration_gate: 0,
    });
    store.recordReviewedHead(4242, { head_sha: "old", verdict: "REQUEST_CHANGES", round_no: 1 });
    const replies: number[] = [];
    await applyInterpretation(
      { cfg, store, onAuthorReply: (r) => void replies.push(r.pr) },
      interpretEvent(
        "pull_request_review_comment",
        "created",
        reviewCommentPayload(),
        deps((id) => (id === 800001 ? 4242 : undefined)),
      ),
    );
    expect(replies).toEqual([]);
    expect(store.reviewedHead(4242)?.last_author_reply_at).toBeNull();
    store.close();
  });

  it("drives the state machine and the registry", async () => {
    const store = new StateStore(":memory:");
    const replies: number[] = [];
    const closed: number[] = [];
    const apply = (i: Interpretation) =>
      applyInterpretation(
        {
          cfg,
          store,
          onAuthorReply: (r) => void replies.push(r.pr),
          onClosed: (pr) => void closed.push(pr),
        },
        i,
      );

    await apply(
      interpretEvent("pull_request", "labeled", labeledPayload(cfg.github.trigger_label), deps()),
    );
    expect(store.getPr(4242)!.state).toBe("queued");

    await apply(
      interpretEvent(
        "pull_request_review_comment",
        "created",
        reviewCommentPayload({ comment: { id: 800003, user: { login: BOT, type: "Bot" } } }),
        deps(),
      ),
    );
    expect(store.isBotComment(800003)).toBe(true);

    await apply(
      interpretEvent(
        "pull_request_review_comment",
        "created",
        reviewCommentPayload(),
        deps((id) => (id === 800001 ? 4242 : undefined)),
      ),
    );
    expect(replies).toEqual([4242]);
    expect(store.getPr(4242)!.state).toBe("queued"); // ping-pong never moves the lifecycle

    await apply(interpretEvent("pull_request", "closed", closedPayload(true), deps()));
    expect(store.getPr(4242)!.state).toBe("closed");
    expect(closed).toEqual([4242]);
    store.close();
  });
});
