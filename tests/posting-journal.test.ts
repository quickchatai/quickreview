// The TypeScript posting journal writes the receipt and outbox job
// files the verdict watcher, the outbox and the deferred retry read. Each
// scenario's files are pinned as snapshots (timestamps blanked, key order kept):
// they are the bytes scripts/posting-receipt.py wrote step for step until it was retired
// deleted it, so the readers keep reading what they always read.
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  JournalError,
  lockOwnerAlive,
  newestSnapshotQueuedAt,
  PostingJournal,
  payloadHash,
  type JobPayload,
  type ReviewEvent,
} from "../src/posting-journal.js";
import { readPostingJob } from "../src/posting-outbox.js";
import {
  postingMarker,
  readPostingReceipt,
  receiptMatchesVerdict,
  retrySoftenedApproval,
  roundPostingKey,
  type PostingReceipt,
} from "../src/posting-receipt.js";
import type { StandingMarkSnapshot } from "@quickchatai/pi-quickreview/src/standing-review.js";
import { decidedVerdictFromReceipt } from "../src/verdicts.js";
import { withheldApprovalNote } from "@quickchatai/pi-quickreview/src/cigate.js";

const PR = 12;
const ROUND = 2;
const HEAD = "b".repeat(40);
const KEY = roundPostingKey(PR, ROUND, HEAD);
const REPO = "org/repo";
const TIMES = [
  "created_at",
  "next_attempt_at",
  "prepared_at",
  "confirmed_at",
  "attempted_at",
  "deferred_at",
  "skipped_at",
];

let work: string;
let tsDir: string;
let journal: PostingJournal;
const receiptName = `pr-${PR}-round-${ROUND}.json`;
const jobName = `pr-${PR}-round-${ROUND}.outbox.json`;

beforeEach(() => {
  work = mkdtempSync(join(tmpdir(), "journal-"));
  tsDir = join(work, "ts");
  journal = new PostingJournal({ dir: tsDir, repo: REPO });
});
afterEach(() => rmSync(work, { recursive: true, force: true }));

/** A file as plain data, with its timestamps blanked. */
function load(dir: string, name: string): Record<string, unknown> | null {
  const p = join(dir, name);
  if (!existsSync(p)) return null;
  const v = JSON.parse(readFileSync(p, "utf8")) as Record<string, unknown>;
  for (const t of TIMES) if (t in v) v[t] = "<time>";
  return v;
}

function same(name: string): void {
  expect(JSON.stringify(load(tsDir, name), null, 1)).toMatchSnapshot(name);
}

const payload = (event: ReviewEvent = "REQUEST_CHANGES"): JobPayload => ({
  commit_id: HEAD,
  event,
  body: `the review body\n\n${postingMarker(KEY)}`,
  comments: [{ path: "a.py", line: 3, side: "RIGHT", body: "b" }] as unknown[],
});

function enqueue(event: ReviewEvent = "REQUEST_CHANGES", mode: "live" | "dryrun" = "live") {
  journal.enqueue({
    key: KEY,
    pr: PR,
    round: ROUND,
    head: HEAD,
    event,
    mode,
    payload: payload(event),
  });
}
function prepare(intended: ReviewEvent = "REQUEST_CHANGES") {
  journal.prepare({
    key: KEY,
    pr: PR,
    round: ROUND,
    head: HEAD,
    intended,
    payload: payload(intended),
  });
}

