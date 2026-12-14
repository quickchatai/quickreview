// The outbox's idle tick: a job file the outbox will never process (done,
// failed, a dry-run snapshot, another repository's) is read, parsed and
// hashed once, then skipped on a stat until its bytes change, so a daemon
// that has finished many rounds does not re-read every retained job on its
// event loop each tick. `readFileSync` is spied on, passing through, to count
// the reads; everything else is the real outbox over a temp directory.
import { afterEach, beforeEach, expect, it, vi } from "vitest";

vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs")>();
  return { ...fs, readFileSync: vi.fn(fs.readFileSync) };
});

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PostingOutbox, type PostingJob } from "../src/posting-outbox.js";
import { postingMarker, roundPostingKey } from "../src/posting-receipt.js";

const head = "c".repeat(40);
let dir: string;
const createReview = vi.fn();
const listReviewsFull = vi.fn();

function jobFile(round: number, over: Partial<PostingJob> = {}): string {
  const key = roundPostingKey(12, round, head);
  const payload = {
    commit_id: head,
    event: "COMMENT" as const,
    body: `R\n\n${postingMarker(key)}`,
  };
  const at = new Date("2026-10-12T10:00:00Z").toISOString();
  const job: PostingJob = {
    version: 1,
    posting_key: key,
    repo: "org/repo",
    mode: "live",
    pr: 12,
    round_no: round,
    head_sha: head,
    intended_event: "COMMENT",
    payload,
    payload_sha256: createHash("sha256").update(JSON.stringify(payload)).digest("hex"),
    status: "pending",
    attempts: 0,
    next_attempt_at: at,
    created_at: at,
    ...over,
  };
  const path = join(dir, `pr-12-round-${round}.outbox.json`);
  writeFileSync(path, JSON.stringify(job));
  return path;
}

const jobReads = (): string[] =>
  vi
    .mocked(readFileSync)
    .mock.calls.map((c) => String(c[0]))
    .filter((p) => p.endsWith(".outbox.json"));

const outbox = (): PostingOutbox =>
  new PostingOutbox({
    dir,
    repo: "org/repo",
    dryRun: false,
    botLogins: ["review[bot]"],
    now: () => new Date("2026-10-12T10:01:00Z"),
    adapter: { createReview, listReviewsFull },
    current: () => true,
    log: () => {},
  });

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "posting-outbox-idle-"));
  createReview.mockReset();
  listReviewsFull.mockReset();
  listReviewsFull.mockResolvedValue([]);
  createReview.mockResolvedValue({
    executed: true,
    response: { id: 7, commit_id: head, state: "COMMENTED" },
  });
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  vi.mocked(readFileSync).mockClear();
});

// MUTATION: drop the inert-file skip in tick (read every job file again) —
// the second idle tick reads all three files and this fails.
it("reads a job it will never process once, and again only once its bytes change", async () => {
  const done = jobFile(1, { status: "done" });
  const failed = jobFile(2, { status: "failed", last_error: "x" });
  const foreign = jobFile(3, { repo: "other/repo" });
  const o = outbox();
  await o.tick();
  expect(jobReads().sort()).toEqual([done, failed, foreign].sort());

  vi.mocked(readFileSync).mockClear();
  await o.tick();
  await o.tick();
  expect(jobReads()).toEqual([]);
  expect(createReview).not.toHaveBeenCalled();

  // A rewrite makes it a job to read, and to deliver, again.
  jobFile(1);
  await o.tick();
  expect(jobReads()).toContain(done);
  expect(createReview).toHaveBeenCalledTimes(1);
});
