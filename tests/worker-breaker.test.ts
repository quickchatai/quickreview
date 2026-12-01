// The worker crash-loop breaker: the store's counters, the TUI alert and
// the worker log rotation. The supervisor's end of it (a fake failing worker, the
// park, the drain, the replay that never re-posts) is in tests/worker-supervisor.test.ts.
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import Database from "better-sqlite3";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AnomalyWakePolicy } from "../src/anomalies.js";
import { CompanionInbox } from "../src/companioninbox.js";
import { StateStore, buildStatusSnapshot } from "../src/state.js";
import { AlertConsumer, AlertPolicy, maybeWriteWorkerCrashAlerts } from "../src/tui/alerts.js";
import { inboxAlert, inboxAlertName } from "../src/tui/inboxpull.js";
import { stripAnsi } from "../src/tui/paint.js";
import { topBar, type BoardView } from "../src/tui/board.js";
import { WorkerBreaker } from "../src/workerbreaker.js";
import { DEFAULT_WORKER_LOG_LIMITS, rotateWorkerLogs, workerLogPath } from "../src/workerlog.js";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "wb-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const upsert = (store: StateStore, n: number): void =>
  store.upsertPr({
    number: n,
    state: "queued",
    head_sha: "h",
    title: `PR ${n}`,
    author: "a",
    trigger_ts: null,
    trigger_provenance: "system",
    stale_recheck: 0,
    migration_gate: 0,
  });