describe("the journal writes the receipt and job files the readers expect", () => {
  it("enqueue, prepare, confirm", () => {
    enqueue();
    same(jobName);
    prepare();
    same(receiptName);
    same(jobName);
    const response = { id: 501, commit_id: HEAD, state: "CHANGES_REQUESTED" };
    journal.confirm({
      key: KEY,
      pr: PR,
      round: ROUND,
      head: HEAD,
      intended: "REQUEST_CHANGES",
      payload: payload(),
      response,
    });
    same(receiptName);
    same(jobName);
    // and the daemon's own readers accept the result
    expect(readPostingReceipt(tsDir, PR, ROUND)).toMatchObject({ status: "confirmed" });
    expect(readPostingJob(join(tsDir, jobName))).toMatchObject({ status: "done" });
  });

  it("enqueue, prepare, dry-run", () => {
    enqueue("COMMENT", "dryrun");
    prepare("COMMENT");
    journal.dryrun({
      key: KEY,
      pr: PR,
      round: ROUND,
      head: HEAD,
      intended: "COMMENT",
      actual: "COMMENT",
      payload: payload("COMMENT"),
    });
    same(receiptName);
    same(jobName);
  });

  it("enqueue, prepare, defer", () => {
    enqueue();
    prepare();
    const reason = "GitHub answered 502; marker read: none";
    journal.defer({
      key: KEY,
      pr: PR,
      round: ROUND,
      head: HEAD,
      intended: "REQUEST_CHANGES",
      payload: payload(),
      reason,
    });
    same(receiptName);
    same(jobName);
    const job = readPostingJob(join(tsDir, jobName))!;
    expect(job.deferred_at).toBeTruthy();
    expect(readPostingReceipt(tsDir, PR, ROUND)).toMatchObject({ status: "deferred" });
  });

  // A read the post depended on failed before any attempt: the queued job is
  // handed to the deferred retry with no `prepared` receipt ever written.
  // MUTATION: write status "prepared" in deferUnattempted — this fails.
  it("enqueue, deferUnattempted: a deferred receipt over the queued job, nothing attempted", () => {
    enqueue("APPROVE");
    const defer = () =>
      journal.deferUnattempted({
        key: KEY,
        pr: PR,
        round: ROUND,
        head: HEAD,
        intended: "APPROVE",
        payload: payload("APPROVE"),
        reason: "ci-unreadable: GitHub answered 502",
      });
    defer();
    const job = readPostingJob(join(tsDir, jobName))!;
    expect(job).toMatchObject({
      status: "pending",
      last_error: "ci-unreadable: GitHub answered 502",
    });
    expect(job.deferred_at).toBeTruthy();
    expect(job.attempted_at).toBeUndefined();
    const receipt = readPostingReceipt(tsDir, PR, ROUND) as PostingReceipt;
    expect(receipt).toMatchObject({
      status: "deferred",
      intended_event: "APPROVE",
      actual_event: "APPROVE",
      payload_sha256: job.payload_sha256,
      defer_reason: "ci-unreadable: GitHub answered 502",
    });
    expect(receipt.deferred_at).toBe(job.deferred_at);
    defer(); // the same deferral, replayed
    // The session asking again is told it is deferred; a withdraw is refused.
    expect(journal.check(PR, ROUND, KEY)).toBe("deferred");
    expect(() => journal.withdraw(PR, ROUND, KEY)).toThrow(JournalError);
  });

  // The ordinary delivery's held attempts are not the deferred retry's: the
  // retry counts its own against its ledger.
  // MUTATION: drop `delete queued.unposted_attempts` from defer — this fails.
  it.each(["defer", "deferUnattempted"] as const)(
    "%s starts the unposted-attempt count afresh",
    (how) => {
      enqueue();
      const path = join(tsDir, jobName);
      writeFileSync(
        path,
        JSON.stringify({
          ...JSON.parse(readFileSync(path, "utf8")),
          attempts: 2,
          unposted_attempts: 2,
        }),
      );
      const o = {
        key: KEY,
        pr: PR,
        round: ROUND,
        head: HEAD,
        intended: "REQUEST_CHANGES" as const,
        payload: payload(),
        reason: "GitHub answered 502",
      };
      if (how === "defer") {
        prepare();
        journal.defer(o);
      } else journal.deferUnattempted(o);
      expect(readPostingJob(path)!.unposted_attempts).toBeUndefined();
    },
  );

  // A handoff GitHub answered with a wait (a rate limit's Retry-After) keeps
  // that wait on the job: the deferred retry's schedule reads `not_before`,
  // so its first attempt never calls GitHub inside the wait.
  // MUTATION: drop the not_before the deferral writes — this fails.
  it.each(["defer", "deferUnattempted"] as const)(
    "%s keeps GitHub's requested wait on the job",
    (how) => {
      const t = new Date("2026-10-14T10:00:00.000Z");
      journal = new PostingJournal({ dir: tsDir, repo: REPO, now: () => t });
      enqueue();
      const o = {
        key: KEY,
        pr: PR,
        round: ROUND,
        head: HEAD,
        intended: "REQUEST_CHANGES" as const,
        payload: payload(),
        reason: "GitHub answered 429",
        retryAfterMs: 90_000,
      };
      if (how === "defer") {
        prepare();
        journal.defer(o);
      } else journal.deferUnattempted(o);
      const job = readPostingJob(join(tsDir, jobName))!;
      expect(job).toMatchObject({
        status: "pending",
        deferred_at: "2026-10-14T10:00:00.000Z",
        not_before: "2026-10-14T10:01:30.000Z",
        next_attempt_at: "2026-10-14T10:01:30.000Z",
      });
    },
  );

  it("deferUnattempted never writes over an attempted receipt, and needs the queued job", () => {
    const defer = () =>
      journal.deferUnattempted({
        key: KEY,
        pr: PR,
        round: ROUND,
        head: HEAD,
        intended: "REQUEST_CHANGES",
        payload: payload(),
        reason: "pr-unreadable",
      });
    expect(defer).toThrow(/no delivery snapshot/);
    enqueue();
    prepare();
    expect(defer).toThrow(/refusing to defer over a prepared receipt/);
    expect(readPostingReceipt(tsDir, PR, ROUND)?.status).toBe("prepared");
  });

  it("enqueue, withdraw: the job is set aside and nothing else is written", () => {
    enqueue("APPROVE");
    journal.withdraw(PR, ROUND, KEY);
    expect(existsSync(join(tsDir, jobName))).toBe(false);
    expect(readdirSync(tsDir).filter((f) => f.startsWith(`${jobName}.withdrawn-`))).toHaveLength(1);
    // never over a receipt
    enqueue("COMMENT");
    prepare("COMMENT");
    expect(() => journal.withdraw(PR, ROUND, KEY)).toThrow(JournalError);
  });

  // MUTATION: drop the withdrawn snapshots from newestSnapshotQueuedAt's scan —
  // the withdrawn snapshot's newer time is missed; this fails.
  it("newestSnapshotQueuedAt: the newest snapshot queued for the key, a withdrawn one included", () => {
    expect(newestSnapshotQueuedAt(tsDir, PR, ROUND, KEY)).toBeUndefined(); // no dir yet
    const at = (iso: string) =>
      new PostingJournal({ dir: tsDir, repo: REPO, now: () => new Date(iso) });
    const queue = (j: PostingJournal) =>
      j.enqueue({
        key: KEY,
        pr: PR,
        round: ROUND,
        head: HEAD,
        event: "APPROVE",
        mode: "live",
        payload: payload("APPROVE"),
      });
    queue(at("2026-11-04T10:00:00.000Z"));
    expect(newestSnapshotQueuedAt(tsDir, PR, ROUND, KEY)).toBe("2026-11-04T10:00:00.000Z");
    at("2026-11-04T10:05:00.000Z").withdraw(PR, ROUND, KEY);
    // Only the withdrawn snapshot remains: its queue time is still the answer.
    expect(newestSnapshotQueuedAt(tsDir, PR, ROUND, KEY)).toBe("2026-11-04T10:00:00.000Z");
    queue(at("2026-11-04T10:10:00.000Z"));
    at("2026-11-04T10:12:00.000Z").withdraw(PR, ROUND, KEY);
    expect(newestSnapshotQueuedAt(tsDir, PR, ROUND, KEY)).toBe("2026-11-04T10:10:00.000Z");
    // Another key, another round: nothing of theirs.
    expect(
      newestSnapshotQueuedAt(tsDir, PR, ROUND, roundPostingKey(PR, ROUND, "c".repeat(40))),
    ).toBeUndefined();
    expect(newestSnapshotQueuedAt(tsDir, PR, ROUND + 1, KEY)).toBeUndefined();
  });

  it("skip", () => {
    const mark = {
      head_sha: HEAD,
      reviewed_at: "2026-10-18T10:00:00.000Z",
      verdict: "REQUEST_CHANGES",
      posted_event: "REQUEST_CHANGES",
      round_no: 1,
      last_author_reply_at: null,
    };
    expect(
      journal.skip({
        key: KEY,
        pr: PR,
        round: ROUND,
        head: HEAD,
        intended: "REQUEST_CHANGES",
        mode: "live",
        mark,
      }),
    ).toBe(true);
    same(receiptName);
    expect(readPostingReceipt(tsDir, PR, ROUND)).toMatchObject({ status: "skipped" });
  });

  it("skip refuses a mark that would not have justified the refusal, and never overwrites an attempt", () => {
    const ok: StandingMarkSnapshot = {
      head_sha: HEAD,
      reviewed_at: "2026-10-18T10:00:00.000Z",
      verdict: "REQUEST_CHANGES",
      posted_event: null,
      round_no: null,
      last_author_reply_at: null,
    };
    const skip = (mark: StandingMarkSnapshot) =>
      journal.skip({
        key: KEY,
        pr: PR,
        round: ROUND,
        head: HEAD,
        intended: "COMMENT",
        mode: "live",
        mark,
      });
    expect(skip({ ...ok, last_author_reply_at: "2026-10-18T10:00:00.000Z" })).toBe(false);
    expect(skip({ ...ok, verdict: "NEEDS_HUMAN" })).toBe(false);
    expect(skip({ ...ok, head_sha: "c".repeat(40) })).toBe(false);
    expect(existsSync(join(tsDir, receiptName))).toBe(false);
    enqueue("COMMENT");
    prepare("COMMENT");
    expect(() => skip(ok)).toThrow(/attempted post/);
  });

  it("hashes the receipt and the job alike, so the job reader accepts the receipt's twin", () => {
    enqueue();
    prepare();
    const r = readPostingReceipt(tsDir, PR, ROUND) as PostingReceipt;
    expect(r.payload_sha256).toBe(payloadHash(payload()));
    expect(readPostingJob(join(tsDir, jobName))!.payload_sha256).toBe(r.payload_sha256);
  });

  it("refuses a changed queued input and a foreign key", () => {
    enqueue();
    expect(() =>
      journal.enqueue({
        key: KEY,
        pr: PR,
        round: ROUND,
        head: HEAD,
        event: "REQUEST_CHANGES",
        mode: "live",
        payload: { ...payload(), body: "changed" },
      }),
    ).toThrow(/refusing to change queued review input/);
    expect(() =>
      journal.prepare({
        key: roundPostingKey(PR, ROUND, "c".repeat(40)),
        pr: PR,
        round: ROUND,
        head: "c".repeat(40),
        intended: "COMMENT",
        payload: payload("COMMENT"),
      }),
    ).not.toThrow();
    expect(journal.check(PR, ROUND, KEY)).toBe("mismatch");
  });

  it("confirm marks an APPROVE that GitHub holds as a COMMENT with the withheld-approval provenance", () => {
    enqueue("APPROVE");
    prepare("APPROVE");
    journal.confirm({
      key: KEY,
      pr: PR,
      round: ROUND,
      head: HEAD,
      intended: "APPROVE",
      payload: payload("APPROVE"),
      response: { id: 77, commit_id: HEAD, state: "COMMENTED" },
    });
    const receipt = readPostingReceipt(tsDir, PR, ROUND) as PostingReceipt;
    expect(receipt).toMatchObject({ actual_event: "COMMENT", delivered_by: "daemon_retry" });
    expect(retrySoftenedApproval(receipt)).toBe(true);
  });

  it("person mode: an APPROVE posted as a COMMENT is the rule, not a withheld approval", () => {
    // `[github] auth = "user"` posts every review as a COMMENT. The receipt
    // says so (person_mode), keeps what was decided (intended_event), and must
    // NOT read as guard 4's withheld approval — that would re-queue the PR on
    // every green CI, forever.
    journal = new PostingJournal({ dir: tsDir, repo: REPO, personMode: true });
    enqueue("APPROVE");
    prepare("APPROVE");
    journal.confirm({
      key: KEY,
      pr: PR,
      round: ROUND,
      head: HEAD,
      intended: "APPROVE",
      payload: payload("APPROVE"),
      response: { id: 79, commit_id: HEAD, state: "COMMENTED" },
    });
    const receipt = readPostingReceipt(tsDir, PR, ROUND) as PostingReceipt;
    expect(receipt).toMatchObject({
      intended_event: "APPROVE",
      actual_event: "COMMENT",
      person_mode: true,
    });
    expect(receipt.delivered_by).toBeUndefined();
    expect(retrySoftenedApproval(receipt)).toBe(false);
    expect(decidedVerdictFromReceipt(receipt)).toEqual({ verdict: "APPROVE" });
    const verdict = {
      pr: PR,
      round_no: ROUND,
      head_sha: HEAD,
      finished_at: "2026-10-24T10:00:00Z",
    };
    expect(receiptMatchesVerdict(receipt, { ...verdict, verdict: "APPROVE" })).toBe(true);
    expect(receiptMatchesVerdict(receipt, { ...verdict, verdict: "REQUEST_CHANGES" })).toBe(false);
    // the same receipt without person mode is the withheld shape it always was
    const { person_mode: _p, ...app } = receipt;
    expect(receiptMatchesVerdict({ ...app }, { ...verdict, verdict: "APPROVE" })).toBe(false);
  });

  // Guard 4 runs before the person-mode step: on red CI it withholds the
  // approval itself, and the posted review carries its note. That COMMENT is
  // a withheld approval in person mode too, or the green-CI retry is lost.
  // MUTATION: never mark a person-mode receipt approval_withheld in confirm — this fails.
  it("person mode: an APPROVE guard 4 withheld (its note in the posted review) reads as withheld", () => {
    journal = new PostingJournal({ dir: tsDir, repo: REPO, personMode: true });
    enqueue("APPROVE");
    prepare("APPROVE");
    journal.confirm({
      key: KEY,
      pr: PR,
      round: ROUND,
      head: HEAD,
      intended: "APPROVE",
      payload: payload("APPROVE"),
      response: {
        id: 81,
        commit_id: HEAD,
        state: "COMMENTED",
        body: `${payload("APPROVE").body}\n\n${withheldApprovalNote("red", HEAD)}`,
      },
    });
    const receipt = readPostingReceipt(tsDir, PR, ROUND) as PostingReceipt;
    expect(receipt).toMatchObject({ person_mode: true, approval_withheld: true });
    expect(retrySoftenedApproval(receipt)).toBe(true);
    expect(decidedVerdictFromReceipt(receipt)).toEqual({
      verdict: "APPROVE",
      approval_withheld: true,
    });
    const verdict = {
      pr: PR,
      round_no: ROUND,
      head_sha: HEAD,
      finished_at: "2026-10-24T10:00:00Z",
    };
    expect(receiptMatchesVerdict(receipt, { ...verdict, verdict: "APPROVE" })).toBe(true);
    expect(
      receiptMatchesVerdict(receipt, { ...verdict, verdict: "APPROVE", approval_withheld: true }),
    ).toBe(true);
    expect(receiptMatchesVerdict(receipt, { ...verdict, verdict: "REQUEST_CHANGES" })).toBe(false);
  });

  it("person mode: a REQUEST_CHANGES posted as a COMMENT still settles as REQUEST_CHANGES", () => {
    journal = new PostingJournal({ dir: tsDir, repo: REPO, personMode: true });
    enqueue("REQUEST_CHANGES");
    prepare("REQUEST_CHANGES");
    journal.confirm({
      key: KEY,
      pr: PR,
      round: ROUND,
      head: HEAD,
      intended: "REQUEST_CHANGES",
      payload: payload("REQUEST_CHANGES"),
      response: { id: 80, commit_id: HEAD, state: "COMMENTED" },
    });
    const receipt = readPostingReceipt(tsDir, PR, ROUND) as PostingReceipt;
    expect(receipt.person_mode).toBe(true);
    expect(decidedVerdictFromReceipt(receipt)).toEqual({ verdict: "REQUEST_CHANGES" });
    const verdict = {
      pr: PR,
      round_no: ROUND,
      head_sha: HEAD,
      finished_at: "2026-10-24T10:00:00Z",
    };
    expect(receiptMatchesVerdict(receipt, { ...verdict, verdict: "REQUEST_CHANGES" })).toBe(true);
    expect(receiptMatchesVerdict(receipt, { ...verdict, verdict: "APPROVE" })).toBe(false);
    // a reconciled (marker-synthesised) person-mode COMMENT matches any verdict
    expect(
      receiptMatchesVerdict(
        { ...receipt, intended_event: "COMMENT", reconciled: true },
        { ...verdict, verdict: "APPROVE" },
      ),
    ).toBe(true);
  });

  it("confirm leaves an APPROVE that landed as an APPROVE without that provenance", () => {
    enqueue("APPROVE");
    prepare("APPROVE");
    journal.confirm({
      key: KEY,
      pr: PR,
      round: ROUND,
      head: HEAD,
      intended: "APPROVE",
      payload: payload("APPROVE"),
      response: { id: 78, commit_id: HEAD, state: "APPROVED" },
    });
    expect(readPostingReceipt(tsDir, PR, ROUND)).not.toHaveProperty("delivered_by");
  });

  it("confirm refuses a response that contradicts the attempt", () => {
    prepare();
    const base = {
      key: KEY,
      pr: PR,
      round: ROUND,
      head: HEAD,
      intended: "REQUEST_CHANGES" as const,
      payload: payload(),
    };
    expect(() =>
      journal.confirm({
        ...base,
        response: { id: 1, commit_id: "c".repeat(40), state: "CHANGES_REQUESTED" },
      }),
    ).toThrow(JournalError);
    expect(() =>
      journal.confirm({ ...base, response: { id: 1, commit_id: HEAD, state: "APPROVED" } }),
    ).toThrow(JournalError);
    expect(() =>
      journal.confirm({ ...base, response: { commit_id: HEAD, state: "COMMENTED" } }),
    ).toThrow(JournalError);
    expect(journal.check(PR, ROUND, KEY)).toBe("prepared");
  });
});

