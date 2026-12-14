import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import Database from "better-sqlite3";
import { chmodSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  StateStore,
  buildStatusSnapshot,
  roundUsage,
  spendIsUnknown,
  writeStatusJson,
  type OpenReviewFailureInput,
  type RoundRow,
  type StatusSnapshot,
} from "../src/state.js";
import { routeChangeText, type RouteReport } from "../src/ipc/routereport.js";
import { maybeWriteModelRouteAlert, type ModelRouteAlertMemory } from "../src/tui/alerts.js";
import { desktopPopups, pullInboxAlerts, wireWakePath } from "./helpers/inbox-alerts.js";
import { HEAVY_TIMEOUT_MS } from "./helpers/suite-timeouts.js";

const T0 = new Date("2026-08-13T09:00:00.000Z");
let clock = T0;
const now = () => clock;

let store: StateStore;

beforeEach(() => {
  clock = T0;
  store = new StateStore(":memory:", now);
});
afterEach(() => {
  store.close();
});

const prRow = (number: number, over: Partial<Parameters<StateStore["upsertPr"]>[0]> = {}) => ({
  number,
  state: "tracked" as const,
  head_sha: "abc1234567",
  title: `PR ${number}`,
  author: "alice",
  trigger_ts: null,
  stale_recheck: 0,
  migration_gate: 0,
  ...over,
});

describe("pr_state", () => {
  it("inserts, updates in place, and stamps updated_at", { timeout: HEAVY_TIMEOUT_MS }, () => {
    store.upsertPr(prRow(10));
    expect(store.getPr(10)).toMatchObject({
      number: 10,
      state: "tracked",
      title: "PR 10",
      updated_at: T0.toISOString(),
    });

    clock = new Date(T0.getTime() + 60_000);
    store.upsertPr(prRow(10, { state: "queued", head_sha: "def", title: "renamed" }));

    const row = store.getPr(10)!;
    expect(row).toMatchObject({ state: "queued", head_sha: "def", title: "renamed" });
    expect(row.updated_at).toBe(clock.toISOString());
    expect(store.allPrs()).toHaveLength(1);
  });

  it("orders allPrs by number and returns undefined for unknown PRs", () => {
    store.upsertPr(prRow(30));
    store.upsertPr(prRow(4));
    expect(store.allPrs().map((p) => p.number)).toEqual([4, 30]);
    expect(store.getPr(999)).toBeUndefined();
  });

  it("setPrState transitions an existing row", () => {
    store.upsertPr(prRow(10));
    store.setPrState(10, "awaiting_author");
    expect(store.getPr(10)!.state).toBe("awaiting_author");
  });
});