describe("the breaker over the store", () => {
  it("parks at the second consecutive failure and reports `newlyParked` once", () => {
    const store = new StateStore(":memory:");
    const b = new WorkerBreaker(store);
    expect(b.failure(1, "c1", "boom").newlyParked).toBe(false);
    const second = b.failure(1, "c2", "boom\n  again");
    expect(second).toMatchObject({ parked: true, newlyParked: true, failures: 2 });
    expect(b.failure(1, "c3", "boom").newlyParked).toBe(false);
    expect(store.workerBreaker(1)?.last_error).toBe("boom");
    expect(b.gate(1)).toMatchObject({ ok: false, why: "parked" });
    expect(store.anomalies().filter((a) => a.kind === "worker_crash_loop")).toHaveLength(1);
  });

  it("a success on a PR resets only its own count; a parked PR stays parked", () => {
    const store = new StateStore(":memory:");
    const b = new WorkerBreaker(store);
    b.failure(1, "c", "x");
    b.failure(2, "c", "x");
    b.success(1);
    expect(store.workerBreaker(1)?.failures).toBe(0);
    expect(store.workerBreaker(2)?.failures).toBe(1);
    b.failure(2, "c", "x");
    expect(store.isWorkerParked(2)).toBe(true);
    b.success(2);
    expect(store.isWorkerParked(2)).toBe(true);
  });

  it("drains on the third PR, with the reason, and not on three failures of one PR", () => {
    const store = new StateStore(":memory:");
    const b = new WorkerBreaker(store);
    for (let i = 0; i < 5; i++) b.failure(1, `c${i}`, "x");
    expect(store.drainState().draining).toBe(false);
    b.failure(2, "c", "x");
    expect(store.drainState().draining).toBe(false);
    expect(b.failure(3, "c", "x").drained).toBe(true);
    expect(store.drainState()).toMatchObject({
      draining: true,
      reason: "worker_failures",
      issued_by: "operator",
    });
    // Already draining: a fourth PR does not engage again.
    expect(b.failure(4, "c", "x").drained).toBe(false);
  });

  // MUTATION: make `failure` pass drain = true for every error — this fails.
  it("one network blip across concurrent workers does not drain; the retry failing again does", () => {
    const store = new StateStore(":memory:");
    const b = new WorkerBreaker(store);
    const blip = "the round: the provider failed the turn: fetch failed";
    for (const pr of [1, 2, 3]) expect(b.failure(pr, "c", blip).drained).toBe(false);
    expect(store.drainState().draining).toBe(false);
    // Each PR still counts toward its own park.
    expect(store.workerBreaker(1)?.failures).toBe(1);
    // The self-requeued retries fail on the network again: the outage is real.
    b.failure(1, "c", blip);
    b.failure(2, "c", blip);
    expect(b.failure(3, "c", blip).drained).toBe(true);
  });

  it("a provider refusal or any other failure still counts at its first occurrence", () => {
    const store = new StateStore(":memory:");
    const b = new WorkerBreaker(store);
    b.failure(1, "c", "the round: the provider refused the login: expired");
    b.failure(2, "c", "the round: the provider failed the turn: 500 internal error");
    expect(b.failure(3, "c", "the worker exited 1").drained).toBe(true);
  });

  // MUTATION: return `{ park: false, drain: false }` for a failure that names
  // a refused model in breakerEffect (treat it as the provider's own outage) -
  // the PR never parks and the drain is never fed; this fails.
  it("a refused model parks its PR with the model named and feeds the drain, like any failure of the PR's own", () => {
    const store = new StateStore(":memory:");
    const b = new WorkerBreaker(store);
    // The worker's words for it (src/botworker.ts): never "the provider failed
    // the turn", so no status number in the provider's text is read here.
    const denied =
      "the round: Faux refused the model faux/faux-1. Run on another: qcr model use " +
      "<provider[/model]>, or pin one with [models] model. The provider said: " +
      "403 Forbidden: model not available in your region";
    expect(b.failure(1, "c0", denied).parked).toBe(false);
    expect(b.failure(1, "c1", denied)).toMatchObject({ parked: true, newlyParked: true });
    const gate = b.gate(1);
    expect(gate).toMatchObject({ ok: false, why: "parked" });
    expect(gate.ok ? "" : gate.reason).toContain("refused the model faux/faux-1");
    // Counted at its first occurrence on each PR, as any other failure is.
    b.failure(2, "c", denied);
    expect(b.failure(3, "c", denied).drained).toBe(true);
  });

  // MUTATION: make `parks` in `failure` always true — this fails.
  it("a provider network drop never parks a PR: it is the network's, not the PR's", () => {
    const store = new StateStore(":memory:");
    const b = new WorkerBreaker(store);
    const blip = "the round: the provider failed the turn: fetch failed";
    for (let i = 0; i < 3; i++) expect(b.failure(1, `c${i}`, blip).parked).toBe(false);
    expect(b.gate(1)).toEqual({ ok: true });
    // The PR's own crash still parks it, transport failures before it included.
    expect(b.failure(1, "c3", "the worker exited 1").parked).toBe(true);
  });

  // MUTATION: drop "rate_limited" and "overloaded" from breakerEffect's transient
  // set in src/workerbreaker.ts — the PR parks and the first 429s drain; this fails.
  it("a rate limit or an overload behaves like a network drop: never parks, drains only on a repeat", () => {
    for (const blip of [
      "the round: the provider failed the turn: 429 Too Many Requests",
      "the round: the provider failed the turn: 529 Platform overloaded",
    ]) {
      const store = new StateStore(":memory:");
      const b = new WorkerBreaker(store);
      for (const pr of [1, 2, 3]) expect(b.failure(pr, "c", blip).drained, blip).toBe(false);
      for (let i = 0; i < 3; i++) expect(b.failure(1, `c${i}`, blip).parked, blip).toBe(false);
      expect(b.gate(1), blip).toEqual({ ok: true });
      b.failure(2, "c", blip);
      // The repeats are the outage being real: the drain is fed.
      expect(b.failure(3, "c", blip).drained, blip).toBe(true);
    }
  });

  // MUTATION: give usage_limit `park: true` in breakerEffect — the PR parks; this fails.
  it("a spent usage window never parks a PR and feeds the drain from its first occurrence", () => {
    const store = new StateStore(":memory:");
    const b = new WorkerBreaker(store);
    const spent = "the round: the provider failed the turn: The usage limit has been reached";
    for (let i = 0; i < 3; i++) expect(b.failure(1, `c${i}`, spent).parked).toBe(false);
    expect(b.gate(1)).toEqual({ ok: true });
    b.failure(2, "c", spent);
    expect(b.failure(3, "c", spent).drained).toBe(true);
  });

  // MUTATION: drop "Connection error" (or "other side closed", "terminated", or the
  // `output stream failed` prefix) from src/providerfailure.ts — that phrasing parks; this fails.
  it("reads the transport phrasings pi and the SDKs use, and the output-stream path", () => {
    for (const blip of [
      "the round: the provider failed the turn: Connection error.",
      "the round: the provider failed the turn: other side closed",
      "the round: the provider failed the turn: terminated",
      "the round: output stream failed: TypeError: fetch failed",
    ]) {
      const store = new StateStore(":memory:");
      const b = new WorkerBreaker(store);
      for (let i = 0; i < 3; i++) expect(b.failure(1, `c${i}`, blip).parked, blip).toBe(false);
    }
  });

  // MUTATION: classify `last` (the 300-character display cut) in
  // WorkerBreaker.failure instead of the whole text — the 429 falls past the
  // cut, reads "other" and parks the PR; this fails.
  it("classifies the whole failure, not its display cut", () => {
    const store = new StateStore(":memory:");
    const b = new WorkerBreaker(store);
    const blip = `the round: the provider failed the turn: ${"x".repeat(270)} 429 Too Many Requests`;
    for (let i = 0; i < 3; i++) expect(b.failure(1, `c${i}`, blip).parked).toBe(false);
    expect(b.gate(1)).toEqual({ ok: true });
    // The display keeps its cut.
    expect(store.workerBreaker(1)?.last_error?.length).toBe(300);
  });

  it("a hand-set drain keeps no reason, and the breaker does not take it over", () => {
    const store = new StateStore(":memory:");
    store.engageDrain({ issuer: "operator", expires_at: null });
    const b = new WorkerBreaker(store);
    for (const pr of [1, 2, 3]) b.failure(pr, "c", "x");
    expect(store.drainState()).toMatchObject({ draining: true, reason: null });
  });
});