describe("the posting lock", () => {
  it("is held by one attempt at a time and released afterwards", async () => {
    let inner: Promise<unknown> | undefined;
    await journal.locked(PR, ROUND, KEY, async () => {
      inner = journal.locked(PR, ROUND, KEY, async () => 1);
      await expect(inner).rejects.toThrow(/another posting attempt owns/);
    });
    expect(await journal.locked(PR, ROUND, KEY, async () => "free")).toBe("free");
    expect(existsSync(join(tsDir, `${receiptName}.lock`))).toBe(false);
  });

  it("takes over a reclaim mutex a dead reclaimer left behind", async () => {
    const lock = join(tsDir, `${receiptName}.lock`);
    mkdirSync(lock, { recursive: true });
    mkdirSync(`${lock}.reclaim`);
    const old = new Date(Date.now() - 3_600_000);
    for (const d of [lock, `${lock}.reclaim`]) utimesSync(d, old, old);
    expect(await journal.locked(PR, ROUND, KEY, async () => "taken")).toBe("taken");
    expect(existsSync(`${lock}.reclaim`)).toBe(false);
  });

  it("leaves a fresh reclaim mutex alone", async () => {
    const lock = join(tsDir, `${receiptName}.lock`);
    mkdirSync(lock, { recursive: true });
    mkdirSync(`${lock}.reclaim`);
    const old = new Date(Date.now() - 3_600_000);
    utimesSync(lock, old, old);
    await expect(journal.locked(PR, ROUND, KEY, async () => 1)).rejects.toThrow(
      /another posting attempt owns/,
    );
  });

  // Where procfs cannot be read (a host with no /proc) every owner record is
  // pid-only and procfs says nothing about any pid: a quiet lock is taken
  // over only once signal 0 says its pid is gone.
  // MUTATION: treat an unreadable procfs as a dead owner again
  // (`live !== undefined` for a pid-only record) — the live owner's quiet
  // lock is taken and this fails.
  it("without procfs, reclaims a quiet lock only once its owner's pid is gone", async () => {
    const asked: number[] = [];
    const errno = (code: string) => Object.assign(new Error(`kill: ${code}`), { code });
    const noProc = new PostingJournal({
      dir: tsDir,
      repo: REPO,
      ownerProbe: {
        record: () => undefined,
        signal: (pid) => {
          asked.push(pid);
          if (pid === 4242) throw errno("ESRCH");
          if (pid === 4343) throw errno("EPERM"); // another user's live process
        },
      },
    });
    const lock = join(tsDir, `${receiptName}.lock`);
    mkdirSync(lock, { recursive: true });
    const old = new Date(Date.now() - 3_600_000);
    const ownedBy = (record: string): void => {
      writeFileSync(join(lock, "pid"), record);
      utimesSync(lock, old, old);
    };
    for (const live of ["777", "4343", `777 12345 ${"a".repeat(36)}`]) {
      ownedBy(live);
      await expect(
        noProc.locked(PR, ROUND, KEY, async () => 1),
        live,
      ).rejects.toThrow(/another posting attempt owns/);
    }
    expect(asked).toEqual([777, 4343, 777]);
    ownedBy("4242");
    expect(await noProc.locked(PR, ROUND, KEY, async () => "taken")).toBe("taken");
    expect(existsSync(lock)).toBe(false);
  });

  // The one owner rule both the journal's and the outbox's lock reclaim read.
  // MUTATION: return `live === recorded` for a full record whether or not
  // procfs could read it — the full record without procfs reads dead and
  // this fails.
  it("lockOwnerAlive: dead only once established, never for want of procfs", () => {
    const boot = "b".repeat(36);
    const probe = (procfs: Record<number, string>, gone: number[]) => ({
      record: (pid: number) => procfs[pid],
      signal: (pid: number) => {
        if (gone.includes(pid))
          throw Object.assign(new Error("kill: ESRCH"), { code: "ESRCH" as const });
      },
    });
    // procfs readable: the full record decides, a reused pid is dead
    const proc = probe({ 10: `10 500 ${boot}` }, []);
    expect(lockOwnerAlive(`10 500 ${boot}`, proc)).toBe(true);
    expect(lockOwnerAlive(`10 499 ${boot}`, proc)).toBe(false);
    // no procfs: signal 0 decides, for a full record and a pid-only one
    const none = probe({}, [11]);
    expect(lockOwnerAlive(`10 500 ${boot}`, none)).toBe(true);
    expect(lockOwnerAlive("10", none)).toBe(true);
    expect(lockOwnerAlive(`11 500 ${boot}`, none)).toBe(false);
    expect(lockOwnerAlive("11", none)).toBe(false);
    // no usable pid names no owner
    expect(lockOwnerAlive("", none)).toBe(false);
    expect(lockOwnerAlive("garbage", none)).toBe(false);
  });

  it("is released when the attempt throws", async () => {
    await expect(
      journal.locked(PR, ROUND, KEY, async () => {
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    expect(await journal.locked(PR, ROUND, KEY, async () => 2)).toBe(2);
  });
});
