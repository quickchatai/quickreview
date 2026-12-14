// The daemon-side read-only surfaces the TUI reads: `why --json`,
// `today --json`, `events --tail`, and the enriched status snapshot.
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { whyJson, todayJson } from "../src/cli.js";
import { StateStore, buildStatusSnapshot } from "../src/state.js";

let store: StateStore;
let tmp: string;

beforeEach(() => {
  store = new StateStore(":memory:");
  tmp = mkdtempSync(join(tmpdir(), "qcr-tui-"));
});

afterEach(() => {
  store.close();
  rmSync(tmp, { recursive: true, force: true });
});

const seedPr = (n: number) =>
  store.upsertPr({
    number: n,
    state: "reviewing",
    head_sha: "a2e380ff1122",
    title: "fix(crm): retry send_message",
    author: "someone",
    trigger_ts: "2026-08-13T14:02:00Z",
    stale_recheck: 0,
    migration_gate: 0,
  });

describe("whyJson", () => {
  it("reports an unknown PR honestly", () => {
    const payload = whyJson(store, 42, join(tmp, "none"));
    expect(payload.known).toBe(false);
    expect(payload.rounds).toEqual([]);
    expect(payload.spend_usd).toBe(0);
  });

  it("assembles header facts, rounds, spend and thread counts", () => {
    seedPr(5012);
    const r1 = store.startRound(5012, "initial", ["pass-baseline"], 45);
    store.finishRound(r1, "REQUEST_CHANGES", 0.8);
    store.startRound(5012, "rework", ["pass-validate"], 45);
    store.registerBotComment(1001, 5012);
    store.registerBotComment(1002, 5012);
    const payload = whyJson(store, 5012, join(tmp, "none"));
    expect(payload.known).toBe(true);
    expect(payload.state).toBe("reviewing");
    expect(payload).not.toHaveProperty("escalation_worthy"); // scrapped 2026-08-18
    expect(payload.stale_recheck).toBe(false);
    expect(payload.trigger_ts).toBe("2026-08-13T14:02:00Z");
    expect(payload.spend_usd).toBeCloseTo(0.8);
    expect(payload.rounds.map((r) => [r.round_no, r.verdict, r.status])).toEqual([
      [1, "REQUEST_CHANGES", "done"],
      [2, null, "running"],
    ]);
    // "open" needs GitHub resolution state the daemon does not mirror: it is
    // UNKNOWN (null), never the total dressed up as a count.
    expect(payload.threads).toEqual({ open: null, total: 2 });
    expect(payload.ledger).toBeUndefined();
  });

  // A thread is a root inline comment. The bot's reply in a thread it already
  // has, and a submitted review's own body, are registry rows and no thread.
  // MUTATION: count every bot_comments row of the PR again — this fails.
  it("counts a thread once, however often the bot replies in it", () => {
    seedPr(5013);
    store.startRound(5013, "initial", ["pass-baseline"], 45);
    store.registerBotComment(9001, 5013, "review");
    store.registerBotComment(1001, 5013, "review_comment");
    store.registerBotComment(1002, 5013, "review_comment");
    store.registerBotComment(1003, 5013, "review_comment", null, 1001);
    store.registerBotComment(1004, 5013, "review_comment", null, 1001);
    expect(whyJson(store, 5013, join(tmp, "none")).threads).toEqual({ open: null, total: 2 });
    // A reply first registered without its target (the webhook echo, the
    // registry backfill) is filled in when the daemon's own write names it.
    store.registerBotComment(1005, 5013, "review_comment");
    expect(whyJson(store, 5013, join(tmp, "none")).threads.total).toBe(3);
    store.registerBotComment(1005, 5013, "review_comment", null, 1002);
    expect(whyJson(store, 5013, join(tmp, "none")).threads.total).toBe(2);
    // …and a target once known is never cleared by a later bare write.
    store.registerBotComment(1005, 5013, "review_comment");
    expect(whyJson(store, 5013, join(tmp, "none")).threads.total).toBe(2);
  });

  it("includes the archived ledger when present", () => {
    seedPr(7);
    const archive = join(tmp, "pr-7");
    mkdirSync(archive, { recursive: true });
    writeFileSync(join(archive, "ledger.md"), "F1 [P1/0.9][delivery] tasks.py:88 open\n");
    const payload = whyJson(store, 7, archive);
    expect(payload.ledger).toContain("tasks.py:88");
    expect(payload.archive).toContain("ledger.md");
  });

  it("round-trips through JSON (the TUI's transport)", () => {
    seedPr(9);
    const payload = JSON.parse(JSON.stringify(whyJson(store, 9, join(tmp, "none"))));
    expect(payload.pr).toBe(9);
    expect(payload.title).toBe("fix(crm): retry send_message");
  });
});