describe("the breaker's drain heals itself", () => {
  const T0 = Date.parse("2026-10-28T17:20:00Z");
  const MIN = 60_000;
  const rig = (): { store: StateStore; b: WorkerBreaker; at: (ms: number) => void } => {
    let t = T0;
    const store = new StateStore(":memory:", () => new Date(t));
    const b = new WorkerBreaker(store, { now: () => t });
    return { store, b, at: (ms) => (t = ms) };
  };
  const trip = (b: WorkerBreaker, tag: string): void => {
    for (const pr of [1, 2, 3]) b.failure(pr, `${tag}${pr}`, "the worker exited 1");
  };
  const lapseOf = (store: StateStore): string | null => {
    const d = store.drainState();
    return d.draining ? d.expires_at : null;
  };

  // MUTATION: engage the breaker's drain with expires_at: null — this fails.
  it("lifts itself after 15 min, so a passing outage cannot hold the bot down", () => {
    const { store, b, at } = rig();
    trip(b, "a");
    expect(store.drainState()).toMatchObject({ draining: true, reason: "worker_failures" });
    expect(lapseOf(store)).toBe(new Date(T0 + 15 * MIN).toISOString());
    expect(b.gate(9)).toMatchObject({ ok: false, why: "draining" });
    at(T0 + 15 * MIN);
    expect(store.drainState().draining).toBe(false);
    expect(b.gate(9)).toEqual({ ok: true });
  });

  // MUTATION: drop the `trips` doubling from the heal delay — this fails.
  it("each re-trip with no served round in between waits twice as long, up to 4 h; a served round resets it", () => {
    const { store, b, at } = rig();
    let now = T0;
    const waits: number[] = [];
    for (let i = 0; i < 6; i++) {
      at(now);
      trip(b, `t${i}`);
      const lapse = Date.parse(lapseOf(store)!);
      waits.push((lapse - now) / MIN);
      now = lapse;
    }
    expect(waits).toEqual([15, 30, 60, 120, 240, 240]);
    at(now);
    b.success(7);
    trip(b, "after");
    expect((Date.parse(lapseOf(store)!) - now) / MIN).toBe(15);
  });

  it("the operator's own drain on over it stands until the operator lifts it", () => {
    const { store, b, at } = rig();
    trip(b, "a");
    store.engageDrain({ issuer: "operator", expires_at: null });
    at(T0 + 24 * 60 * MIN);
    expect(store.drainState()).toMatchObject({ draining: true, expires_at: null });
  });

  // MUTATION: drop the UPDATE, or the window reset, in migrateBreakerHeal — this fails.
  it("a breaker drain an older daemon left standing heals at the upgrade; a hand-set drain does not", () => {
    for (const reason of ["worker_failures", null]) {
      const path = join(dir, `legacy-${reason}.db`);
      const old = new StateStore(path);
      for (const pr of [1, 2, 3])
        old.recordWorkerFailure(pr, {
          commandId: "c",
          error: "the worker exited 1",
          at: new Date().toISOString(),
          parkAfter: 2,
        });
      old.engageDrain({ issuer: "operator", expires_at: null }, reason);
      old.close();
      const raw = new Database(path);
      raw.exec("ALTER TABLE worker_breaker_global DROP COLUMN trips");
      raw.close();
      const store = new StateStore(path);
      try {
        expect(store.drainState().draining).toBe(reason === null);
        const carried = store.db
          .prepare("SELECT 1 FROM events WHERE kind = 'breaker_drain_heal_carried'")
          .all();
        expect(carried).toHaveLength(reason === null ? 0 : 1);
        // The legacy failures that tripped it do not count toward the next drain.
        if (reason !== null) expect(store.failedWorkerPrsSince("1970-01-01T00:00:00Z")).toEqual([]);
      } finally {
        store.close();
      }
    }
  });
});

