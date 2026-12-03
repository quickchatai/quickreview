// The outbox's send window ends where the POST may no longer go out — for
// the ordinary delivery `deliveryWindowMs` from the job's creation, for the
// deferred retry the retry window's end. The outbox checks the clock before it
// hands the job to the delivery route, but the reads that come after it — the
// approval's CI pre-check, and the gate's own posting-guard reads (the PR) —
// can take long enough to cross that end. So the window's end goes to the gate
// as the intent's deadline (`deadlineMs`), and the gate reads its clock again
// after those reads: past it, nothing is sent.
//
// Driven through the real route: the outbox, `gatedPostingDelivery` (what
// src/wire.ts wires), the real GitHubAdapter, the real MutationGate and the
// real posting guard, over a scripted GitHub whose read moves the clock.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../src/config.js";
import { GitHubAdapter } from "../src/github.js";
import { MutationGate, type MutationIntent } from "@quickchatai/pi-quickreview/src/gate.js";
import { makePostingGuard } from "@quickchatai/pi-quickreview/src/guards.js";
import type { TokenMinter } from "@quickchatai/pi-quickreview/src/githubAuth.js";
import {
  PostingOutbox,
  gatedPostingDelivery,
  jobPath,
  type PostingJob,
} from "../src/posting-outbox.js";
import {
  postingMarker,
  postingReceiptPath,
  readPostingReceipt,
  roundPostingKey,
} from "../src/posting-receipt.js";
import { StateStore } from "../src/state.js";
import { BOT, FakeGitHub, HEAD, PR, REPO, SANDBOX } from "./helpers/post-ops-rig.js";

const MIN = 60_000;
const t0 = Date.parse("2026-10-14T10:00:00.000Z");
const key = roundPostingKey(PR, 1, HEAD);
let dir: string;
let clock: number;
let store: StateStore;
let gh: FakeGitHub;
let delivery: ReturnType<typeof gatedPostingDelivery>;
/** When set, the named GitHub read answers at this time (the clock moves). */
let late: { read: "pr" | "checks"; at: number } | null;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "posting-send-window-"));
  clock = t0;
  late = null;
  store = new StateStore(":memory:");
  gh = new FakeGitHub();
  const cfg = { ...loadConfig(join(SANDBOX, "tests/fixtures/config.toml")), dry_run: false };
  cfg.github.repo = REPO;
  const fetch = async (url: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const href = typeof url === "string" ? url : url instanceof URL ? url.href : url.url;
    const path = new URL(href).pathname;
    const read =
      (init?.method ?? "GET") !== "GET"
        ? null
        : /\/pulls\/\d+$/.test(path)
          ? "pr"
          : /\/check-runs$/.test(path)
            ? "checks"
            : null;
    if (late && read === late.read) clock = late.at;
    return gh.fetch(url, init);
  };
  const minter = {
    installationToken: async () => "t",
    appJwt: () => "j",
    invalidate: () => {},
  } as unknown as TokenMinter;
  const gate: MutationGate = new MutationGate(
    false,
    join(dir, "dryrun"),
    (intent: MutationIntent): Promise<unknown> => adapter.executeMutation(intent),
    () => new Date(clock),
  );
  const adapter: GitHubAdapter = new GitHubAdapter(cfg, minter, gate, fetch as never, undefined, {
    sleep: async () => {},
    checkRestartMs: 0,
  });
  gate.setGuard(
    makePostingGuard({ store, adapter, botLogin: cfg.github.bot_login, guards: cfg.guards }),
  );
  delivery = gatedPostingDelivery(adapter, {
    enabled: cfg.guards.block_approve_on_red_ci,
    noChecksIsRed: cfg.guards.no_checks_is_red,
  });
});
afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

function writeJob(
  event: "APPROVE" | "COMMENT",
  extra: Partial<PostingJob> = {},
): PostingJob["payload"] {
  const payload = { commit_id: HEAD, event, body: `Review\n\n${postingMarker(key)}` };
  const job: PostingJob = {
    version: 1,
    posting_key: key,
    repo: REPO,
    mode: "live",
    pr: PR,
    round_no: 1,
    head_sha: HEAD,
    intended_event: event,
    payload,
    payload_sha256: createHash("sha256").update(JSON.stringify(payload)).digest("hex"),
    status: "pending",
    attempts: 0,
    created_at: new Date(t0).toISOString(),
    next_attempt_at: new Date(t0).toISOString(),
    ...extra,
  };
  writeFileSync(jobPath(dir, PR, 1), JSON.stringify(job));
  return payload;
}
const jobFile = (): PostingJob => JSON.parse(readFileSync(jobPath(dir, PR, 1), "utf8"));
const reviewPosts = () =>
  gh.posts().filter((c) => c.method === "POST" && /\/pulls\/\d+\/reviews$/.test(c.path));