describe("todayJson", () => {
  it("collects today's rounds, spend and events", () => {
    seedPr(5012);
    const r = store.startRound(5012, "initial", ["pass-baseline"], 45);
    store.finishRound(r, "APPROVE", 1.25);
    store.logEvent("verdict_applied", 5012, { verdict: "APPROVE" });
    const today = new Date().toISOString().slice(0, 10);
    const payload = todayJson(store, today);
    expect(payload.date).toBe(today);
    expect(payload.rounds).toHaveLength(1);
    expect(payload.spend_usd).toBeCloseTo(1.25);
    expect(payload.events).toHaveLength(1);
  });
});

// [ops] timezone defines whose calendar day the system runs on: `qcr today`
// counts the operations day, and its payload names the zone it counted in.
// MUTATION: select the day's rows by the UTC date prefix again — this fails.
describe("todayJson on the operations day", () => {
  it("counts the rounds and events of the zone's calendar day, and says which zone", () => {
    let t = new Date("2026-12-01T22:30:00Z"); // 23:30 on 1 Dec in Warsaw
    const zoned = new StateStore(":memory:", () => t);
    try {
      zoned.upsertPr({
        number: 7,
        state: "reviewing",
        head_sha: "a",
        title: "x",
        author: "someone",
        trigger_ts: null,
        stale_recheck: 0,
        migration_gate: 0,
      });
      const late = zoned.startRound(7, "initial", ["pass-baseline"], 45);
      zoned.finishRound(late, "APPROVE", 1);
      zoned.logEvent("late_1dec", 7);
      t = new Date("2026-12-01T23:30:00Z"); // 00:30 on 2 Dec in Warsaw, still 1 Dec in UTC
      const early = zoned.startRound(7, "rework", ["pass-baseline"], 45);
      zoned.finishRound(early, "APPROVE", 2);
      zoned.logEvent("early_2dec", 7);

      const warsaw = todayJson(zoned, "2026-12-02", "Europe/Warsaw");
      expect(warsaw).toMatchObject({ date: "2026-12-02", timezone: "Europe/Warsaw" });
      expect(warsaw.rounds).toHaveLength(1);
      expect(warsaw.spend_usd).toBeCloseTo(2);
      expect(warsaw.events.map((e) => (e as { kind: string }).kind)).toContain("early_2dec");
      expect(warsaw.events.map((e) => (e as { kind: string }).kind)).not.toContain("late_1dec");
      // UTC is the zone a config that names none runs on, and it says so.
      const utc = todayJson(zoned, "2026-12-01");
      expect(utc).toMatchObject({ date: "2026-12-01", timezone: "UTC" });
      expect(utc.rounds).toHaveLength(2);
    } finally {
      zoned.close();
    }
  });
});

describe("recentEvents", () => {
  it("tails newest-last with the limit applied", () => {
    for (let i = 0; i < 5; i++) store.logEvent(`e${i}`, null);
    const tail = store.recentEvents(3);
    expect(tail.map((e) => e.kind)).toEqual(["e2", "e3", "e4"]);
  });
});

describe("buildStatusSnapshot enrichment", () => {
  it("carries the running round plan and deadline for live board progress", () => {
    seedPr(5408);
    store.startRound(5408, "re-review", ["pass-baseline", "pass-validate"], 75, {
      validate_tier: "deep",
    });
    const pr = buildStatusSnapshot(store, true).prs.find((row) => row.number === 5408)!;
    expect(pr.current_round).toMatchObject({
      round_no: 1,
      status: "running",
      lenses: "pass-baseline,pass-validate",
      validate_tier: "deep",
    });
    expect(pr.current_round?.deadline_at).toMatch(/Z$/);
  });

  it("carries the rounds cap, today spend and per-PR TUI fields", () => {
    seedPr(5012);
    const r = store.startRound(5012, "initial", ["pass-baseline"], 45);
    store.finishRound(r, "REQUEST_CHANGES", 2.5);
    const snap = buildStatusSnapshot(store, true, undefined, () => new Date(), 12);
    expect(snap.max_concurrent_rounds).toBe(12);
    expect(snap.today_spend_usd).toBeCloseTo(2.5);
    const pr = snap.prs[0]!;
    expect(pr).not.toHaveProperty("escalation_worthy"); // scrapped 2026-08-18
    expect(pr.trigger_ts).toBe("2026-08-13T14:02:00Z");
    expect(typeof pr.updated_at).toBe("string");
  });
});