describe("the TUI alert", () => {
  const snap = (over: Partial<ReturnType<typeof buildStatusSnapshot>> = {}) => {
    const store = new StateStore(":memory:");
    upsert(store, 9);
    const b = new WorkerBreaker(store);
    b.failure(9, "c1", "the provider refused");
    b.failure(9, "c2", "the provider refused");
    return { ...buildStatusSnapshot(store, true), ...over };
  };

  it("writes one alert per park, once, and nothing from a stale snapshot", () => {
    const alerts = join(dir, "alerts");
    const mem = { written: new Set<string>() };
    const s = snap();
    expect(maybeWriteWorkerCrashAlerts(alerts, s, false, mem)).toEqual([]);
    const names = maybeWriteWorkerCrashAlerts(alerts, s, true, mem);
    expect(names).toHaveLength(1);
    const file = JSON.parse(readFileSync(join(alerts, names[0]!), "utf8"));
    expect(file).toMatchObject({ tier: "alert", cause: "worker-crash-loop", pr: 9 });
    expect(file.body).toContain("the provider refused");
    expect(maybeWriteWorkerCrashAlerts(alerts, s, true, mem)).toEqual([]);
  });

  it("a failed write leaves the park unrecorded, so the next poll retries it", () => {
    const blocker = join(dir, "blocker");
    writeFileSync(blocker, "x");
    const mem = { written: new Set<string>() };
    const s = snap();
    expect(() => maybeWriteWorkerCrashAlerts(join(blocker, "alerts"), s, true, mem)).toThrow();
    expect(mem.written.size).toBe(0);
    const names = maybeWriteWorkerCrashAlerts(join(dir, "alerts"), s, true, mem);
    expect(names).toHaveLength(1);
  });

  it("writes one alert for the breaker's drain", () => {
    const alerts = join(dir, "alerts");
    const mem = { written: new Set<string>() };
    const s = snap({
      draining: true,
      draining_reason: "worker_failures",
      draining_since: "2026-10-19T10:00:00Z",
    });
    const names = maybeWriteWorkerCrashAlerts(alerts, s, true, mem);
    expect(
      names.map((n) => JSON.parse(readFileSync(join(alerts, n), "utf8")).cause).sort(),
    ).toEqual(["worker-crash-loop", "worker-failures-drain"]);
  });

  // The file is named for the park (and the drain) itself, so a TUI that
  // opens later — or a second TUI on the same alerts dir — finds what was
  // already said, pending or in the consumer's `.done/`, and stays quiet.
  // MUTATION: name the file by the clock again — red.
  it("a reopened TUI does not republish a park or a drain that was already published", () => {
    const alerts = join(dir, "alerts");
    const s = snap({
      draining: true,
      draining_reason: "worker_failures",
      draining_since: "2026-10-19T10:00:00Z",
    });
    expect(maybeWriteWorkerCrashAlerts(alerts, s, true, { written: new Set() })).toHaveLength(2);
    // Still pending: a second TUI with its own memory writes nothing.
    expect(maybeWriteWorkerCrashAlerts(alerts, s, true, { written: new Set() })).toEqual([]);
    new AlertConsumer(alerts, new AlertPolicy(20), {
      notice: () => {},
      badge: () => {},
      notify: () => {},
    }).scanOnce();
    expect(readdirSync(alerts).filter((f) => f.endsWith(".json"))).toEqual([]);
    // Archived: the TUI reopens with an empty memory and writes nothing.
    expect(maybeWriteWorkerCrashAlerts(alerts, s, true, { written: new Set() })).toEqual([]);
    // A new park of the same PR is news.
    const reparked = {
      ...s,
      prs: s.prs.map((p) => ({
        ...p,
        worker_crash: { ...p.worker_crash!, parked_at: "2026-10-20T08:00:00.000Z" },
      })),
    };
    expect(
      maybeWriteWorkerCrashAlerts(alerts, reparked, true, { written: new Set() }),
    ).toHaveLength(1);
  });

  // The daemon tells of a park twice: a `worker_crash_loop` anomaly in the
  // companion inbox the TUI pulls into the alerts dir, and the snapshot this
  // bridge reads. Filed under one cause, the second copy folds into the
  // cooldown — one desktop notification per park, and one per drain.
  // MUTATION: give the inbox's copy its own `inbox:<id>` cause — red.
  it("a park and a drain reach the desktop once, though the inbox and the snapshot both report them", () => {
    const store = new StateStore(":memory:");
    const bot = new CompanionInbox({ root: join(dir, "bot") });
    const wakes = new AnomalyWakePolicy({ writeInbox: bot.writer() });
    store.setAnomalySink((signal) => wakes.onAnomaly(signal));
    for (const n of [7, 8, 9]) upsert(store, n);
    const b = new WorkerBreaker(store);
    b.failure(9, "c1", "the provider refused");
    b.failure(9, "c2", "the provider refused");
    b.failure(7, "c3", "x");
    expect(b.failure(8, "c4", "x").drained).toBe(true);
    const alerts = join(dir, "alerts");
    mkdirSync(alerts, { recursive: true });
    const items = bot.list();
    expect(items).toHaveLength(2);
    for (const item of items)
      writeFileSync(join(alerts, inboxAlertName(item)), JSON.stringify(inboxAlert(item)));
    const snapshot = buildStatusSnapshot(store, true);
    expect(
      maybeWriteWorkerCrashAlerts(alerts, snapshot, true, { written: new Set() }),
    ).toHaveLength(2);
    const notified: string[] = [];
    new AlertConsumer(alerts, new AlertPolicy(20), {
      notice: () => {},
      badge: () => {},
      notify: (title) => notified.push(title),
    }).scanOnce();
    expect(notified).toHaveLength(2);
  });

  it("the board shows the drain's cause", () => {
    const store = new StateStore(":memory:");
    store.engageDrain({ issuer: "operator", expires_at: null }, "worker_failures");
    const view: BoardView = {
      health: { kind: "ok", heartbeatAgeS: 5 },
      dryRun: false,
      snapshot: buildStatusSnapshot(store, true),
      events: [],
      selected: 0,
      eventsFocus: false,
      eventsScroll: 0,
      help: false,
    };
    expect(stripAnsi(topBar(view, 200))).toContain("workers keep failing");
    // The breaker's own drain says it heals itself.
    const healing = new StateStore(":memory:");
    healing.engageDrain(
      { issuer: "operator", expires_at: "2099-01-01T00:15:00.000Z" },
      "worker_failures",
    );
    const bar = stripAnsi(topBar({ ...view, snapshot: buildStatusSnapshot(healing, true) }, 240));
    expect(bar).toContain("lapses 00:15:00Z");
    expect(bar).toContain("it retries when it lapses");
  });
});