describe("the ordinary delivery's window reaches the gate", () => {
  const expired = vi.fn();
  const outbox = () =>
    new PostingOutbox({
      dir,
      repo: REPO,
      dryRun: false,
      botLogins: [BOT],
      now: () => new Date(clock),
      adapter: delivery,
      current: () => true,
      log: () => {},
      deliveryWindowMs: 60 * MIN,
      onDeliveryExpired: expired,
    });
  beforeEach(() => expired.mockReset());

  it("inside the window the review posts through the route", async () => {
    writeJob("COMMENT");
    clock = t0 + 50 * MIN;
    await outbox().tick();
    expect(reviewPosts()).toHaveLength(1);
    expect(jobFile()).toMatchObject({ status: "done" });
  });

  // MUTATION: drop the deadline the ordinary deliver hands createReview — this fails.
  it.each([
    ["the gate's own PR read", "COMMENT", "pr"],
    ["the approval's CI pre-check", "APPROVE", "checks"],
  ] as const)(
    "%s answering past the window's end sends no POST and expires the job",
    async (_label, event, read) => {
      writeJob(event);
      clock = t0 + 50 * MIN; // the outbox's own check passes
      late = { read, at: t0 + 61 * MIN };
      await outbox().tick();
      expect(reviewPosts()).toEqual([]);
      expect(jobFile()).toMatchObject({ status: "failed" });
      expect(jobFile().exhausted_at).toBeDefined();
      expect(expired).toHaveBeenCalledTimes(1);
      expect(expired.mock.calls[0]![1]).toMatch(/not delivered within 60 min/);
      // The gate proved nothing was sent: no `prepared` receipt stays behind.
      expect(readPostingReceipt(dir, PR, 1)).toBeUndefined();
    },
  );
});

describe("the deferred retry's window reaches the gate", () => {
  const onExhausted = vi.fn();
  const outbox = () =>
    new PostingOutbox({
      dir,
      repo: REPO,
      dryRun: false,
      botLogins: [BOT],
      now: () => new Date(clock),
      adapter: delivery,
      current: () => true,
      log: () => {},
      deferred: {
        ledger: store,
        offsetsMs: [4 * MIN, 12 * MIN, 36 * MIN],
        windowMs: 60 * MIN,
        deliver: delivery.createDeferredReview,
        owed: () => true,
        onExhausted,
      },
    });
  function writeDeferred(event: "APPROVE" | "COMMENT"): void {
    const deferred = new Date(t0).toISOString();
    const payload = writeJob(event, { deferred_at: deferred, last_error: "GitHub answered 502" });
    writeFileSync(
      postingReceiptPath(dir, PR, 1),
      JSON.stringify({
        version: 1,
        posting_key: key,
        marker: postingMarker(key),
        pr: PR,
        round_no: 1,
        head_sha: HEAD,
        intended_event: event,
        actual_event: event,
        status: "deferred",
        payload_sha256: createHash("sha256").update(JSON.stringify(payload)).digest("hex"),
        prepared_at: new Date(t0 - 1000).toISOString(),
        deferred_at: deferred,
        defer_reason: "GitHub answered 502; marker read: none",
      }),
    );
  }
  beforeEach(() => onExhausted.mockReset());

  it("inside the window the review posts through the route", async () => {
    writeDeferred("COMMENT");
    clock = t0 + 50 * MIN;
    await outbox().tick();
    expect(reviewPosts()).toHaveLength(1);
    expect(store.postingRetry(key)?.status).toBe("confirmed");
  });

  // MUTATION: drop the deadline the deferred retry hands deliver — this fails.
  it.each([
    ["the gate's own PR read", "COMMENT", "pr"],
    ["the approval's CI pre-check", "APPROVE", "checks"],
  ] as const)(
    "%s answering past the window's end sends no POST and exhausts the retry",
    async (_label, event, read) => {
      writeDeferred(event);
      clock = t0 + 50 * MIN; // the outbox's own check passes
      late = { read, at: t0 + 61 * MIN };
      await outbox().tick();
      expect(reviewPosts()).toEqual([]);
      expect(store.postingRetry(key)?.status).toBe("exhausted");
      expect(onExhausted).toHaveBeenCalledTimes(1);
      expect(onExhausted.mock.calls[0]![1]).toMatch(/no POST past the window/);
      expect(jobFile()).toMatchObject({ status: "failed" });
      expect(readPostingReceipt(dir, PR, 1)).toMatchObject({ status: "deferred" });
    },
  );
});