describe("rounds", () => {
  it("numbers rounds per PR and computes the deadline from the cap", () => {
    const a = store.startRound(7, "initial", ["pass-baseline", "pass-ui"], 45);
    const b = store.startRound(7, "reply", ["pass-baseline"], 45);
    const other = store.startRound(8, "initial", [], 45);

    const rows = store.runningRounds();
    expect(rows).toHaveLength(3);
    const r1 = rows.find((r) => r.id === a)!;
    expect(r1).toMatchObject({
      pr: 7,
      round_no: 1,
      round_type: "initial",
      lenses: "pass-baseline,pass-ui",
      status: "running",
    });
    expect(rows.find((r) => r.id === b)!.round_no).toBe(2);
    expect(rows.find((r) => r.id === other)!.round_no).toBe(1);
    expect(Date.parse(r1.deadline_at) - Date.parse(r1.started_at)).toBe(45 * 60_000);
  });

  // Which tier held the veto, so a later audit can attribute kills.
  it("records the validator's tier at start, and lets a late stamp fill it in", () => {
    const id = store.startRound(7, "initial", ["pass-baseline"], 45, { validate_tier: "deep" });
    expect(store.roundsFor(7)[0]!.validate_tier).toBe("deep");

    const bare = store.startRound(8, "initial", [], 45);
    expect(store.roundsFor(8)[0]!.validate_tier).toBeNull();
    store.setRoundMeta(bare, { validate_tier: "standard" });
    expect(store.roundsFor(8)[0]!.validate_tier).toBe("standard");
    expect(id).not.toBe(bare);
  });

  it("finishRound records verdict, spend and wall-clock duration", () => {
    const id = store.startRound(7, "initial", [], 45);
    clock = new Date(T0.getTime() + 12 * 60_000 + 30_000);
    store.finishRound(id, "REQUEST_CHANGES", 1.25, "Short round summary for the TUI.");

    const row = store.db.prepare("SELECT * FROM rounds WHERE id = ?").get(id) as any;
    expect(row).toMatchObject({
      verdict: "REQUEST_CHANGES",
      est_usd: 1.25,
      status: "done",
      summary: "Short round summary for the TUI.",
    });
    expect(row.duration_s).toBe(750);
    expect(row.finished_at).toBe(clock.toISOString());
    expect(store.runningRounds()).toHaveLength(0);
  });

  it("marks overdue rounds and sums spend", () => {
    const a = store.startRound(7, "initial", [], 45);
    const b = store.startRound(8, "initial", [], 45);
    store.finishRound(a, "APPROVE", 0.5);
    store.finishRound(b, "APPROVE", 0.25);
    expect(store.totalSpend()).toBeCloseTo(0.75, 6);

    const c = store.startRound(9, "initial", [], 45);
    store.markRoundOverdue(c);
    expect(store.runningRounds()).toHaveLength(0);
    expect(store.totalSpend()).toBeCloseTo(0.75, 6); // an overdue round adds no spend
  });

  it("recordRoundUsage stores measured tokens and estimate (nullable, overwritable)", () => {
    const id = store.startRound(7, "initial", [], 45);
    expect(store.roundsFor(7)[0]).toMatchObject({
      tokens_in: null,
      tokens_out: null,
      est_usd: null,
    });

    store.recordRoundUsage(id, { tokens_in: 120_000, tokens_out: 8_000, est_usd: null });
    expect(store.roundsFor(7)[0]).toMatchObject({
      tokens_in: 120_000,
      tokens_out: 8_000,
      est_usd: null,
    });

    store.recordRoundUsage(id, {
      tokens_in: 130_000,
      tokens_out: 9_000,
      tokens_cache_read: 400_000,
      est_usd: 0.42,
    });
    expect(store.roundsFor(7)[0]).toMatchObject({
      tokens_in: 130_000,
      tokens_out: 9_000,
      tokens_cache_read: 400_000,
      est_usd: 0.42,
    });
  });

  it("recordCommandUsage keeps a worker's figure per command; a closed report is final", () => {
    store.upsertPr(prRow(7, { state: "reviewing", head_sha: "h" }));
    const round = store.startRound(7, "initial", [], 45);
    store.createSessionCommand({
      id: "cmd-u",
      pr: 7,
      session: "pr-7",
      kind: "round",
      round_no: 1,
      payload_sha256: "a".repeat(64),
      payload_path: "/p.md",
      inject_path: "/i.md",
      next_check_at: T0.toISOString(),
    });
    expect(store.workerReportedUsd(round)).toBeNull(); // never claimed: nothing reported
    store.claimSessionCommand("cmd-u", "w", T0.toISOString());
    expect(store.workerReportedUsd(round)).toBeNull(); // claimed, not closed
    expect(store.recordCommandUsage("cmd-u", { est_usd: 0.2, lens_usd: 0.1, final: false })).toBe(
      true,
    );
    expect(store.workerReportedUsd(round)).toBeNull();
    store.recordCommandUsage("cmd-u", { est_usd: 0.7, lens_usd: 0.3, final: true });
    expect(store.getSessionCommand("cmd-u")).toMatchObject({
      est_usd: 0.7,
      lens_usd: 0.3,
      usage_final: 1,
    });
    expect(store.workerReportedUsd(round)).toBeCloseTo(0.7, 9);
    // A late partial cannot reopen it.
    expect(store.recordCommandUsage("cmd-u", { est_usd: 0.1, lens_usd: 0, final: false })).toBe(
      false,
    );
    expect(store.workerReportedUsd(round)).toBeCloseTo(0.7, 9);
  });

  it("a closing report re-states est_usd of an already-measured round only", () => {
    store.upsertPr(prRow(7, { state: "reviewing", head_sha: "h" }));
    const round = store.startRound(7, "initial", [], 45);
    store.createSessionCommand({
      id: "cmd-r",
      pr: 7,
      session: "pr-7",
      kind: "round",
      round_no: 1,
      payload_sha256: "a".repeat(64),
      payload_path: "/p.md",
      inject_path: "/i.md",
      next_check_at: T0.toISOString(),
    });
    store.claimSessionCommand("cmd-r", "w", T0.toISOString());
    const est = (): number | null =>
      (store.db.prepare("SELECT est_usd FROM rounds WHERE id = ?").get(round) as any).est_usd;
    // Not measured yet: the measurement will read the report, nothing is written now.
    store.recordCommandUsage("cmd-r", { est_usd: 0.9, lens_usd: 0, final: true });
    expect(est()).toBeNull();
    // Measured from the transcripts, then a re-run: the report is no longer a closed
    // single-worker one for the round, so the transcript figure stands.
    store.db.prepare("UPDATE session_commands SET usage_final = 0, redeliveries = 1").run();
    store.recordRoundUsage(round, { tokens_in: 10, tokens_out: 1, est_usd: 0.5 });
    store.recordCommandUsage("cmd-r", { est_usd: 0.9, lens_usd: 0, final: true });
    expect(est()).toBe(0.5);
    // A single-worker closed report on a measured round replaces the figure.
    store.db.prepare("UPDATE session_commands SET usage_final = 0, redeliveries = 0").run();
    store.recordCommandUsage("cmd-r", { est_usd: 0.9, lens_usd: 0, final: true });
    expect(est()).toBeCloseTo(0.9, 9);
  });

  it("totalSpend sums est_usd — the ONE spend field; measurement supersedes the finish figure", () => {
    const a = store.startRound(7, "initial", [], 45);
    const b = store.startRound(8, "initial", [], 45);
    store.finishRound(a, "APPROVE", 1.25); // finish-time estimate only
    store.finishRound(b, "APPROVE", 1.25); // estimate superseded by measurement
    store.recordRoundUsage(b, { tokens_in: 1000, tokens_out: 100, est_usd: 0.1 });
    expect(store.totalSpend()).toBeCloseTo(1.25 + 0.1, 6);
  });

  // Fence 7: unknown spend is never zero. A round with tokens and no price
  // (pi stamps a model it has no price for at 0, and the round's est_usd is
  // then NULL; an older row's transcripts carried no cost at all) adds
  // nothing to the sum and is counted beside it.
  // MUTATION: restore `r.est_usd ?? 0` without the count in roundUsage (drop
  // `unknown_spend_rounds`) - this fails.
  it("a round with tokens and no price is counted as unknown spend, never as $0 in the sum", () => {
    const priced = store.startRound(7, "initial", [], 45);
    const unpriced = store.startRound(8, "initial", [], 45);
    const older = store.startRound(9, "initial", [], 45);
    const unmeasured = store.startRound(10, "initial", [], 45);
    store.recordRoundUsage(priced, { tokens_in: 1000, tokens_out: 100, est_usd: 0.4 });
    store.recordRoundUsage(unpriced, { tokens_in: 5000, tokens_out: 500, est_usd: null });
    store.recordRoundUsage(older, { tokens_in: 0, tokens_out: 70, est_usd: null });
    const rows = [priced, unpriced, older, unmeasured].map(
      (id) => store.db.prepare("SELECT * FROM rounds WHERE id = ?").get(id) as RoundRow,
    );
    expect(rows.map(spendIsUnknown)).toEqual([false, true, true, false]);
    const usage = roundUsage(rows);
    expect(usage.spend_usd).toBeCloseTo(0.4, 9);
    expect(usage.unknown_spend_rounds).toBe(2);
    // The all-time pair agrees with the per-row rule.
    expect(store.totalSpend()).toBeCloseTo(0.4, 9);
    expect(store.totalUnknownSpendRounds()).toBe(2);
    // A round never measured (no tokens recorded) is not claimed either way.
    expect(roundUsage([rows[3]!])).toMatchObject({ spend_usd: 0, unknown_spend_rounds: 0 });
    // A recorded price, even one of 0, is a price: only NULL is unknown.
    expect(spendIsUnknown({ est_usd: 0, tokens_in: 10, tokens_out: 1 })).toBe(false);
  });

  // Cache reads are measured tokens too: a round whose every recorded token
  // was a cache read, with no price, spent something nobody priced. It read
  // as never measured and dropped out of the count beside the sum.
  // MUTATION: drop tokens_cache_read from spendIsUnknown (or from the SQL in
  // totalUnknownSpendRounds) — this fails.
  it("a round with only cache-read tokens and no price is unknown spend, not unmeasured", () => {
    const cached = store.startRound(7, "initial", [], 45);
    const unmeasured = store.startRound(8, "initial", [], 45);
    store.recordRoundUsage(cached, {
      tokens_in: 0,
      tokens_out: 0,
      tokens_cache_read: 40_000,
      est_usd: null,
    });
    const rows = [cached, unmeasured].map(
      (id) => store.db.prepare("SELECT * FROM rounds WHERE id = ?").get(id) as RoundRow,
    );
    expect(rows.map(spendIsUnknown)).toEqual([true, false]);
    expect(roundUsage(rows).unknown_spend_rounds).toBe(1);
    expect(store.totalUnknownSpendRounds()).toBe(1);
  });

  it("the snapshot carries each sum's unknown-round count beside it", () => {
    const a = store.startRound(7, "initial", [], 45);
    const b = store.startRound(8, "initial", [], 45);
    store.recordRoundUsage(a, { tokens_in: 1000, tokens_out: 100, est_usd: 0.4 });
    store.recordRoundUsage(b, { tokens_in: 5000, tokens_out: 500, est_usd: null });
    const snap = buildStatusSnapshot(store, true, undefined, now);
    expect(snap.total_spend_usd).toBeCloseTo(0.4, 9);
    expect(snap.total_unknown_spend_rounds).toBe(1);
    expect(snap.today_unknown_spend_rounds).toBe(1);
    expect(snap.month_unknown_spend_rounds).toBe(1);
  });

  // Executed-pass telemetry, stored beside (never instead of) the plan.
  it("records executed passes per round, distinct from planned lenses; null/unparseable read as unknown", () => {
    const id = store.startRound(7, "initial", ["pass-baseline", "pass-validate"], 45);
    expect(store.executedPasses(id)).toBeNull(); // unknown until the verdict reports

    store.recordExecutedPasses(id, [{ name: "pass-baseline", tier: "standard", findings: 2 }]);
    expect(store.executedPasses(id)).toEqual([
      { name: "pass-baseline", tier: "standard", findings: 2 },
    ]);
    expect(store.roundsFor(7)[0]!.lenses).toBe("pass-baseline,pass-validate"); // the plan is untouched

    store.recordExecutedPasses(id, []); // a solo round: [] ≠ unknown
    expect(store.executedPasses(id)).toEqual([]);

    store.db.prepare("UPDATE rounds SET executed_passes = ? WHERE id = ?").run("{not json", id);
    expect(store.executedPasses(id)).toBeNull(); // unparseable degrades to unknown
  });

  it("migrates a pre-telemetry store in place (executed_passes ALTER is additive and idempotent)", () => {
    const dir = mkdtempSync(join(tmpdir(), "qcr-state-"));
    try {
      const path = join(dir, "state.db");
      const first = new StateStore(path, now);
      const id = first.startRound(7, "initial", ["pass-baseline"], 45);
      first.close();
      const second = new StateStore(path, now); // boots on an existing DB, re-running ALTERs
      expect(second.executedPasses(id)).toBeNull();
      second.recordExecutedPasses(id, [{ name: "pass-baseline" }]);
      expect(second.executedPasses(id)).toEqual([{ name: "pass-baseline" }]);
      second.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("migrates a pre-usage store in place (idempotent ALTERs)", () => {
    const dir = mkdtempSync(join(tmpdir(), "qcr-state-"));
    try {
      const path = join(dir, "state.db");
      const first = new StateStore(path, now);
      const id = first.startRound(7, "initial", [], 45);
      first.close();
      const second = new StateStore(path, now); // re-running the ALTERs is a no-op
      second.recordRoundUsage(id, { tokens_in: 5, tokens_out: 6, est_usd: 0.01 });
      expect(second.roundsFor(7)[0]).toMatchObject({ tokens_in: 5, tokens_out: 6, est_usd: 0.01 });
      second.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("roundsOn filters by ISO date prefix", () => {
    store.startRound(7, "initial", [], 45);
    clock = new Date("2026-08-14T09:00:00.000Z");
    store.startRound(8, "initial", [], 45);
    expect(store.roundsOn("2026-08-13").map((r) => r.pr)).toEqual([7]);
    expect(store.roundsOn("2026-08-14").map((r) => r.pr)).toEqual([8]);
    expect(store.roundsOn("2026-08-15")).toEqual([]);
  });
});

describe("additive schema migrations", () => {
  it("a column ALTER that fails for any reason but 'already present' stops the boot, naming the DDL", () => {
    const dir = mkdtempSync(join(tmpdir(), "qcr-state-migration-"));
    try {
      const path = join(dir, "state.db");
      new StateStore(path).close();
      // An older store missing one additive column, on a file the boot
      // cannot write: the ALTER fails, and not because the column exists.
      const raw = new Database(path);
      raw.exec("ALTER TABLE rounds DROP COLUMN merge_base");
      raw.close();
      chmodSync(path, 0o444);
      expect(() => new StateStore(path)).toThrow(
        /state\.db migration failed: ALTER TABLE rounds ADD COLUMN merge_base TEXT: .*readonly/,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // A store first made by a build that keyed owed_base_rechecks on (pr,
  // after_sha) kept that key through every later boot (CREATE TABLE IF NOT
  // EXISTS changes nothing), so the upsert's ON CONFLICT named a key the
  // table did not have and every owed base recheck threw.
  // MUTATION: drop the migrateOwedBaseRecheckKey call from the boot — this fails.
  it("a store with the older owed-recheck key is rebuilt on the current one, its rows kept", () => {
    const dir = mkdtempSync(join(tmpdir(), "qcr-state-migration-"));
    try {
      const path = join(dir, "state.db");
      new StateStore(path).close();
      const raw = new Database(path);
      raw.exec(`DROP TABLE owed_base_rechecks;
        CREATE TABLE owed_base_rechecks (
          pr INTEGER NOT NULL, branch TEXT NOT NULL, before_sha TEXT NOT NULL,
          after_sha TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0,
          next_attempt_at TEXT NOT NULL, last_error TEXT, created_at TEXT NOT NULL,
          PRIMARY KEY (pr, after_sha));
        INSERT INTO owed_base_rechecks VALUES
          (7, 'master', 'b0', 'b1', 2, '2026-08-13T10:00:00.000Z', 'GitHub 502', '2026-08-13T09:00:00.000Z');`);
      raw.close();
      const s = new StateStore(path);
      try {
        expect(s.owedBaseRecheck(7, { branch: "master", before: "b0", after: "b1" })).toMatchObject(
          {
            before_sha: "b0",
            attempts: 2,
            last_error: "GitHub 502",
          },
        );
        // A second branch that reached the same commit is its own question.
        expect(
          s.oweBaseRecheck(7, { branch: "release-2", before: "r0", after: "b1" }, "502", () => 1),
        ).toBe(1);
        expect(
          s.oweBaseRecheck(7, { branch: "master", before: "b0", after: "b1" }, "502", () => 1),
        ).toBe(3);
        expect(
          s.owedBaseRecheck(7, { branch: "release-2", before: "r0", after: "b1" }),
        ).toMatchObject({ before_sha: "r0" });
      } finally {
        s.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("re-opening a current store adds nothing and throws nothing", () => {
    const dir = mkdtempSync(join(tmpdir(), "qcr-state-migration-"));
    try {
      const path = join(dir, "state.db");
      new StateStore(path).close();
      expect(() => new StateStore(path).close()).not.toThrow();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("zombie-round expiry + spend fold", () => {
  /** Seed an overdue round with explicit timestamps via raw SQL. */
  function seedOverdue(
    s: StateStore,
    pr: number,
    roundNo: number,
    startedAt: string,
    over: Record<string, unknown> = {},
  ): number {
    const info = s.db
      .prepare(
        `INSERT INTO rounds (pr, round_no, round_type, lenses, started_at, deadline_at, status)
         VALUES (@pr, @round_no, 'first', '', @started_at, @deadline_at, 'overdue')`,
      )
      .run({ pr, round_no: roundNo, started_at: startedAt, deadline_at: startedAt, ...over });
    return Number(info.lastInsertRowid);
  }

  it("boot one-shot expires pre-2026-08-15 overdue rounds whose PR verdicted or closed since", () => {
    const dir = mkdtempSync(join(tmpdir(), "qcr-state-"));
    try {
      const path = join(dir, "state.db");
      const first = new StateStore(path, now);
      // Shakeout zombie: PR 5300 verdicted on a later round.
      seedOverdue(first, 5300, 1, "2026-08-13T20:00:00.000Z");
      const done = first.startRound(5300, "re-review", [], 45);
      first.finishRound(done, "APPROVE", null);
      // Shakeout zombie on a PR the daemon knows as closed.
      first.upsertPr(prRow(5301, { state: "closed" }));
      seedOverdue(first, 5301, 1, "2026-08-14T05:00:00.000Z");
      // NOT ours to bury: overdue, but the PR is open and nothing decided
      // since — a rerun could still service it.
      first.upsertPr(prRow(5302));
      seedOverdue(first, 5302, 1, "2026-08-13T22:00:00.000Z");
      // NOT ours either: overdue but after the shakeout cutoff.
      seedOverdue(first, 5303, 1, "2026-08-16T10:00:00.000Z");
      const dn = first.startRound(5303, "re-review", [], 45);
      first.finishRound(dn, "APPROVE", null);
      first.close();

      const second = new StateStore(path, now); // the migration runs at boot
      const status = (pr: number) => second.roundsFor(pr).map((r) => r.status);
      expect(status(5300)).toEqual(["expired", "done"]);
      expect(status(5301)).toEqual(["expired"]);
      expect(status(5302)).toEqual(["overdue"]);
      expect(status(5303)).toEqual(["overdue", "done"]);
      const events = second.eventsOn("2026-08-13").filter((e) => e.kind === "rounds_expired");
      expect(events).toHaveLength(1);
      expect(JSON.parse(events[0]!.payload!)).toMatchObject({ count: 2, one_shot: true });

      // Idempotent: a third boot expires nothing further.
      second.close();
      const third = new StateStore(path, now);
      expect(third.eventsOn("2026-08-13").filter((e) => e.kind === "rounds_expired")).toHaveLength(
        1,
      );
      third.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("recurring expiry honours the horizon and the verdicted/closed guard", () => {
    // Overdue since T0; PR verdicted on a later round.
    seedOverdue(store, 20, 1, T0.toISOString());
    const done = store.startRound(20, "re-review", [], 45);
    store.finishRound(done, "APPROVE", null);
    // Overdue since T0 but open + undecided: never expired by this sweep.
    store.upsertPr(prRow(21));
    seedOverdue(store, 21, 1, T0.toISOString());

    clock = new Date(T0.getTime() + 12 * 3_600_000);
    expect(store.expireOverdueRounds(24)).toEqual([]); // inside the horizon

    clock = new Date(T0.getTime() + 25 * 3_600_000);
    const expired = store.expireOverdueRounds(24);
    expect(expired).toHaveLength(1);
    expect(store.roundsFor(20).map((r) => r.status)).toEqual(["expired", "done"]);
    expect(store.roundsFor(21).map((r) => r.status)).toEqual(["overdue"]);
    expect(store.expireOverdueRounds(24)).toEqual([]); // idempotent
  });

  // An expired round is dropped from the round COUNTS (an abandoned row is not
  // a review), but its spend is real money and is counted: excluding it would
  // erase cost the reviewer actually incurred.
  it("expired rounds keep their spend but not their place in the counts", () => {
    store.upsertPr(prRow(30, { state: "closed" }));
    const zombie = seedOverdue(store, 30, 1, T0.toISOString());
    store.db.prepare("UPDATE rounds SET est_usd = 9.99 WHERE id = ?").run(zombie);
    const live = store.startRound(30, "re-review", [], 45);
    store.finishRound(live, "APPROVE", 0.5);
    clock = new Date(T0.getTime() + 25 * 3_600_000);
    store.expireOverdueRounds(24);

    expect(store.totalSpend()).toBeCloseTo(10.49, 6);
    const snap = buildStatusSnapshot(store, true, undefined, now);
    expect(snap.prs.find((p) => p.number === 30)?.rounds).toBe(1);

    // today_spend_usd follows the same rule: rewind to the rounds'
    // calendar day and the expired round's 9.99 is in the day's spend too.
    clock = new Date("2026-08-13T23:00:00.000Z");
    const sameDay = buildStatusSnapshot(store, true, undefined, now);
    expect(sameDay.today_spend_usd).toBeCloseTo(10.49, 6);
  });

  it("boot folds legacy spend_usd into est_usd — the ONE spend field", () => {
    const dir = mkdtempSync(join(tmpdir(), "qcr-state-"));
    try {
      const path = join(dir, "state.db");
      const first = new StateStore(path, now);
      // A legacy pre-measurement row: spend_usd only.
      first.db
        .prepare(
          `INSERT INTO rounds (pr, round_no, round_type, lenses, verdict, spend_usd, started_at, deadline_at, finished_at, status)
           VALUES (7, 1, 'first', '', 'APPROVE', 1.75, '2026-08-13T10:00:00.000Z', '2026-08-13T11:00:00.000Z', '2026-08-13T10:30:00.000Z', 'done')`,
        )
        .run();
      // A measured row: est_usd wins, the stale self-report is NOT folded over it.
      first.db
        .prepare(
          `INSERT INTO rounds (pr, round_no, round_type, lenses, verdict, spend_usd, est_usd, started_at, deadline_at, finished_at, status)
           VALUES (8, 1, 'first', '', 'APPROVE', 5.0, 0.25, '2026-08-13T10:00:00.000Z', '2026-08-13T11:00:00.000Z', '2026-08-13T10:30:00.000Z', 'done')`,
        )
        .run();
      first.close();
      const second = new StateStore(path, now);
      expect(second.roundsFor(7)[0]!.est_usd).toBeCloseTo(1.75, 6);
      expect(second.roundsFor(8)[0]!.est_usd).toBeCloseTo(0.25, 6);
      expect(second.totalSpend()).toBeCloseTo(2.0, 6);
      second.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("anomaly records", () => {
  it("logAnomaly writes a queryable 'anomaly' event; anomalies() reads it back", () => {
    store.logAnomaly(
      "malformed",
      100,
      2,
      "malformed verdict file pr-100-round-2.json: bad verdict",
    );
    store.logAnomaly("migration_precheck_degraded", 101, 1, "no base facts");
    store.logAnomaly("slack_connections", null, null, "2 connections outside a deploy window");

    const rows = store.anomalies();
    expect(rows).toHaveLength(3);
    expect(rows[0]).toMatchObject({ kind: "malformed", pr: 100, round_no: 2 });
    expect(rows[0]!.detail).toContain("pr-100-round-2.json");
    expect(rows[1]).toMatchObject({
      kind: "migration_precheck_degraded",
      pr: 101,
      round_no: 1,
      detail: "no base facts",
    });
    expect(rows[2]).toMatchObject({ kind: "slack_connections", pr: null, round_no: null });
    // The rows live in the ordinary event log too — same table, kind='anomaly'.
    expect(store.eventsOn("2026-08-13").filter((e) => e.kind === "anomaly")).toHaveLength(3);
  });

  it("caps and orders: newest-last window of `limit`", () => {
    for (let i = 0; i < 5; i++) store.logAnomaly("overdue", i, 1, `round ${i}`);
    const rows = store.anomalies(2);
    expect(rows.map((r) => r.pr)).toEqual([3, 4]);
  });
});

describe("bot-comment registry", () => {
  it("registers ids idempotently and answers membership", () => {
    store.registerBotComment(9001, 7);
    store.registerBotComment(9001, 7); // duplicate insert must not throw
    expect(store.isBotComment(9001)).toBe(true);
    expect(store.isBotComment(9002)).toBe(false);
    expect((store.db.prepare("SELECT COUNT(*) c FROM bot_comments").get() as any).c).toBe(1);
  });
});

describe("webhook delivery dedupe", () => {
  it("returns true the first time and false for a repeated guid", () => {
    expect(store.recordDelivery("guid-1", "pull_request", "labeled")).toBe(true);
    expect(store.recordDelivery("guid-1", "pull_request", "labeled")).toBe(false);
    expect(store.recordDelivery("guid-2", "issue_comment", null)).toBe(true);
  });
});

describe("event log", () => {
  it("appends events in order and filters by day", () => {
    store.logEvent("trigger_seen", 7, { label: "AI review requested" });
    store.logEvent("round_started", 7);
    clock = new Date("2026-08-14T09:00:00.000Z");
    store.logEvent("round_finished", 7, { verdict: "APPROVE" });

    const day1 = store.eventsOn("2026-08-13");
    expect(day1.map((e) => e.kind)).toEqual(["trigger_seen", "round_started"]);
    expect(JSON.parse(day1[0]!.payload!)).toEqual({ label: "AI review requested" });
    expect(day1[1]!.payload).toBeNull();
    expect(store.eventsOn("2026-08-14").map((e) => e.kind)).toEqual(["round_finished"]);
  });
});

describe("filed items (cap accounting)", () => {
  it("counts per kind since a cutoff", () => {
    clock = new Date("2026-08-12T09:00:00.000Z");
    store.recordFiledItem("issue", "old issue", "#1");
    clock = new Date("2026-08-13T09:00:00.000Z");
    store.recordFiledItem("issue", "today issue", "#2");
    store.recordFiledItem("improvement_pr", "prompt tweak", "#3");

    expect(store.filedSince("issue", "2026-08-13T00:00:00.000Z")).toBe(1);
    expect(store.filedSince("issue", "2026-08-01T00:00:00.000Z")).toBe(2);
    expect(store.filedSince("improvement_pr", "2026-08-13T00:00:00.000Z")).toBe(1);
    expect(store.filedSince("improvement_pr", "2026-08-14T00:00:00.000Z")).toBe(0);
  });
});

describe("status.json", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "qcr-state-"));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  // MUTATION: drop `last_verdict_at` from the snapshot's PR entries, or take
  // it from the row's updated_at (src/state.ts buildStatusSnapshot) - a title
  // edit after the review would date the verdict, and this fails.
  it("dates each PR's verdict by the round that recorded it, never the row's update", () => {
    store.upsertPr(prRow(7));
    const first = store.startRound(7, "initial", [], 45);
    clock = new Date("2026-08-13T09:10:00.000Z");
    store.finishRound(first, "COMMENT", 1);
    // a later round still running has recorded no verdict
    clock = new Date("2026-08-13T10:00:00.000Z");
    store.startRound(7, "re-review", [], 45);
    // the PR's title changes after the review; another PR has no review
    clock = new Date("2026-08-13T11:00:00.000Z");
    store.upsertPr(prRow(7, { title: "renamed" }));
    store.upsertPr(prRow(8));
    const prs = buildStatusSnapshot(store, true, undefined, now).prs;
    expect(prs.find((p) => p.number === 7)).toMatchObject({
      updated_at: "2026-08-13T11:00:00.000Z",
      last_verdict: "COMMENT",
      last_verdict_at: "2026-08-13T09:10:00.000Z",
    });
    expect(prs.find((p) => p.number === 8)).toMatchObject({
      last_verdict: null,
      last_verdict_at: null,
    });
  });

  it("builds a snapshot from the store", () => {
    store.upsertPr(prRow(7, { state: "reviewing", stale_recheck: 1 }));
    const id = store.startRound(7, "initial", [], 45);
    store.finishRound(id, "APPROVE", 2);
    store.startRound(8, "initial", [], 45);

    const snap = buildStatusSnapshot(store, true, "3 approved, 1 escalated", now);
    expect(snap).toMatchObject({
      dry_run: true,
      running_rounds: 1,
      total_spend_usd: 2,
      digest_headline: "3 approved, 1 escalated",
      written_at: T0.toISOString(),
      heartbeat: T0.toISOString(),
    });
    expect(snap.prs).toEqual([
      {
        number: 7,
        state: "reviewing",
        title: "PR 7",
        head_sha: "abc1234567",
        stale_recheck: 1,
        trigger_ts: null,
        updated_at: expect.any(String),
        author: "alice",
        paused: 0,
        rounds: 1,
        last_verdict: "APPROVE",
        // when the round that recorded the verdict finished
        last_verdict_at: expect.any(String),
        approval_withheld: null,
      },
    ]);
    // The code verdict APPROVE is not GitHub's approval: a withheld one says so.
    store.recordApprovalWithheld(7, { head_sha: "abc1234567", ci_state: "red", reason: "red-ci" });
    expect(buildStatusSnapshot(store, false, undefined, now).prs[0]).toMatchObject({
      last_verdict: "APPROVE",
      approval_withheld: { head_sha: "abc1234567", ci_state: "red", since: expect.any(String) },
    });
    // Dispatch spends the mark when a retry round takes it; spending it posts
    // nothing, so the approval is still outstanding while that round runs.
    // MUTATION: drop the retry-spend branch from outstandingApproval — null here.
    store.clearApprovalWithheld(7);
    const retry = store.startRound(7, "re-review", [], 45);
    store.logEvent("approval_retry_dispatched", 7, {
      head_sha: "abc1234567",
      round_id: retry,
      ci_state: "red",
      reason: "red-ci",
    });
    expect(buildStatusSnapshot(store, false, undefined, now).prs[0]).toMatchObject({
      last_verdict: "APPROVE",
      approval_withheld: { head_sha: "abc1234567", ci_state: "red", retry_round: 2 },
    });
    // Its APPROVE confirmed posted while the round still runs: owed no more.
    // MUTATION: drop the posted_event test from outstandingApproval — this fails.
    const key = "v1:7:2:abc1234567";
    store.db.prepare("UPDATE rounds SET posting_key = ? WHERE id = ?").run(key, retry);
    expect(
      store.confirmRoundPosting(retry, {
        posting_key: key,
        actual_event: "APPROVE",
        gh_review_id: 77,
        gh_commit_id: "abc1234567",
        confirmed_at: "2026-11-13T10:00:00Z",
      }),
    ).toBe(true);
    expect(buildStatusSnapshot(store, false, undefined, now).prs[0]?.approval_withheld).toBeNull();
    // Once that round ends, the spend describes nothing running.
    store.finishRound(retry, "APPROVE", 1);
    expect(buildStatusSnapshot(store, false, undefined, now).prs[0]?.approval_withheld).toBeNull();

    const noHeadline = buildStatusSnapshot(store, false, undefined, now);
    expect("digest_headline" in noHeadline).toBe(false);
    expect(noHeadline.dry_run).toBe(false);
  });

  it("a cancelled approval retry still shows the approval as owed while the PR waits to be redispatched", () => {
    store.upsertPr(prRow(7, { state: "queued" }));
    const first = store.startRound(7, "initial", [], 45);
    store.finishRound(first, "APPROVE", 2);
    const retry = store.startRound(7, "re-review", [], 45);
    store.logEvent("approval_retry_dispatched", 7, {
      head_sha: "abc1234567",
      round_id: retry,
      ci_state: "red",
      reason: "red-ci",
    });
    store.markRoundCancelled(retry, "self-requeue", "deadline_overrun");
    // MUTATION: return null when no round is running — this fails (an ordinary APPROVE).
    expect(buildStatusSnapshot(store, false, undefined, now).prs[0]).toMatchObject({
      last_verdict: "APPROVE",
      approval_withheld: { head_sha: "abc1234567", ci_state: "red" },
    });
    expect(
      buildStatusSnapshot(store, false, undefined, now).prs[0]?.approval_withheld,
    ).not.toHaveProperty("retry_round");
    // A round that came after the cancelled retry decides it afresh.
    const later = store.startRound(7, "re-review", [], 45);
    store.finishRound(later, "APPROVE", 1);
    expect(buildStatusSnapshot(store, false, undefined, now).prs[0]?.approval_withheld).toBeNull();
  });

  it("carries correctness-supervisor health separately from the process heartbeat", () => {
    const health = {
      healthy: false,
      stale_after_s: 180,
      last_attempt_at: "2026-08-27T19:56:00.000Z",
      last_success_at: "2026-08-27T19:55:00.000Z",
      last_error_at: null,
      last_error: null,
    };
    const snap = buildStatusSnapshot(
      store,
      false,
      undefined,
      now,
      undefined,
      undefined,
      undefined,
      undefined,
      health,
    );
    expect(snap.heartbeat).toBe(T0.toISOString());
    expect(snap.round_stage_supervisor).toEqual(health);
  });

  it("writes atomically — temp file gone, target parses, dir created", () => {
    const target = join(dir, "nested");
    const snap = buildStatusSnapshot(store, true, undefined, now);
    writeStatusJson(target, snap);

    const files = readdirSync(target);
    expect(files).toEqual(["status.json"]);
    expect(existsSync(join(target, "status.json.tmp"))).toBe(false);
    expect(JSON.parse(readFileSync(join(target, "status.json"), "utf8"))).toEqual(snap);
  });

  it("replaces a previous snapshot in place", () => {
    writeStatusJson(dir, buildStatusSnapshot(store, true, "first", now));
    store.upsertPr(prRow(11));
    writeStatusJson(dir, buildStatusSnapshot(store, true, "second", now));

    const read = JSON.parse(readFileSync(join(dir, "status.json"), "utf8")) as StatusSnapshot;
    expect(read.digest_headline).toBe("second");
    expect(read.prs.map((p) => p.number)).toEqual([11]);
    expect(readdirSync(dir)).toEqual(["status.json"]);
  });
});

// ---------------------------------------------------------------------------
// The model reviews run on is what the newest worker reported, or unknown.
//
// The daemon never asks pi: a worker reports its route and the store keeps
// the latest (events-table backed). Both "no report" and "a record that cannot
// be read" are unknown, in the store and in status.json, and a change between
// two reports is one anomaly.
// ---------------------------------------------------------------------------

describe("the model route workers report", () => {
  const A: RouteReport = {
    spec: "prov-a/model-9",
    source: "only-credential",
    pick: "newest",
    moved_from: null,
    credential_origin: "stored",
  };
  const from = (n = 1) => ({ pr: 7, command_id: `cmd-${n}` });
  const changes = (s: StateStore = store): string[] =>
    s
      .anomalies()
      .filter((a) => a.kind === "model_route_changed")
      .map((a) => a.detail);

  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "qcr-route-"));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  // MUTATION: write `model_route` only when there is a record
  // (`...(route ? { model_route: route } : {})` in buildStatusSnapshot) — "no
  // worker has reported yet" becomes a missing key, which a reader takes for a
  // daemon that reports none, and this fails.
  it("is unknown until a worker reports one: null in the store and in status.json, never a default", () => {
    expect(store.modelRoute()).toBeNull();
    const snap = buildStatusSnapshot(store, true, undefined, now);
    expect(snap).toHaveProperty("model_route", null);
    writeStatusJson(dir, snap);
    const read = JSON.parse(readFileSync(join(dir, "status.json"), "utf8")) as StatusSnapshot;
    expect(read).toHaveProperty("model_route", null);
  });

  it("keeps the newest report with when it came, one event per worker", () => {
    expect(store.recordModelRoute(A, from(1))).toBe("first");
    clock = new Date(T0.getTime() + 60_000);
    expect(store.recordModelRoute({ ...A, source: "remembered" }, from(2))).toBe("same");
    expect(store.modelRoute()).toEqual({ ...A, source: "remembered", at: clock.toISOString() });
    expect(buildStatusSnapshot(store, true, undefined, now).model_route).toEqual(
      store.modelRoute(),
    );
    expect(store.prEvents(7, ["model_route"]).map((e) => e.payload)).toEqual([
      { ...A, at: T0.toISOString(), command_id: "cmd-1" },
      { ...A, source: "remembered", at: clock.toISOString(), command_id: "cmd-2" },
    ]);
    expect(changes()).toEqual([]);
  });

  // MUTATION: raise the anomaly when there is no earlier record too (drop the
  // `prev === null` return in recordModelRoute) — every boot of a fresh state
  // alarms on its first worker, and this fails on the first line.
  it("raises model_route_changed for another model, another move or another origin; never first, never on a repeat", () => {
    expect(store.recordModelRoute(A, from(1))).toBe("first");
    expect(changes()).toEqual([]);

    const model = { ...A, spec: "prov-a/model-10" };
    const moved = { ...model, spec: "prov-c/model-10", moved_from: "prov-a" };
    const keyed = { ...moved, credential_origin: "env-key" };
    expect(store.recordModelRoute(model, from(2))).toBe("changed");
    expect(store.recordModelRoute(model, from(3))).toBe("same");
    expect(store.recordModelRoute(moved, from(4))).toBe("changed");
    expect(store.recordModelRoute(keyed, from(5))).toBe("changed");
    expect(changes()).toEqual([
      routeChangeText(A, model),
      routeChangeText(model, moved),
      routeChangeText(moved, keyed),
    ]);
    // It belongs to no PR: the route is the bot's.
    expect(store.anomalies().every((a) => a.pr === null && a.round_no === null)).toBe(true);
  });

  // MUTATION: keep the previous report in memory only (never read the events
  // table in modelRoute()) — a deploy that lost the login mount starts from
  // "first" and says nothing, and this fails.
  it("stands across a restart: the next daemon's first worker is held against the last report", () => {
    const file = join(dir, "state.db");
    const before = new StateStore(file, now);
    before.recordModelRoute(A, from(1));
    before.close();

    const after = new StateStore(file, now);
    try {
      expect(after.modelRoute()).toEqual({ ...A, at: T0.toISOString() });
      const keyed = { ...A, credential_origin: "env-key" };
      expect(after.recordModelRoute(keyed, from(2))).toBe("changed");
      expect(changes(after)).toEqual([routeChangeText(A, keyed)]);
    } finally {
      after.close();
    }
  });

  it("a newest record it cannot read is unknown, and the report after it is a first one", () => {
    // A row from a build that wrote another shape, read by this one at boot.
    store.logEvent("model_route", 7, { spec: "", at: T0.toISOString() });
    expect(store.modelRoute()).toBeNull();
    expect(buildStatusSnapshot(store, true, undefined, now).model_route).toBeNull();
    expect(store.recordModelRoute(A, from(2))).toBe("first");
    expect(changes()).toEqual([]);
  });

  describe("the TUI's alert for a change (maybeWriteModelRouteAlert)", () => {
    const at = "2026-08-13T09:00:00.000Z";
    const alerts = (): string[] => (existsSync(dir) ? readdirSync(dir) : []);
    const mem = (): ModelRouteAlertMemory => ({ last: undefined });

    // MUTATION: alert on the first route a TUI reads (treat `mem.last ===
    // undefined` as a change) — every TUI start notifies, and this fails.
    it("writes one alert when a fresh snapshot's route is not the one before it, in the anomaly's words", () => {
      const m = mem();
      const keyed = { ...A, credential_origin: "env-key" };
      expect(maybeWriteModelRouteAlert(dir, { ...A, at }, true, m, now)).toBeUndefined();
      expect(maybeWriteModelRouteAlert(dir, { ...A, at, source: "choice" }, true, m, now)).toBe(
        undefined,
      );
      const name = maybeWriteModelRouteAlert(dir, { ...keyed, at }, true, m, now);
      expect(name).toMatch(/-model-route-changed\.json$/);
      expect(JSON.parse(readFileSync(join(dir, name!), "utf8"))).toEqual({
        tier: "alert",
        cause: "model-route-changed",
        pr: null,
        title: "reviews now run on another model or credential",
        body: routeChangeText(A, keyed),
        ts: T0.toISOString(),
      });
      // The same route again says nothing more.
      expect(maybeWriteModelRouteAlert(dir, { ...keyed, at }, true, m, now)).toBeUndefined();
      expect(alerts()).toEqual([name]);
    });

    // The daemon tells of a change twice: the `model_route_changed` anomaly's
    // wake in the companion inbox, which names the anomaly, and status.json
    // `model_route`. Filed under one cause, the second copy folds into the
    // cooldown. MUTATION: drop `model_route_changed` from BRIDGED_CAUSES
    // (src/tui/alerts.ts) — red.
    it("the inbox's copy of a change folds into this one: one desktop notification", () => {
      const wake = wireWakePath(store, join(dir, "bot"));
      const alertsDir = join(dir, "alerts");
      const m = mem();
      const route = () => buildStatusSnapshot(store, true, undefined, now).model_route;
      store.recordModelRoute(A, from(1));
      expect(maybeWriteModelRouteAlert(alertsDir, route(), true, m, now)).toBeUndefined();
      store.recordModelRoute({ ...A, credential_origin: "env-key" }, from(2));
      expect(maybeWriteModelRouteAlert(alertsDir, route(), true, m, now)).toBeDefined();
      expect(pullInboxAlerts(wake.inbox, alertsDir).map((i) => i.anomaly)).toEqual([
        { kind: "model_route_changed", pr: null },
      ]);
      expect(desktopPopups(alertsDir)).toHaveLength(1);
      wake.stop();
    });

    // MUTATION: remember an unknown block as the last route (set `mem.last`
    // before the null check) — the route after an unreadable snapshot is taken
    // for the first, the change is lost, and this fails.
    it("an unknown route raises nothing and is not remembered; a stale snapshot is not read", () => {
      const m = mem();
      maybeWriteModelRouteAlert(dir, { ...A, at }, true, m, now);
      for (const unknown of [undefined, null, { spec: 3 }, "prov-a/model-9"])
        expect(maybeWriteModelRouteAlert(dir, unknown, true, m, now)).toBeUndefined();
      const keyed = { ...A, credential_origin: "env-key", at };
      expect(maybeWriteModelRouteAlert(dir, keyed, false, m, now)).toBeUndefined();
      expect(alerts()).toEqual([]);
      expect(maybeWriteModelRouteAlert(dir, keyed, true, m, now)).toBeDefined();
    });
  });
});

// ---------------------------------------------------------------------------
// Cancellation is visible, GROUPED BY CAUSE.
//
// Cancelled rounds far outnumber overdue ones, and most cancellations are the
// boot orphan sweep, which a clean redeploy causes by construction. So the
// answer is not "alarm on cancellation": each cancellation records WHY, and
// the benign causes are kept apart from the real ones.
// ---------------------------------------------------------------------------

describe("cancellation causes", () => {
  const startCancelled = (
    pr: number,
    cause: Parameters<StateStore["markRoundCancelled"]>[2],
    reason = "because",
  ): number => {
    const id = store.startRound(pr, "re-review", [], 45);
    store.markRoundCancelled(id, reason, cause);
    return id;
  };

  it("records the cause beside the prose, and only for cancelled rounds", () => {
    startCancelled(1, "orphan_sweep", "orphaned — tmux session lost across a restart");
    const done = store.startRound(2, "first", [], 45);
    store.finishRound(done, "APPROVE", null);

    const cancelled = store.roundsFor(1)[0]!;
    expect(cancelled.status).toBe("cancelled");
    expect(cancelled.cancel_cause).toBe("orphan_sweep");
    expect(cancelled.summary).toBe("orphaned — tmux session lost across a restart");
    expect(store.roundsFor(2)[0]!.cancel_cause).toBeNull();
  });

  it("a caller that declares nothing lands in `unknown` — never silently benign", () => {
    const id = store.startRound(3, "first", [], 45);
    store.markRoundCancelled(id, "some new path nobody classified");
    expect(store.roundsFor(3)[0]!.cancel_cause).toBe("unknown");
    expect(store.cancellationsByCause()).toEqual([{ cause: "unknown", count: 1, loud: false }]);
  });

  it("groups by cause, loud first — the query the diagnosis had to grep prose for", () => {
    startCancelled(10, "orphan_sweep");
    startCancelled(11, "orphan_sweep");
    startCancelled(12, "orphan_sweep");
    startCancelled(13, "deadline_overrun");
    startCancelled(14, "superseded");

    expect(store.cancellationsByCause()).toEqual([
      // The one loud cause sorts first even though it is the rarest, so the
      // rare real signal is not buried under the benign volume.
      { cause: "deadline_overrun", count: 1, loud: true },
      { cause: "orphan_sweep", count: 3, loud: false },
      { cause: "superseded", count: 1, loud: false },
    ]);
    expect(store.loudCancellations().map((r) => r.pr)).toEqual([13]);
  });

  it("the redeploy orphan sweep is NEVER loud, however much of the volume it is", () => {
    for (let i = 0; i < 40; i++) startCancelled(100 + i, "orphan_sweep");
    expect(store.cancellationsByCause()).toEqual([
      { cause: "orphan_sweep", count: 40, loud: false },
    ]);
    expect(store.loudCancellations()).toEqual([]);
  });

  it("honours the `since` bound", () => {
    startCancelled(20, "deadline_overrun");
    clock = new Date(T0.getTime() + 86_400_000);
    startCancelled(21, "deadline_overrun");

    expect(store.cancellationsByCause(clock.toISOString())).toEqual([
      { cause: "deadline_overrun", count: 1, loud: true },
    ]);
    expect(store.loudCancellations(clock.toISOString()).map((r) => r.pr)).toEqual([21]);
  });

  it("classifies the historical prose exactly once, at boot", { timeout: HEAVY_TIMEOUT_MS }, () => {
    const dir = mkdtempSync(join(tmpdir(), "qcr-state-"));
    try {
      const path = join(dir, "state.db");
      const first = new StateStore(path, now);
      // Legacy rows: only the prose each call site writes, no cause.
      // Inserted straight so the column is genuinely NULL.
      const legacy = [
        ["orphaned — tmux session lost across a restart", "orphan_sweep"],
        ["superseded — round 2 outlived by a newer round", "superseded"],
        ["cancelled by rerun-round", "operator"],
        [
          "self-requeue 1/2 — round 3 passed its deadline (…) with no verdict and its session is dead",
          "deadline_overrun",
        ],
        [
          "self-requeue 1/2 — round 4's prompt … was dropped in delivery; redispatching",
          "lost_prompt",
        ],
        ["self-requeue 1/2 — round 5 ended head_moved (guard 5)", "head_moved"],
        [
          "self-requeue 1/2 — round 6 verdicted NEEDS_HUMAN without executing any passes",
          "incomplete_round",
        ],
        ["something nobody ever wrote", "unknown"],
      ] as const;
      legacy.forEach(([summary], i) => {
        first.db
          .prepare(
            `INSERT INTO rounds (pr, round_no, round_type, lenses, summary, started_at, deadline_at, status)
             VALUES (@pr, 1, 'first', '', @summary, '2026-08-16T10:00:00.000Z', '2026-08-16T11:00:00.000Z', 'cancelled')`,
          )
          .run({ pr: 900 + i, summary });
      });
      first.close();

      const second = new StateStore(path, now);
      legacy.forEach(([, cause], i) => {
        expect(second.roundsFor(900 + i)[0]!.cancel_cause).toBe(cause);
      });
      expect(
        second.eventsOn("2026-08-13").filter((e) => e.kind === "cancel_causes_backfilled"),
      ).toHaveLength(1);
      second.close();

      // Idempotent: a second boot finds nothing left to classify.
      const third = new StateStore(path, now);
      expect(
        third.eventsOn("2026-08-13").filter((e) => e.kind === "cancel_causes_backfilled"),
      ).toHaveLength(1);
      third.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("stranded rounds", () => {
  const seedStranded = (pr: number, deadlineAt: string): void => {
    store.db
      .prepare(
        `INSERT INTO rounds (pr, round_no, round_type, lenses, est_usd, started_at, deadline_at, status)
         VALUES (@pr, 2, 'first', '', 1.25, @deadline_at, @deadline_at, 'overdue')`,
      )
      .run({ pr, deadline_at: deadlineAt });
  };

  it("finds the round the zombie sweep deliberately refuses to bury", () => {
    // A round overdue for days on a PR still open and undecided — so
    // `expireOverdueRounds` skips it forever.
    store.upsertPr(prRow(4662));
    seedStranded(4662, "2026-08-14T12:00:00.000Z");
    clock = new Date("2026-08-24T12:00:00.000Z");

    expect(store.expireOverdueRounds(24)).toEqual([]);
    expect(store.strandedOverdueRounds().map((r) => r.pr)).toEqual([4662]);
  });

  it("does not touch a round that is merely late", () => {
    store.upsertPr(prRow(4663));
    seedStranded(4663, "2026-08-24T06:00:00.000Z");
    clock = new Date("2026-08-24T12:00:00.000Z");
    expect(store.strandedOverdueRounds()).toEqual([]);
    expect(store.expireStrandedRounds()).toEqual([]);
  });

  it("terminalizes it, logs it, and keeps its spend", () => {
    store.upsertPr(prRow(4662));
    seedStranded(4662, "2026-08-14T12:00:00.000Z");
    clock = new Date("2026-08-24T12:00:00.000Z");

    const closed = store.expireStrandedRounds();
    expect(closed.map((r) => ({ pr: r.pr, round_no: r.round_no }))).toEqual([
      { pr: 4662, round_no: 2 },
    ]);
    expect(store.roundsFor(4662)[0]).toMatchObject({
      status: "expired",
      finished_at: clock.toISOString(),
    });
    expect(store.eventsOn("2026-08-24").filter((e) => e.kind === "rounds_stranded")).toHaveLength(
      1,
    );
    // Burying the row must not erase what it cost.
    expect(store.totalSpend()).toBeCloseTo(1.25, 6);
    // And it reports once: it is no longer overdue.
    expect(store.expireStrandedRounds()).toEqual([]);
  });
});

describe("confirmed round posting linkage", () => {
  it("binds one deterministic posting key to one GitHub review/head", () => {
    store.upsertPr(prRow(5408, { state: "reviewing", head_sha: "abc" }));
    const roundId = store.startRound(5408, "re-review", [], 75);
    store.stampPostingKey(roundId, "v1:5408:1:abc");

    expect(
      store.confirmRoundPosting(roundId, {
        posting_key: "wrong",
        actual_event: "APPROVE",
        gh_review_id: 9,
        gh_commit_id: "abc",
        confirmed_at: T0.toISOString(),
      }),
    ).toBe(false);
    expect(
      store.confirmRoundPosting(roundId, {
        posting_key: "v1:5408:1:abc",
        actual_event: "APPROVE",
        gh_review_id: 9,
        gh_commit_id: "abc",
        confirmed_at: T0.toISOString(),
      }),
    ).toBe(true);
    expect(store.roundsFor(5408)[0]).toMatchObject({
      posting_key: "v1:5408:1:abc",
      gh_review_id: 9,
      gh_commit_id: "abc",
      posted_event: "APPROVE",
    });
    expect(
      store.confirmRoundPosting(roundId, {
        posting_key: "v1:5408:1:abc",
        actual_event: "COMMENT",
        gh_review_id: 9,
        gh_commit_id: "different",
        confirmed_at: T0.toISOString(),
      }),
    ).toBe(false);
  });
});

describe("durable FAILED_LOUD review obligations", () => {
  it("projects immutable command-start stage deadlines for the live TUI", () => {
    store.upsertPr(prRow(5466, { state: "reviewing", head_sha: "head" }));
    store.startRound(5466, "re-review", ["pass-baseline"], 75);
    store.createSessionCommand({
      id: "cmd-live",
      pr: 5466,
      session: "pr-5466",
      kind: "round",
      round_no: 1,
      payload_sha256: "d".repeat(64),
      payload_path: "/payload/live.md",
      inject_path: "/inject/live.md",
      next_check_at: T0.toISOString(),
    });
    store.claimSessionCommand("cmd-live", "bridge", T0.toISOString());
    store.markSessionCommandStarted("cmd-live", "bridge", "2026-08-13T09:45:00.000Z");

    const snapshot = buildStatusSnapshot(
      store,
      false,
      undefined,
      now,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      { first_pass_max_min: 5, passes_max_min: 35, running_max_min: 45 },
    );
    expect(snapshot.prs.find((pr) => pr.number === 5466)?.current_round?.stage_deadlines).toEqual({
      first_pass_start: "2026-08-13T09:05:00.000Z",
      passes_complete: "2026-08-13T09:35:00.000Z",
      running_hard_bound: "2026-08-13T09:45:00.000Z",
    });
  });

  it("a sweep-owed round's projected passes and hard deadlines carry the sweep allowance", () => {
    store.upsertPr(prRow(5468, { state: "reviewing", head_sha: "head" }));
    const roundId = store.startRound(5468, "re-review", ["pass-baseline"], 75, {
      scope: "delta",
      sweep_owed: true,
    });
    expect(roundId).toBeGreaterThan(0);
    store.createSessionCommand({
      id: "cmd-sweep",
      pr: 5468,
      session: "pr-5468",
      kind: "round",
      round_no: 1,
      payload_sha256: "e".repeat(64),
      payload_path: "/payload/sweep.md",
      inject_path: "/inject/sweep.md",
      next_check_at: T0.toISOString(),
    });
    store.claimSessionCommand("cmd-sweep", "bridge", T0.toISOString());
    store.markSessionCommandStarted("cmd-sweep", "bridge", "2026-08-13T09:45:00.000Z");
    const snapshot = buildStatusSnapshot(
      store,
      false,
      undefined,
      now,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      {
        first_pass_max_min: 5,
        passes_max_min: 35,
        running_max_min: 45,
        follow_up_sweep_extra_min: 20,
      },
    );
    expect(snapshot.prs.find((pr) => pr.number === 5468)?.current_round?.stage_deadlines).toEqual({
      first_pass_start: "2026-08-13T09:05:00.000Z",
      passes_complete: "2026-08-13T09:55:00.000Z",
      running_hard_bound: "2026-08-13T10:05:00.000Z",
    });
  });

  it("turns an exact pre-fanout exhaustion into durable rate-limited automatic retry debt", () => {
    store.upsertPr(prRow(5467, { state: "reviewing", head_sha: "stall-head" }));
    const roundId = store.startRound(5467, "re-review", ["pass-baseline", "pass-validate"], 75);
    const roundNo = store.roundsFor(5467)[0]!.round_no;
    store.stampPostingKey(roundId, `v1:5467:${roundNo}:stall-head`);
    store.createSessionCommand({
      id: "cmd-stall",
      pr: 5467,
      session: "pr-5467",
      kind: "round",
      round_no: roundNo,
      payload_sha256: "a".repeat(64),
      payload_path: "/payload/cmd-stall.md",
      inject_path: "/inject/cmd-stall.md",
      next_check_at: T0.toISOString(),
    });
    store.failPendingSessionCommand("cmd-stall", "no planned pass started");
    store.markRoundCancelled(roundId, "pre-fanout recovery exhausted", "infrastructure_failure");

    const failure = store.openReviewFailure({
      pr: 5467,
      command_id: "cmd-stall",
      round_id: roundId,
      round_no: roundNo,
      head_sha: "stall-head",
      stage: "first_pass_start",
      detail: "accepted but no planned pass started",
      attempts: 2,
      retry_cap: 2,
    });

    expect(failure).toMatchObject({
      work_owed: 1,
      next_action: "retry_wait",
      retry_epoch: 0,
      next_retry_at: "2026-08-13T09:15:00.000Z",
    });
    expect(store.activateDueReviewFailureRetries("2026-08-13T09:14:59.999Z")).toEqual([]);

    clock = new Date("2026-08-13T09:15:00.000Z");
    expect(store.activateDueReviewFailureRetries(clock.toISOString())).toEqual([
      expect.objectContaining({
        pr: 5467,
        incident_id: "review-failure:cmd-stall",
        target_head_sha: "stall-head",
        target_round_no: 2,
        retry_epoch: 1,
      }),
    ]);
    expect(store.openReviewFailure(5467)).toBeUndefined();
    expect(store.getSessionCommand("cmd-stall")?.status).toBe("cancelled");
    expect(store.getPr(5467)).toMatchObject({ state: "queued", head_sha: "stall-head" });
    expect(store.roundRecoveryInstruction(5467, 2)).toMatchObject({
      source_command_id: "cmd-stall",
      source_round_no: 1,
      stage: "first_pass_start",
      target_head_sha: "stall-head",
      retry_epoch: 1,
    });
    // The due transition is a one-shot CAS. A concurrent sweep sees no debt.
    expect(store.activateDueReviewFailureRetries(clock.toISOString())).toEqual([]);
  });

  it("activates a due retry on a PR whose session pause lapsed before the lever sweep ran", () => {
    // getPr folds a lapsed session pause to paused=0 before expireLevers has
    // cleared the column. The activation's PR-state CAS must read the same
    // live pause, or it throws "PR-state CAS lost" and aborts the sweep.
    store.upsertPr(prRow(5470, { state: "reviewing", head_sha: "lapse-head" }));
    const roundId = store.startRound(5470, "re-review", ["pass-baseline", "pass-validate"], 75);
    const roundNo = store.roundsFor(5470)[0]!.round_no;
    store.stampPostingKey(roundId, `v1:5470:${roundNo}:lapse-head`);
    store.createSessionCommand({
      id: "cmd-lapse",
      pr: 5470,
      session: "pr-5470",
      kind: "round",
      round_no: roundNo,
      payload_sha256: "e".repeat(64),
      payload_path: "/payload/cmd-lapse.md",
      inject_path: "/inject/cmd-lapse.md",
      next_check_at: T0.toISOString(),
    });
    store.failPendingSessionCommand("cmd-lapse", "no planned pass started");
    store.markRoundCancelled(roundId, "pre-fanout recovery exhausted", "infrastructure_failure");
    store.openReviewFailure({
      pr: 5470,
      command_id: "cmd-lapse",
      round_id: roundId,
      round_no: roundNo,
      head_sha: "lapse-head",
      stage: "first_pass_start",
      detail: "accepted but no planned pass started",
      attempts: 2,
      retry_cap: 2,
    });
    store.pausePr(5470, { issuer: "session", expires_at: "2026-08-13T09:10:00.000Z" }, "hold");

    clock = new Date("2026-08-13T09:15:00.000Z");
    expect(store.getPr(5470)?.paused).toBe(0);
    expect(store.activateDueReviewFailureRetries(clock.toISOString())).toEqual([
      expect.objectContaining({ pr: 5470, incident_id: "review-failure:cmd-lapse" }),
    ]);
    expect(store.getPr(5470)).toMatchObject({ state: "queued", head_sha: "lapse-head" });
    expect(store.openReviewFailure(5470)).toBeUndefined();
  });

  it("resets a same-head fast-retry generation after exact fanout progress", () => {
    store.logEvent("round_self_requeued", 5467, { head_sha: "same-head" });
    store.logEvent("round_self_requeued", 5467, { head_sha: "same-head" });
    expect(store.selfRequeueCount(5467, "same-head")).toBe(2);
    store.logEvent("round_fanout_started", 5467, { head_sha: "same-head", round_no: 3 });
    expect(store.selfRequeueCount(5467, "same-head")).toBe(0);
    store.logEvent("round_self_requeued", 5467, { head_sha: "same-head" });
    expect(store.selfRequeueCount(5467, "same-head")).toBe(1);
  });

  it("records fanout progress and its budget-reset event together, or neither", () => {
    store.upsertPr(prRow(5471, { state: "reviewing", head_sha: "fanout-head" }));
    const roundId = store.startRound(5471, "re-review", ["pass-baseline", "pass-validate"], 75);
    const roundNo = store.roundsFor(5471)[0]!.round_no;
    store.stampPostingKey(roundId, `v1:5471:${roundNo}:fanout-head`);
    store.createSessionCommand({
      id: "cmd-fanout",
      pr: 5471,
      session: "pr-5471",
      kind: "round",
      round_no: roundNo,
      payload_sha256: "f".repeat(64),
      payload_path: "/payload/cmd-fanout.md",
      inject_path: "/inject/cmd-fanout.md",
      next_check_at: T0.toISOString(),
    });
    store.logEvent("round_self_requeued", 5471, { head_sha: "fanout-head" });
    const startedAt = "2026-08-13T09:05:00.000Z";
    // The event insert fails after the stamp's UPDATE: the stamp must not
    // commit alone, or the next scan sees it set and never writes the event.
    const spy = vi.spyOn(store, "logEvent").mockImplementationOnce(() => {
      throw new Error("SQLITE_FULL");
    });
    expect(() => store.recordRoundFanoutStarted(roundId, "cmd-fanout", startedAt)).toThrow(
      /SQLITE_FULL/,
    );
    spy.mockRestore();
    expect(store.roundsFor(5471)[0]!.fanout_started_at ?? null).toBeNull();
    expect(store.selfRequeueCount(5471, "fanout-head")).toBe(1);

    expect(store.recordRoundFanoutStarted(roundId, "cmd-fanout", startedAt)).toBe(true);
    expect(store.selfRequeueCount(5471, "fanout-head")).toBe(0);
  });

  it(
    "keeps permanent same-head failure on finite exponential backoff capped at six hours",
    { timeout: HEAVY_TIMEOUT_MS },
    () => {
      const delays = [15, 30, 60, 120, 240, 360, 360, 360];
      for (const [epoch, delay] of delays.entries()) {
        const pr = 5600 + epoch;
        const head = `permanent-${epoch}`;
        store.upsertPr(prRow(pr, { state: "reviewing", head_sha: head }));
        const roundId = store.startRound(pr, "re-review", ["pass-baseline", "pass-validate"], 75);
        store.stampPostingKey(roundId, `v1:${pr}:1:${head}`);
        store.recordRoundRecoveryInstruction({
          pr,
          target_round_no: 1,
          target_head_sha: head,
          stage: "first_pass_start",
          source_incident_id: `older-${epoch}`,
          source_command_id: `older-${epoch}`,
          source_round_no: 0,
          immediate_attempt: 2,
          retry_epoch: epoch,
        });
        store.createSessionCommand({
          id: `permanent-cmd-${epoch}`,
          pr,
          session: `pr-${pr}`,
          kind: "round",
          round_no: 1,
          payload_sha256: "f".repeat(64),
          payload_path: `/payload/permanent-${epoch}.md`,
          inject_path: `/inject/permanent-${epoch}.md`,
          next_check_at: T0.toISOString(),
        });
        store.failPendingSessionCommand(`permanent-cmd-${epoch}`, "provider still unavailable");
        store.markRoundCancelled(roundId, "provider still unavailable", "infrastructure_failure");
        const failure = store.openReviewFailure({
          pr,
          command_id: `permanent-cmd-${epoch}`,
          round_id: roundId,
          round_no: 1,
          head_sha: head,
          stage: "first_pass_start",
          detail: "provider still unavailable",
          attempts: 2,
          retry_cap: 2,
        });
        expect(failure).toMatchObject({
          retry_epoch: epoch,
          next_action: "retry_wait",
          work_owed: 1,
        });
        expect(failure.next_retry_at).toBe(new Date(T0.getTime() + delay * 60_000).toISOString());
      }
      const snapshot = buildStatusSnapshot(store, false, undefined, now);
      expect(snapshot.pipeline).toMatchObject({ healthy: false, failed_loud: delays.length });
      expect(snapshot.pipeline!.causes.every((cause) => cause.next_retry_at !== undefined)).toBe(
        true,
      );
    },
  );

  it(
    "reconstructs due pre-fanout retry debt after a process restart",
    { timeout: HEAVY_TIMEOUT_MS },
    () => {
      const root = mkdtempSync(join(tmpdir(), "qcr-ft0406-restart-"));
      const db = join(root, "state.db");
      const first = new StateStore(db, now);
      try {
        first.upsertPr(prRow(5469, { state: "reviewing", head_sha: "restart-head" }));
        const roundId = first.startRound(5469, "re-review", ["pass-baseline", "pass-validate"], 75);
        first.stampPostingKey(roundId, "v1:5469:1:restart-head");
        first.createSessionCommand({
          id: "cmd-restart",
          pr: 5469,
          session: "pr-5469",
          kind: "round",
          round_no: 1,
          payload_sha256: "d".repeat(64),
          payload_path: "/payload/restart.md",
          inject_path: "/inject/restart.md",
          next_check_at: T0.toISOString(),
        });
        first.failPendingSessionCommand("cmd-restart", "no planned pass");
        first.markRoundCancelled(roundId, "no planned pass", "infrastructure_failure");
        const failure = first.openReviewFailure({
          pr: 5469,
          command_id: "cmd-restart",
          round_id: roundId,
          round_no: 1,
          head_sha: "restart-head",
          stage: "first_pass_start",
          detail: "no planned pass",
          attempts: 2,
          retry_cap: 2,
        });
        expect(failure.next_retry_at).toBe("2026-08-13T09:15:00.000Z");
      } finally {
        first.close();
      }

      clock = new Date("2026-08-13T09:15:00.000Z");
      const second = new StateStore(db, now);
      try {
        expect(second.activateDueReviewFailureRetries(clock.toISOString())).toEqual([
          expect.objectContaining({
            pr: 5469,
            target_head_sha: "restart-head",
            target_round_no: 2,
          }),
        ]);
        expect(second.getPr(5469)).toMatchObject({ state: "queued", head_sha: "restart-head" });
        expect(second.roundRecoveryInstruction(5469, 2)).toMatchObject({
          source_incident_id: "review-failure:cmd-restart",
          source_command_id: "cmd-restart",
          retry_epoch: 1,
        });
      } finally {
        second.close();
        rmSync(root, { recursive: true, force: true });
      }
    },
  );

  it("keeps a pre-fanout round with an executed/ambiguous preflight mutation out of automatic retry", () => {
    for (const [pr, preflight] of [
      [5470, "executed"],
      [5471, "ambiguous"],
      [5472, "unknown"],
    ] as const) {
      store.upsertPr(prRow(pr, { state: "reviewing", head_sha: `head-${pr}` }));
      const roundId = store.startRound(pr, "re-review", ["pass-data-safety"], 75);
      store.stampPostingKey(roundId, `v1:${pr}:1:head-${pr}`);
      if (preflight === "unknown") {
        // Legacy rows with no preflight state migrate to unknown and remain
        // operator-owned because their preflight publication cannot be proven.
        store.db
          .prepare("UPDATE rounds SET preflight_posting_state='unknown' WHERE id=?")
          .run(roundId);
      } else {
        store.recordRoundPreflightPosting(roundId, preflight);
      }
      store.createSessionCommand({
        id: `cmd-${pr}`,
        pr,
        session: `pr-${pr}`,
        kind: "round",
        round_no: 1,
        payload_sha256: "e".repeat(64),
        payload_path: `/payload/${pr}.md`,
        inject_path: `/inject/${pr}.md`,
        next_check_at: T0.toISOString(),
      });
      store.failPendingSessionCommand(`cmd-${pr}`, "no planned pass");
      store.markRoundCancelled(roundId, "no planned pass", "infrastructure_failure");
      expect(
        store.openReviewFailure({
          pr,
          command_id: `cmd-${pr}`,
          round_id: roundId,
          round_no: 1,
          head_sha: `head-${pr}`,
          stage: "first_pass_start",
          detail: "no planned pass",
          attempts: 2,
          retry_cap: 2,
        }),
      ).toMatchObject({ next_action: "operator_unwedge", next_retry_at: null });
    }
  });

  it("resets delayed backoff on a newer authoritative successor head", () => {
    store.upsertPr(prRow(5468, { state: "reviewing", head_sha: "old-head" }));
    const roundId = store.startRound(5468, "re-review", ["pass-baseline"], 75);
    store.stampPostingKey(roundId, "v1:5468:1:old-head");
    store.createSessionCommand({
      id: "cmd-old-head",
      pr: 5468,
      session: "pr-5468",
      kind: "round",
      round_no: 1,
      payload_sha256: "b".repeat(64),
      payload_path: "/payload/old.md",
      inject_path: "/inject/old.md",
      next_check_at: T0.toISOString(),
    });
    store.failPendingSessionCommand("cmd-old-head", "no pass");
    store.markRoundCancelled(roundId, "no pass", "infrastructure_failure");
    // This failed round itself came from delayed generation 2.
    store.recordRoundRecoveryInstruction({
      pr: 5468,
      target_round_no: 1,
      target_head_sha: "old-head",
      stage: "first_pass_start",
      source_incident_id: "review-failure:older",
      source_command_id: "older",
      source_round_no: 0,
      immediate_attempt: 2,
      retry_epoch: 2,
    });
    store.recordSuccessor({
      pr: 5468,
      predecessor_round_id: roundId,
      head_sha: "new-head",
      provenance: "human",
      reason: "push",
    });
    const failure = store.openReviewFailure({
      pr: 5468,
      command_id: "cmd-old-head",
      round_id: roundId,
      round_no: 1,
      head_sha: "old-head",
      stage: "first_pass_start",
      detail: "no pass",
      attempts: 2,
      retry_cap: 2,
    });
    expect(failure).toMatchObject({ retry_epoch: 2, next_retry_at: "2026-08-13T10:00:00.000Z" });

    clock = new Date("2026-08-13T10:00:00.000Z");
    expect(store.activateDueReviewFailureRetries(clock.toISOString())[0]).toMatchObject({
      target_head_sha: "new-head",
      retry_epoch: 0,
    });
    expect(store.getPr(5468)).toMatchObject({
      state: "queued",
      head_sha: "new-head",
      trigger_provenance: "human",
    });
  });

  it("lets operator recovery win the due-sweep race while preserving fanout-first behavior", () => {
    store.upsertPr(prRow(5469, { state: "reviewing", head_sha: "head" }));
    const roundId = store.startRound(5469, "re-review", ["pass-baseline"], 75);
    store.createSessionCommand({
      id: "cmd-u",
      pr: 5469,
      session: "pr-5469",
      kind: "round",
      round_no: 1,
      payload_sha256: "c".repeat(64),
      payload_path: "/payload/u.md",
      inject_path: "/inject/u.md",
      next_check_at: T0.toISOString(),
    });
    store.failPendingSessionCommand("cmd-u", "no pass");
    store.markRoundCancelled(roundId, "no pass", "infrastructure_failure");
    store.openReviewFailure({
      pr: 5469,
      command_id: "cmd-u",
      round_id: roundId,
      round_no: 1,
      head_sha: "head",
      stage: "first_pass_start",
      detail: "no pass",
      attempts: 2,
      retry_cap: 2,
    });

    expect(store.recoverReviewFailure(5469, "operator-rerun")).toMatchObject({ work_owed: 0 });
    expect(store.roundRecoveryInstruction(5469, 2)).toMatchObject({
      source_incident_id: "review-failure:cmd-u",
      source_command_id: "cmd-u",
      stage: "first_pass_start",
    });
    clock = new Date("2026-08-13T12:00:00.000Z");
    expect(store.activateDueReviewFailureRetries(clock.toISOString())).toEqual([]);
  });

  it("keeps non-prepass exhausted work owed until explicit operator recovery and projects pipeline health", () => {
    store.upsertPr(prRow(5408, { state: "reviewing", head_sha: "abc123" }));
    const roundId = store.startRound(5408, "re-review", ["pass-baseline"], 75);
    const failure = store.openReviewFailure({
      pr: 5408,
      command_id: "cmd-5408",
      round_id: roundId,
      round_no: 1,
      head_sha: "abc123",
      stage: "running_hard_bound",
      detail: "fixed bound exhausted",
      attempts: 2,
      retry_cap: 2,
    });

    expect(failure).toMatchObject({ work_owed: 1, next_action: "operator_unwedge" });
    expect(store.getPr(5408)?.state).toBe("queued");
    expect(store.openReviewFailure(5408)?.incident_id).toBe("review-failure:cmd-5408");
    const snap = buildStatusSnapshot(
      store,
      false,
      undefined,
      now,
      undefined,
      undefined,
      undefined,
      undefined,
      {
        healthy: true,
        stale_after_s: 180,
        last_attempt_at: T0.toISOString(),
        last_success_at: T0.toISOString(),
        last_error_at: null,
        last_error: null,
      },
    );
    expect(snap.pipeline).toMatchObject({ healthy: false, failed_loud: 1 });
    expect(snap.pipeline?.causes[0]).toMatchObject({
      key: "review-failure:cmd-5408",
      pr: 5408,
      stage: "running_hard_bound",
    });
    expect(snap.prs.find((pr) => pr.number === 5408)?.review_failure).toMatchObject({
      incident_id: "review-failure:cmd-5408",
    });

    expect(store.recoverReviewFailure(5408, "operator-rerun")?.work_owed).toBe(0);
    expect(store.openReviewFailure(5408)).toBeUndefined();
    const recovered = buildStatusSnapshot(
      store,
      false,
      undefined,
      now,
      undefined,
      undefined,
      undefined,
      undefined,
      {
        healthy: true,
        stale_after_s: 180,
        last_attempt_at: T0.toISOString(),
        last_success_at: T0.toISOString(),
        last_error_at: null,
        last_error: null,
      },
    );
    expect(recovered.pipeline?.recoveries).toEqual([
      {
        key: "review-failure:cmd-5408",
        pr: 5408,
        recovered_at: T0.toISOString(),
        recovery: "operator-rerun",
      },
    ]);
  });

  it("atomically terminalizes the exact failed command and matching debt for a closed PR", () => {
    store.upsertPr(prRow(5408, { state: "closed", head_sha: "abc123" }));
    store.createSessionCommand({
      id: "cmd-5408",
      pr: 5408,
      session: "pr-5408",
      kind: "wake",
      round_no: null,
      payload_sha256: "hash",
      payload_path: "/payload/cmd-5408.md",
      inject_path: "/inject/cmd-5408.md",
      next_check_at: T0.toISOString(),
    });
    store.failPendingSessionCommand("cmd-5408", "fixed bound exhausted");
    store.openReviewFailure({
      pr: 5408,
      command_id: "cmd-5408",
      round_id: null,
      round_no: null,
      head_sha: "abc123",
      stage: "session_command",
      detail: "fixed bound exhausted",
      attempts: 2,
      retry_cap: 2,
    });

    expect(
      store.resolveTerminalReviewFailure({
        pr: 5408,
        incident_id: "review-failure:cmd-5408",
        command_id: "cmd-5408",
        head_sha: "abc123",
        disposition: "closed",
      }),
    ).toMatchObject({
      ok: true,
      disposition: "closed",
      incident_id: "review-failure:cmd-5408",
      command_id: "cmd-5408",
    });

    expect(store.getSessionCommand("cmd-5408")).toMatchObject({
      status: "cancelled",
      owner_token: null,
    });
    expect(store.openReviewFailure(5408)).toBeUndefined();
    expect(store.recentReviewRecoveries("2026-01-01T00:00:00.000Z")[0]).toMatchObject({
      incident_id: "review-failure:cmd-5408",
      work_owed: 0,
      recovery: "terminal-closed",
    });
    const terminalEvent = store
      .eventsOn("2026-08-13")
      .find((event) => event.kind === "terminal_review_failure_resolved");
    expect(terminalEvent).toBeDefined();
    expect(JSON.parse(terminalEvent!.payload!)).toEqual({
      incident_id: "review-failure:cmd-5408",
      command_id: "cmd-5408",
      head_sha: "abc123",
      disposition: "closed",
      command_status: "cancelled",
    });
  });

  it.each(["failed", "acked"] as const)(
    "resolves a %s terminal round command after its round is cancelled",
    (commandStatus) => {
      store.upsertPr(prRow(5426, { state: "reviewing", head_sha: "posted-head" }));
      const roundId = store.startRound(5426, "re-review", [], 75);
      const roundNo = store.roundsFor(5426)[0]!.round_no;
      store.createSessionCommand({
        id: "cmd-posting",
        pr: 5426,
        session: "pr-5426",
        kind: "round",
        round_no: roundNo,
        payload_sha256: "hash",
        payload_path: "/payload/posting.md",
        inject_path: "/inject/posting.md",
        next_check_at: T0.toISOString(),
      });
      if (commandStatus === "failed")
        store.failPendingSessionCommand("cmd-posting", "posting receipt absent");
      else {
        store.claimSessionCommand("cmd-posting", "bridge", T0.toISOString());
        store.markSessionCommandStarted("cmd-posting", "bridge", T0.toISOString());
        expect(store.ackSettledSessionCommand("cmd-posting")).toBe(true);
      }
      store.markRoundCancelled(roundId, "posting receipt absent", "infrastructure_failure");
      store.upsertPr(prRow(5426, { state: "closed", head_sha: "posted-head" }));
      store.openReviewFailure({
        pr: 5426,
        command_id: "cmd-posting",
        round_id: roundId,
        round_no: roundNo,
        head_sha: "posted-head",
        stage: "posting_receipt",
        detail: "receipt absent",
        attempts: 1,
        retry_cap: 0,
      });

      expect(
        store.resolveTerminalReviewFailure({
          pr: 5426,
          incident_id: "review-failure:cmd-posting",
          command_id: "cmd-posting",
          head_sha: "posted-head",
          disposition: "closed",
        }),
      ).toMatchObject({
        ok: true,
        command_status: commandStatus === "acked" ? "acked" : "cancelled",
      });
      expect(store.openReviewFailure(5426)).toBeUndefined();
      expect(store.getSessionCommand("cmd-posting")?.status).toBe(
        commandStatus === "acked" ? "acked" : "cancelled",
      );
      expect(
        store.resolveTerminalReviewFailure({
          pr: 5426,
          incident_id: "review-failure:cmd-posting",
          command_id: "cmd-posting",
          head_sha: "posted-head",
          disposition: "closed",
        }),
      ).toMatchObject({ ok: true, already_resolved: true });
    },
  );

  it("resolves an exact absent-PR debt idempotently without inventing PR state", () => {
    store.createSessionCommand({
      id: "cmd-synthetic",
      pr: 999902,
      session: "pr-999902",
      kind: "wake",
      round_no: null,
      payload_sha256: "hash",
      payload_path: "/payload/synthetic.md",
      inject_path: "/inject/synthetic.md",
      next_check_at: T0.toISOString(),
    });
    store.failPendingSessionCommand("cmd-synthetic", "synthetic fixture exhausted");
    store.openReviewFailure({
      pr: 999902,
      command_id: "cmd-synthetic",
      head_sha: "",
      stage: "session_command",
      detail: "synthetic fixture exhausted",
      attempts: 2,
      retry_cap: 2,
    });
    const input = {
      pr: 999902,
      incident_id: "review-failure:cmd-synthetic",
      command_id: "cmd-synthetic",
      head_sha: "",
      disposition: "absent" as const,
    };

    expect(store.resolveTerminalReviewFailure(input)).toMatchObject({
      ok: true,
      already_resolved: false,
    });
    expect(store.resolveTerminalReviewFailure(input)).toMatchObject({
      ok: true,
      already_resolved: true,
    });
    expect(store.getPr(999902)).toBeUndefined();
    expect(
      store
        .eventsOn("2026-08-13")
        .filter((event) => event.kind === "terminal_review_failure_resolved"),
    ).toHaveLength(1);
  });

  it("refuses changed identity or contradictory live ownership without partial cleanup", () => {
    store.upsertPr(prRow(5408, { state: "closed", head_sha: "abc123" }));
    store.createSessionCommand({
      id: "cmd-target",
      pr: 5408,
      session: "pr-5408",
      kind: "wake",
      round_no: null,
      payload_sha256: "target",
      payload_path: "/payload/target.md",
      inject_path: "/inject/target.md",
      next_check_at: T0.toISOString(),
    });
    store.failPendingSessionCommand("cmd-target", "target failed");
    store.openReviewFailure({
      pr: 5408,
      command_id: "cmd-target",
      head_sha: "abc123",
      stage: "session_command",
      detail: "target failed",
      attempts: 2,
      retry_cap: 2,
    });
    const base = {
      pr: 5408,
      incident_id: "review-failure:cmd-target",
      command_id: "cmd-target",
      head_sha: "abc123",
      disposition: "closed" as const,
    };

    expect(store.resolveTerminalReviewFailure({ ...base, head_sha: "stale" })).toMatchObject({
      ok: false,
    });
    store.createSessionCommand({
      id: "new-owner",
      pr: 5408,
      session: "pr-5408",
      kind: "wake",
      round_no: null,
      payload_sha256: "new",
      payload_path: "/payload/new.md",
      inject_path: "/inject/new.md",
      next_check_at: T0.toISOString(),
    });
    expect(store.resolveTerminalReviewFailure(base)).toMatchObject({
      ok: false,
      reason: expect.stringContaining("active command"),
    });
    expect(store.getSessionCommand("cmd-target")?.status).toBe("failed");
    expect(store.openReviewFailure(5408)?.work_owed).toBe(1);
  });

  it("refuses an active command for the PR even if its session name is malformed", () => {
    store.upsertPr(prRow(5408, { state: "closed", head_sha: "abc123" }));
    store.createSessionCommand({
      id: "cmd-target",
      pr: 5408,
      session: "pr-5408",
      kind: "wake",
      round_no: null,
      payload_sha256: "target",
      payload_path: "/payload/target.md",
      inject_path: "/inject/target.md",
      next_check_at: T0.toISOString(),
    });
    store.failPendingSessionCommand("cmd-target", "target failed");
    store.openReviewFailure({
      pr: 5408,
      command_id: "cmd-target",
      head_sha: "abc123",
      stage: "session_command",
      detail: "target failed",
      attempts: 2,
      retry_cap: 2,
    });
    store.createSessionCommand({
      id: "wrong-session-owner",
      pr: 5408,
      session: "overseer",
      kind: "wake",
      round_no: null,
      payload_sha256: "other",
      payload_path: "/payload/other.md",
      inject_path: "/inject/other.md",
      next_check_at: T0.toISOString(),
    });

    expect(
      store.resolveTerminalReviewFailure({
        pr: 5408,
        incident_id: "review-failure:cmd-target",
        command_id: "cmd-target",
        head_sha: "abc123",
        disposition: "closed",
      }),
    ).toMatchObject({ ok: false, reason: expect.stringContaining("active command") });
    expect(store.getSessionCommand("cmd-target")?.status).toBe("failed");
    expect(store.openReviewFailure(5408)?.work_owed).toBe(1);
  });

  it("refuses a failure whose round identity does not resolve exactly", () => {
    store.upsertPr(prRow(5426, { state: "reviewing", head_sha: "abc123" }));
    const roundId = store.startRound(5426, "re-review", [], 75);
    const roundNo = store.roundsFor(5426)[0]!.round_no;
    store.createSessionCommand({
      id: "cmd-round",
      pr: 5426,
      session: "pr-5426",
      kind: "round",
      round_no: roundNo,
      payload_sha256: "round",
      payload_path: "/payload/round.md",
      inject_path: "/inject/round.md",
      next_check_at: T0.toISOString(),
    });
    store.failPendingSessionCommand("cmd-round", "round failed");
    store.markRoundCancelled(roundId, "round failed", "infrastructure_failure");
    store.upsertPr(prRow(5426, { state: "closed", head_sha: "abc123" }));
    store.openReviewFailure({
      pr: 5426,
      command_id: "cmd-round",
      round_id: roundId + 999,
      round_no: roundNo,
      head_sha: "abc123",
      stage: "posting_receipt",
      detail: "round failed",
      attempts: 1,
      retry_cap: 0,
    });

    expect(
      store.resolveTerminalReviewFailure({
        pr: 5426,
        incident_id: "review-failure:cmd-round",
        command_id: "cmd-round",
        head_sha: "abc123",
        disposition: "closed",
      }),
    ).toMatchObject({ ok: false, reason: expect.stringContaining("round identity") });
    expect(store.getSessionCommand("cmd-round")?.status).toBe("failed");
    expect(store.openReviewFailure(5426)?.work_owed).toBe(1);
  });

  it("refuses outstanding held work instead of erasing it", () => {
    store.upsertPr(prRow(5408, { state: "closed", head_sha: "abc123" }));
    store.createSessionCommand({
      id: "cmd-target",
      pr: 5408,
      session: "pr-5408",
      kind: "wake",
      round_no: null,
      payload_sha256: "target",
      payload_path: "/payload/target.md",
      inject_path: "/inject/target.md",
      next_check_at: T0.toISOString(),
    });
    store.failPendingSessionCommand("cmd-target", "target failed");
    store.openReviewFailure({
      pr: 5408,
      command_id: "cmd-target",
      head_sha: "abc123",
      stage: "session_command",
      detail: "target failed",
      attempts: 2,
      retry_cap: 2,
    });
    store.holdWake(5408, "author reply", "author_reply");

    expect(
      store.resolveTerminalReviewFailure({
        pr: 5408,
        incident_id: "review-failure:cmd-target",
        command_id: "cmd-target",
        head_sha: "abc123",
        disposition: "closed",
      }),
    ).toMatchObject({ ok: false, reason: expect.stringContaining("held wake") });
    expect(store.heldWakes(5408)).toHaveLength(1);
    expect(store.getSessionCommand("cmd-target")?.status).toBe("failed");
  });

  it("refuses a second failed owner even under a malformed session name", () => {
    store.upsertPr(prRow(5408, { state: "closed", head_sha: "abc123" }));
    const failed = (id: string, session: string) => {
      store.createSessionCommand({
        id,
        pr: 5408,
        session,
        kind: "wake",
        round_no: null,
        payload_sha256: id,
        payload_path: `/payload/${id}.md`,
        inject_path: `/inject/${id}.md`,
        next_check_at: T0.toISOString(),
      });
      store.failPendingSessionCommand(id, `${id} failed`);
    };
    failed("cmd-target", "pr-5408");
    failed("legacy-failed", "overseer");
    store.openReviewFailure({
      pr: 5408,
      command_id: "cmd-target",
      head_sha: "abc123",
      stage: "session_command",
      detail: "target failed",
      attempts: 2,
      retry_cap: 2,
    });

    expect(
      store.resolveTerminalReviewFailure({
        pr: 5408,
        incident_id: "review-failure:cmd-target",
        command_id: "cmd-target",
        head_sha: "abc123",
        disposition: "closed",
      }),
    ).toMatchObject({ ok: false, reason: expect.stringContaining("legacy-failed") });
    expect(store.openReviewFailure(5408)?.incident_id).toBe("review-failure:cmd-target");
    expect(store.getSessionCommand("cmd-target")?.status).toBe("failed");
  });

  it("refuses and preserves an outstanding successor obligation", () => {
    store.upsertPr(prRow(5408, { state: "reviewing", head_sha: "abc123" }));
    const predecessor = store.startRound(5408, "re-review", [], 75);
    store.markRoundCancelled(predecessor, "terminal predecessor", "head_moved");
    store.upsertPr(prRow(5408, { state: "closed", head_sha: "abc123" }));
    store.createSessionCommand({
      id: "cmd-target",
      pr: 5408,
      session: "pr-5408",
      kind: "wake",
      round_no: null,
      payload_sha256: "target",
      payload_path: "/payload/target.md",
      inject_path: "/inject/target.md",
      next_check_at: T0.toISOString(),
    });
    store.failPendingSessionCommand("cmd-target", "target failed");
    store.openReviewFailure({
      pr: 5408,
      command_id: "cmd-target",
      head_sha: "abc123",
      stage: "session_command",
      detail: "target failed",
      attempts: 2,
      retry_cap: 2,
    });
    store.recordSuccessor({
      pr: 5408,
      predecessor_round_id: predecessor,
      head_sha: "new-head",
      provenance: "system",
      reason: "push",
    });

    expect(
      store.resolveTerminalReviewFailure({
        pr: 5408,
        incident_id: "review-failure:cmd-target",
        command_id: "cmd-target",
        head_sha: "abc123",
        disposition: "closed",
      }),
    ).toMatchObject({ ok: false, reason: expect.stringContaining("successor obligation") });
    expect(store.successorFor(5408)).toMatchObject({
      head_sha: "new-head",
      predecessor_round_id: predecessor,
    });
    expect(store.getSessionCommand("cmd-target")?.status).toBe("failed");
  });

  it("does not let a stale verdict clear newer failed work", () => {
    store.upsertPr(prRow(5408, { state: "reviewing", head_sha: "new" }));
    const roundId = store.startRound(5408, "re-review", [], 75);
    store.markRoundCancelled(roundId, "failed", "infrastructure_failure");
    store.openReviewFailure({
      pr: 5408,
      command_id: "cmd-new",
      round_id: roundId,
      round_no: 2,
      head_sha: "new",
      stage: "command_start",
      detail: "no start",
      attempts: 2,
      retry_cap: 2,
    });

    expect(
      store.recoverReviewFailure(5408, "stale-verdict", { round_no: 1, head_sha: "old" }),
    ).toBeUndefined();
    expect(store.openReviewFailure(5408)?.incident_id).toBe("review-failure:cmd-new");
  });

  it("makes supervisor failure pipeline-unhealthy even with no failed review", () => {
    const snap = buildStatusSnapshot(
      store,
      false,
      undefined,
      now,
      undefined,
      undefined,
      undefined,
      undefined,
      {
        healthy: false,
        stale_after_s: 180,
        last_attempt_at: T0.toISOString(),
        last_success_at: null,
        last_error_at: T0.toISOString(),
        last_error: "scan hung",
      },
    );
    expect(snap.pipeline).toMatchObject({ healthy: false, failed_loud: 0 });
    expect(snap.pipeline?.causes[0]).toMatchObject({ key: "round-stage-supervisor", pr: null });
  });

  it("operator recovery keeps a head the PR moved to while queued, with no successor recorded", () => {
    store.upsertPr(prRow(5470, { state: "reviewing", head_sha: "failed-head" }));
    const roundId = store.startRound(5470, "re-review", ["pass-baseline"], 75);
    store.openReviewFailure({
      pr: 5470,
      command_id: "cmd-5470",
      round_id: roundId,
      round_no: 1,
      head_sha: "failed-head",
      stage: "running_hard_bound",
      detail: "fixed bound exhausted",
      attempts: 2,
      retry_cap: 2,
    });
    // A push reconciled while the PR sits queued moves its head; with no
    // round running, no successor obligation is recorded.
    store.upsertPr(prRow(5470, { state: "queued", head_sha: "pushed-head" }));
    expect(store.successorFor(5470)).toBeUndefined();

    expect(store.recoverReviewFailure(5470, "operator-rerun")?.work_owed).toBe(0);
    expect(store.getPr(5470)).toMatchObject({ state: "queued", head_sha: "pushed-head" });
  });
});

describe("a transient failure with nothing posted waits on the automatic retry ladder", () => {
  /** A finished round of `pr` whose command failed and whose round ended, as
   * every failure path leaves it before it opens the debt. */
  function failedRound(
    pr: number,
    over: {
      preflight?: "none" | "dryrun" | "refused" | "executed" | "ambiguous";
      posted?: boolean;
      head?: string;
    } = {},
  ): { roundId: number; roundNo: number; commandId: string } {
    const head = over.head ?? `head-${pr}`;
    store.upsertPr(prRow(pr, { state: "reviewing", head_sha: head }));
    const roundId = store.startRound(pr, "re-review", ["pass-baseline"], 75);
    const roundNo = store.roundsFor(pr).find((r) => r.id === roundId)!.round_no;
    store.stampPostingKey(roundId, `v1:${pr}:${roundNo}:${head}`);
    if (over.preflight && over.preflight !== "none")
      store.recordRoundPreflightPosting(roundId, over.preflight);
    if (over.posted)
      store.confirmRoundPosting(roundId, {
        posting_key: `v1:${pr}:${roundNo}:${head}`,
        actual_event: "APPROVE",
        gh_review_id: 77,
        gh_commit_id: head,
        confirmed_at: clock.toISOString(),
      });
    const commandId = `cmd-${pr}-${roundNo}`;
    store.createSessionCommand({
      id: commandId,
      pr,
      session: `pr-${pr}`,
      kind: "round",
      round_no: roundNo,
      payload_sha256: "f".repeat(64),
      payload_path: `/payload/${commandId}.md`,
      inject_path: `/inject/${commandId}.md`,
      next_check_at: clock.toISOString(),
    });
    store.failPendingSessionCommand(commandId, "the provider failed the turn: 429");
    store.markRoundCancelled(roundId, "provider unavailable", "infrastructure_failure");
    return { roundId, roundNo, commandId };
  }

  const open = (
    pr: number,
    r: { roundId: number; roundNo: number; commandId: string },
    over: Partial<OpenReviewFailureInput> = {},
  ) =>
    store.openReviewFailure({
      pr,
      command_id: r.commandId,
      round_id: r.roundId,
      round_no: r.roundNo,
      head_sha: `head-${pr}`,
      stage: "running_hard_bound",
      detail: "exhausted",
      attempts: 2,
      retry_cap: 2,
      cause: "infrastructure_exhausted",
      nothing_posted: true,
      ...over,
    });

  // MUTATION: drop `transient` from `automatic` in openReviewFailure — every
  // stage but first_pass_start goes back to operator_unwedge; this fails.
  it.each([
    ["running_hard_bound", "infrastructure_exhausted"],
    ["command_start", "infrastructure_exhausted"],
    ["round_deadline", "infrastructure_exhausted"],
    ["provider_unavailable", "provider_transient"],
    ["posting_receipt", "posting_unconfirmed"],
    ["posting_receipt", "posting_exhausted_unposted"],
  ] as const)(
    "at stage %s, cause %s, the debt waits 15 minutes for its automatic retry",
    (stage, cause) => {
      const r = failedRound(5600);
      expect(open(5600, r, { stage, cause })).toMatchObject({
        work_owed: 1,
        stage,
        next_action: "retry_wait",
        retry_epoch: 0,
        next_retry_at: "2026-08-13T09:15:00.000Z",
      });
      // Loud all the while: the FAILED_LOUD event carries the cause.
      const loud = store
        .eventsOn("2026-08-13")
        .filter((e) => e.kind === "review_failed_loud")
        .map((e) => JSON.parse(e.payload!));
      expect(loud.at(-1)).toMatchObject({ cause, next_action: "retry_wait" });
    },
  );

  // MUTATION: drop the preflight / posted_at / gh_review_id checks from
  // transientRetryProven — a round that may have posted retries itself; this fails.
  it("anything that may have posted, or no cause, stays the operator's", () => {
    const cases: Array<[number, Parameters<typeof failedRound>[1], Parameters<typeof open>[2]]> = [
      [5601, { preflight: "executed" }, {}],
      [5602, { preflight: "ambiguous" }, {}],
      [5603, { posted: true }, {}],
      [5604, {}, { nothing_posted: false }],
      [5605, {}, { cause: undefined }],
    ];
    for (const [pr, round, over] of cases) {
      const r = failedRound(pr, round);
      expect(open(pr, r, over), String(pr)).toMatchObject({
        next_action: "operator_unwedge",
        next_retry_at: null,
      });
    }
  });

  it("is not granted to a failure whose command is not the round's", () => {
    const r = failedRound(5606);
    expect(open(5606, r, { command_id: "cmd-someone-else" })).toMatchObject({
      next_action: "operator_unwedge",
    });
  });

  // MUTATION: restore `failure.stage !== "first_pass_start"` as a refusal in
  // activateDueReviewFailureRetries — the due debt never activates; this fails.
  it("activates at any stage as ordinary queued work, binding no fanout-first instruction", () => {
    const r = failedRound(5607);
    const failure = open(5607, r);
    clock = new Date(failure.next_retry_at!);
    expect(store.activateDueReviewFailureRetries(clock.toISOString())).toEqual([
      expect.objectContaining({
        pr: 5607,
        stage: "running_hard_bound",
        target_round_no: r.roundNo + 1,
        retry_epoch: 1,
      }),
    ]);
    expect(store.openReviewFailure(5607)).toBeUndefined();
    expect(store.getSessionCommand(r.commandId)?.status).toBe("cancelled");
    expect(store.getPr(5607)).toMatchObject({ state: "queued", head_sha: "head-5607" });
    expect(store.roundRecoveryInstruction(5607, r.roundNo + 1)).toBeUndefined();
  });

  // MUTATION: make transientRetryEpoch always return 0 — the ladder never doubles; this fails.
  it("doubles the wait on each repeat at the same head, and a finished round resets it", () => {
    let r = failedRound(5608);
    clock = new Date(open(5608, r).next_retry_at!);
    store.activateDueReviewFailureRetries(clock.toISOString());

    r = failedRound(5608);
    const second = open(5608, r);
    expect(second).toMatchObject({ retry_epoch: 1 });
    expect(Date.parse(second.next_retry_at!) - clock.getTime()).toBe(30 * 60_000);
    clock = new Date(second.next_retry_at!);
    store.activateDueReviewFailureRetries(clock.toISOString());

    // A round that finishes is progress: the next failure starts the ladder again.
    const done = store.startRound(5608, "re-review", ["pass-baseline"], 75);
    store.finishRound(done, "APPROVE", null, "ok");
    r = failedRound(5608);
    expect(open(5608, r)).toMatchObject({ retry_epoch: 0 });
  });

  // MUTATION: compare the activation's target head with `failure.head_sha` in
  // activateDueReviewFailureRetries — the successor's head inherits the
  // predecessor's retry generation and its first failure waits 30 minutes;
  // this fails.
  it("keeps the failed round's head apart from the queued successor's", () => {
    const r = failedRound(5615);
    // A push moved the PR on while the round failed: the caller names the
    // successor's head, the newest owed.
    store.db.prepare("UPDATE pr_state SET head_sha='succ-head' WHERE number=5615").run();
    const first = open(5615, r, { head_sha: "succ-head" });
    expect(first).toMatchObject({ next_action: "retry_wait" });
    clock = new Date(first.next_retry_at!);
    expect(store.activateDueReviewFailureRetries(clock.toISOString())).toEqual([
      expect.objectContaining({ pr: 5615, target_head_sha: "succ-head", retry_epoch: 0 }),
    ]);

    // The successor's own first failure starts the ladder at 15 minutes.
    const b = failedRound(5615, { head: "succ-head" });
    const second = open(5615, b, { head_sha: "succ-head" });
    expect(second).toMatchObject({ head_sha: "succ-head", retry_epoch: 0 });
    expect(Date.parse(second.next_retry_at!) - clock.getTime()).toBe(15 * 60_000);
  });

  const park = (pr: number) =>
    store.recordWorkerFailure(pr, {
      commandId: "c",
      error: "the worker exited 1",
      at: clock.toISOString(),
      parkAfter: 1,
    });

  // MUTATION: drop `!this.isWorkerParked(arg.pr)` from `automatic` in
  // openReviewFailure — a parked PR is promised a retry no worker can run; this fails.
  it("a PR the worker breaker parked is the operator's at once", () => {
    const r = failedRound(5612);
    park(5612);
    expect(open(5612, r)).toMatchObject({ next_action: "operator_unwedge", next_retry_at: null });
  });

  // MUTATION: drop the isWorkerParked check from activateDueReviewFailureRetries —
  // the retry republishes work the park refuses to launch, again and again; this fails.
  it("a park set while the retry waited hands the incident to the operator when it falls due", () => {
    const r = failedRound(5613);
    const failure = open(5613, r);
    expect(failure.next_action).toBe("retry_wait");
    park(5613);
    clock = new Date(failure.next_retry_at!);
    expect(store.activateDueReviewFailureRetries(clock.toISOString())).toEqual([]);
    expect(store.openReviewFailure(5613)).toMatchObject({
      work_owed: 1,
      next_action: "operator_unwedge",
      next_retry_at: null,
    });
    expect(store.getSessionCommand(r.commandId)?.status).toBe("failed");
  });

  // MUTATION: read only the fanout-first instruction's epoch for a pre-fanout
  // stall in openReviewFailure (drop the transientRetryEpoch term) — the wait
  // falls back to 15 minutes when the failure class changes; this fails.
  it("the ladder's generation carries across a change of failure class at the same head", () => {
    let r = failedRound(5614);
    const first = open(5614, r, { stage: "provider_unavailable", cause: "provider_transient" });
    clock = new Date(first.next_retry_at!);
    store.activateDueReviewFailureRetries(clock.toISOString());

    // The successor stalls before its first lens: no fanout-first instruction
    // was bound to it (a provider retry binds none), yet it is the second
    // failure at this head with no round finished.
    r = failedRound(5614);
    const second = open(5614, r, { stage: "first_pass_start", cause: undefined });
    expect(second).toMatchObject({ next_action: "retry_wait", retry_epoch: 1 });
    expect(Date.parse(second.next_retry_at!) - clock.getTime()).toBe(30 * 60_000);
  });

  it("a failed wake retries by handing its own command back to the supervisor's replay", () => {
    store.upsertPr(prRow(5609, { state: "tracked", head_sha: "wake-head" }));
    store.createSessionCommand({
      id: "wake-5609",
      pr: 5609,
      session: "pr-5609",
      kind: "wake",
      round_no: null,
      payload_sha256: "d".repeat(64),
      payload_path: "/payload/wake-5609.md",
      inject_path: "/inject/wake-5609.md",
      next_check_at: clock.toISOString(),
    });
    store.failPendingSessionCommand(
      "wake-5609",
      "wake: the provider failed the turn: fetch failed",
    );
    store.db.prepare("UPDATE session_commands SET recovery_attempts=2 WHERE id='wake-5609'").run();
    const failure = store.openReviewFailure({
      pr: 5609,
      command_id: "wake-5609",
      round_id: null,
      round_no: null,
      head_sha: "wake-head",
      stage: "session_command",
      detail: "replays exhausted",
      attempts: 2,
      retry_cap: 2,
      cause: "provider_transient",
      nothing_posted: true,
    });
    expect(failure).toMatchObject({
      next_action: "retry_wait",
      next_retry_at: "2026-08-13T09:15:00.000Z",
    });
    // While the debt stands the command is never replayed.
    expect(store.dueSessionCommands("2026-08-13T10:00:00.000Z").map((c) => c.id)).toEqual([]);

    clock = new Date(failure.next_retry_at!);
    expect(store.activateDueReviewFailureRetries(clock.toISOString())).toEqual([
      expect.objectContaining({
        pr: 5609,
        target_round_no: null,
        replayed_command_id: "wake-5609",
        retry_epoch: 1,
      }),
    ]);
    expect(store.openReviewFailure(5609)).toBeUndefined();
    // The same obligation, its replay allowance reset and due now.
    expect(store.getSessionCommand("wake-5609")).toMatchObject({
      status: "failed",
      recovery_attempts: 0,
      next_check_at: clock.toISOString(),
    });
    expect(store.dueSessionCommands(clock.toISOString()).map((c) => c.id)).toEqual(["wake-5609"]);
  });

  // A conversation command that failed owes its author an answer, which its
  // own replay delivers: its incident holds the PR's next round, and queues
  // none. A round command's failure is review work and still queues.
  // MUTATION: drop the `owesReview` test from openReviewFailure's queue
  // publication — the PR moves to a system-queued review and this fails.
  it.each(["wake", "answer"] as const)(
    "a failed %s command's incident queues no review",
    (kind) => {
      store.upsertPr(prRow(5610, { state: "awaiting_author", head_sha: "conv-head" }));
      store.createSessionCommand({
        id: `${kind}-5610`,
        pr: 5610,
        session: "pr-5610",
        kind,
        round_no: null,
        payload_sha256: "e".repeat(64),
        payload_path: `/payload/${kind}-5610.md`,
        inject_path: `/inject/${kind}-5610.md`,
        next_check_at: clock.toISOString(),
      });
      store.failPendingSessionCommand(`${kind}-5610`, "fixed bound exhausted");
      store.openReviewFailure({
        pr: 5610,
        command_id: `${kind}-5610`,
        round_id: null,
        round_no: null,
        head_sha: "conv-head",
        stage: "session_command",
        detail: "replays exhausted",
        attempts: 2,
        retry_cap: 2,
      });
      expect(store.openReviewFailure(5610)).toMatchObject({ command_id: `${kind}-5610` });
      expect(store.getPr(5610)).toMatchObject({
        state: "awaiting_author",
        trigger_ts: null,
        trigger_provenance: null,
      });
    },
  );
});

describe("durable fresh-head successor obligation", () => {
  it("coalesces pushes to the newest head while preserving the earliest ask and human provenance", () => {
    store.upsertPr(prRow(5408, { state: "reviewing", head_sha: "old" }));
    const roundId = store.startRound(5408, "re-review", ["pass-baseline"], 75);
    store.recordSuccessor({
      pr: 5408,
      predecessor_round_id: roundId,
      head_sha: "new-1",
      provenance: "system",
      reason: "push",
    });
    clock = new Date(T0.getTime() + 60_000);
    store.recordSuccessor({
      pr: 5408,
      predecessor_round_id: roundId,
      head_sha: "new-2",
      provenance: "human",
      reason: "trigger",
    });

    expect(store.successorFor(5408)).toMatchObject({
      predecessor_round_id: roundId,
      head_sha: "new-2",
      provenance: "human",
      requested_at: T0.toISOString(),
    });
  });

  it("atomically promotes terminal predecessor work but retains the obligation until that head is decided", () => {
    store.upsertPr(prRow(5408, { state: "reviewing", head_sha: "old" }));
    const roundId = store.startRound(5408, "re-review", ["pass-baseline"], 75);
    store.recordSuccessor({
      pr: 5408,
      predecessor_round_id: roundId,
      head_sha: "new",
      provenance: "system",
      reason: "push",
    });
    expect(store.promoteSuccessor(5408)).toBe(false); // predecessor still owns the PR

    store.markRoundCancelled(roundId, "old head finished", "head_moved");
    expect(store.promoteSuccessor(5408)).toBe(true);
    expect(store.promoteSuccessor(5408)).toBe(false); // queue publication is idempotent
    expect(store.getPr(5408)).toMatchObject({
      state: "queued",
      head_sha: "new",
      trigger_provenance: "system",
    });
    expect(store.successorFor(5408)?.head_sha).toBe("new");

    expect(store.settleSuccessor(5408, "old")).toBe(false);
    expect(store.settleSuccessor(5408, "new")).toBe(true);
    expect(store.successorFor(5408)).toBeUndefined();
  });

  // The obligation is retained after it is promoted, until a verdict covers
  // its head. A person asking again at that head queues a request of their
  // own: dispatch runs a human request in full, while a system re-trigger at
  // an unchanged head is skipped with its triggers consumed — so promotion
  // must never turn the person's request back into the system's.
  // MUTATION: stamp `successor.requested_at`/`successor.provenance` over a
  // queued human request in promoteSuccessor again — this fails.
  it("never turns a fresh human request at the head back into the system's", () => {
    store.upsertPr(prRow(5408, { state: "reviewing", head_sha: "old" }));
    const roundId = store.startRound(5408, "re-review", ["pass-baseline"], 75);
    store.recordSuccessor({
      pr: 5408,
      predecessor_round_id: roundId,
      head_sha: "new",
      provenance: "system",
      reason: "push",
    });
    store.markRoundCancelled(roundId, "old head finished", "head_moved");
    expect(store.promoteSuccessor(5408)).toBe(true);
    // Its round ended with no verdict; the obligation stands, the PR is tracked.
    store.upsertPr(prRow(5408, { state: "tracked", head_sha: "new" }));
    clock = new Date(T0.getTime() + 10 * 60_000);
    const asked = clock.toISOString();
    store.upsertPr(
      prRow(5408, {
        state: "queued",
        head_sha: "new",
        trigger_ts: asked,
        trigger_provenance: "human",
      }),
    );

    store.promoteSuccessor(5408);
    expect(store.getPr(5408)).toMatchObject({
      state: "queued",
      head_sha: "new",
      trigger_ts: asked,
      trigger_provenance: "human",
    });
    expect(store.successorFor(5408)?.head_sha).toBe("new");
  });

  // The same rule where a failure publishes the queue: a waiting human
  // request keeps its identity even when a successor is owed.
  // MUTATION: restore `!successor &&` in openReviewFailure's keepQueuedHuman —
  // the failure stamps the successor's system identity over it and this fails.
  it("a failure's queue publication keeps a waiting human request beside an owed successor", () => {
    store.upsertPr(prRow(5411, { state: "reviewing", head_sha: "old" }));
    const roundId = store.startRound(5411, "re-review", ["pass-baseline"], 75);
    store.recordSuccessor({
      pr: 5411,
      predecessor_round_id: roundId,
      head_sha: "new",
      provenance: "system",
      reason: "push",
    });
    store.markRoundCancelled(roundId, "old head finished", "head_moved");
    clock = new Date(T0.getTime() + 10 * 60_000);
    const asked = clock.toISOString();
    store.upsertPr(
      prRow(5411, {
        state: "queued",
        head_sha: "new",
        trigger_ts: asked,
        trigger_provenance: "human",
      }),
    );
    clock = new Date(T0.getTime() + 20 * 60_000);
    store.openReviewFailure({
      pr: 5411,
      round_id: roundId,
      round_no: 1,
      head_sha: "new",
      stage: "round_deadline",
      detail: "overdue",
      attempts: 1,
      retry_cap: 2,
    });
    expect(store.getPr(5411)).toMatchObject({
      state: "queued",
      head_sha: "new",
      trigger_ts: asked,
      trigger_provenance: "human",
    });
  });

  it("keeps a paused obligation durable and clears one on close", () => {
    store.upsertPr(prRow(5408, { state: "reviewing", head_sha: "old" }));
    const roundId = store.startRound(5408, "re-review", [], 75);
    store.recordSuccessor({
      pr: 5408,
      predecessor_round_id: roundId,
      head_sha: "new",
      provenance: "system",
      reason: "push",
    });
    store.markRoundCancelled(roundId, "done", "head_moved");
    store.pausePr(5408, { issuer: "operator", expires_at: null }, "test");
    expect(store.promoteSuccessor(5408)).toBe(false);
    expect(store.successorFor(5408)).toBeDefined();
    store.clearSuccessor(5408, "closed");
    expect(store.successorFor(5408)).toBeUndefined();
  });
});

describe("priorRoundCount semantics", () => {
  it('counts VERDICTED rounds only — "first" really means "never successfully reviewed"', () => {
    store.upsertPr(prRow(50));
    const one = store.startRound(50, "first", [], 45);
    store.markRoundCancelled(one, "orphaned — tmux session lost across a restart", "orphan_sweep");
    // A failed round must not age the PR — so
    // the SECOND round is still typed "first" and the nit cap stays off.
    expect(store.priorRoundCount(50)).toBe(0);

    const two = store.startRound(50, "first", [], 45);
    expect(store.roundsFor(50).map((r) => r.round_no)).toEqual([1, 2]);
    store.finishRound(two, "APPROVE", null);
    // Only now does the PR age. `round_no` is the ordinal; priorRoundCount is not.
    expect(store.priorRoundCount(50)).toBe(1);
  });
});