describe("worker log rotation", () => {
  const put = (name: string, bytes: number, ageMs = 0): void => {
    const f = join(dir, name);
    writeFileSync(f, "x".repeat(bytes));
    const t = (Date.now() - ageMs) / 1000;
    utimesSync(f, t, t);
  };

  it("moves a log over the limit to .1, keeps the configured generations, and starts afresh", () => {
    const limits = { ...DEFAULT_WORKER_LOG_LIMITS, maxBytes: 100, keepRotated: 2 };
    put("c1.log", 150);
    rotateWorkerLogs(dir, "c1", Date.now(), limits);
    expect(existsSync(join(dir, "c1.log"))).toBe(false);
    expect(readFileSync(join(dir, "c1.log.1"), "utf8")).toHaveLength(150);
    writeFileSync(workerLogPath(dir, "c1"), "y".repeat(200));
    rotateWorkerLogs(dir, "c1", Date.now(), limits);
    writeFileSync(workerLogPath(dir, "c1"), "z".repeat(300));
    rotateWorkerLogs(dir, "c1", Date.now(), limits);
    expect(readdirSync(dir).sort()).toEqual(["c1.log.1", "c1.log.2"]);
    expect(readFileSync(join(dir, "c1.log.1"), "utf8")).toHaveLength(300);
    expect(readFileSync(join(dir, "c1.log.2"), "utf8")).toHaveLength(200);
  });

  it("leaves a small log alone and prunes other commands' logs by age and by count", () => {
    const limits = { ...DEFAULT_WORKER_LOG_LIMITS, maxFiles: 3, maxAgeMs: 10_000 };
    put("mine.log", 10);
    put("old.log", 10, 60_000);
    put("a.log", 10, 1000);
    put("b.log", 10, 2000);
    put("c.log", 10, 3000);
    rotateWorkerLogs(dir, "mine", Date.now(), limits);
    // old: by age. Of the rest, the newest 3 files stay (mine, a, b); c is past the count.
    expect(readdirSync(dir).sort()).toEqual(["a.log", "b.log", "mine.log"]);
  });

  it("never throws, even for a directory that is not there", () => {
    expect(() => rotateWorkerLogs(join(dir, "nope"), "c", Date.now())).not.toThrow();
    mkdirSync(join(dir, "empty"));
  });
});
