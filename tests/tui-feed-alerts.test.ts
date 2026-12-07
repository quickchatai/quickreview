import Database from "better-sqlite3";
// Ambient feed writer, alert pipeline, companion surfaces.
// I/O is a temp dir per test; nothing spawns docker, notify-send, ssh or pi.
import { FG } from "../src/tui/theme.js";
import { EventEmitter } from "node:events";
import {
  appendFileSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { COMPANION_DEFAULTS, TUI_DEFAULTS, resolveCompanionPaths } from "../src/config.js";
import type { StatusSnapshot } from "../src/state.js";
import { App } from "../src/tui/app.js";
import {
  AlertConsumer,
  AlertPolicy,
  parseAlert,
  statusLine,
  type AlertBadge,
  type AlertRecord,
  type AlertSinks,
  type PolicyState,
  type PolicyStore,
} from "../src/tui/alerts.js";
import { alertSegment, alertZone, topBar, renderBoard, type BoardView } from "../src/tui/board.js";
import type { DockerRunner } from "../src/tui/companion.js";
import { companionStarter, installCompanionTabHooks } from "../src/tui/companiontab.js";
import { EVENT_TAIL_CAP, FeedWriter, eventKey, type FeedEvent } from "../src/tui/feed.js";
import { stripAnsi } from "../src/tui/paint.js";
import { CompanionSidebar } from "../src/tui/sidebar.js";
import { waitFor } from "./helpers/wait-for.js";

let dir = "";

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "qcr-c2-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function snap(overrides: Partial<StatusSnapshot> = {}): StatusSnapshot {
  return {
    written_at: "2026-08-14T10:00:00Z",
    dry_run: true,
    prs: [
      {
        number: 5012,
        state: "reviewing",
        title: "t",
        head_sha: "abc",
        stale_recheck: 0,
        rounds: 1,
        last_verdict: null,
      },
    ],
    running_rounds: 1,
    total_spend_usd: 1,
    heartbeat: "2026-08-14T10:00:00Z",
    ...overrides,
  };
}

const ev = (ts: string, kind = "dispatch", pr: number | null = 5012): FeedEvent => ({
  ts,
  kind,
  pr,
  payload: null,
});

// ---- feed writer ------------------------------------------------------------

describe("FeedWriter", () => {
  it("writes the snapshot verbatim and atomically (no .tmp left behind)", () => {
    const w = new FeedWriter(dir);
    const s = snap();
    w.write(s, [], "ok");
    expect(JSON.parse(readFileSync(w.snapshotPath, "utf8"))).toEqual(s);
    expect(readdirSync(dir).filter((f) => f.endsWith(".tmp"))).toEqual([]);
  });

  it("never writes into another TUI's staging file (two TUIs share one feed dir)", () => {
    // A second TUI mid-publish holds `<target>.tmp`. A fixed staging name
    // would truncate and rename THAT inode: the other writer's rename then
    // throws ENOENT and the companion can read its half-written body.
    const w = new FeedWriter(dir);
    const foreign = join(dir, "snapshot.json.tmp");
    writeFileSync(foreign, "other TUI, half-written");
    const s = snap();
    w.write(s, [], "ok");
    expect(readFileSync(foreign, "utf8")).toBe("other TUI, half-written");
    expect(JSON.parse(readFileSync(w.snapshotPath, "utf8"))).toEqual(s);
    // and our own staging file is still cleaned up
    expect(readdirSync(dir).filter((f) => f.endsWith(".tmp"))).toEqual(["snapshot.json.tmp"]);
  });

  it("appends only new events, dedup by ts+kind+pr", () => {
    const w = new FeedWriter(dir);
    w.write(snap(), [ev("2026-08-14T10:00:00Z"), ev("2026-08-14T10:00:01Z", "verdict")], "ok");
    const second = w.write(
      snap(),
      [
        ev("2026-08-14T10:00:01Z", "verdict"),
        ev("2026-08-14T10:00:00Z"),
        ev("2026-08-14T10:00:02Z", "verdict"),
      ],
      "ok",
    );
    expect(second.appended).toBe(1);
    const lines = readFileSync(w.eventsPath, "utf8").trim().split("\n");
    expect(lines).toHaveLength(3);
    expect(new Set(lines.map((l) => eventKey(JSON.parse(l) as FeedEvent))).size).toBe(3);
  });

  it("seeds its seen-set from an existing tail, so a TUI restart re-appends nothing", () => {
    const first = new FeedWriter(dir);
    first.write(snap(), [ev("2026-08-14T10:00:00Z")], "ok");
    const restarted = new FeedWriter(dir);
    const res = restarted.write(snap(), [ev("2026-08-14T10:00:00Z")], "ok");
    expect(res.appended).toBe(0);
    expect(readFileSync(restarted.eventsPath, "utf8").trim().split("\n")).toHaveLength(1);
  });

  it("leaves a contended journal pending and retries after the other writer releases it", () => {
    const w = new FeedWriter(dir);
    w.start();
    const lock = new Database(join(dir, "events-lock.sqlite"), { timeout: 0 });
    lock.exec("BEGIN IMMEDIATE");
    const event = ev("2026-08-14T10:00:00Z");
    try {
      expect(w.write(snap(), [event], "ok").appended).toBe(0);
      expect(readFileSync(w.eventsPath, "utf8")).toBe("");
    } finally {
      lock.exec("ROLLBACK");
      lock.close();
    }
    expect(w.write(snap(), [event], "ok").appended).toBe(1);
  });

  it("does not compact another writer's journal before obtaining the lock", () => {
    const original =
      Array.from({ length: EVENT_TAIL_CAP + 1 }, (_, n) =>
        JSON.stringify(ev(`2026-08-14T10:00:${n}Z`)),
      ).join("\n") + "\n";
    writeFileSync(join(dir, "events.jsonl"), original);
    const lock = new Database(join(dir, "events-lock.sqlite"), { timeout: 0 });
    lock.exec("BEGIN IMMEDIATE");
    const w = new FeedWriter(dir);
    try {
      w.start();
      expect(readFileSync(w.eventsPath, "utf8")).toBe(original);
    } finally {
      lock.exec("ROLLBACK");
      lock.close();
    }
    w.start();
    expect(readFileSync(w.eventsPath, "utf8").length).toBeLessThan(original.length);
  });

  it("two concurrent TUIs on one feed dir journal each event once", () => {
    // Both started before either appended: each seen-set was seeded from the
    // same (empty) tail, so an in-process set alone lets B re-append A's rows.
    const a = new FeedWriter(dir);
    const b = new FeedWriter(dir);
    a.start();
    b.start();
    const v = ev("2026-08-14T10:00:00Z", "verdict");
    expect(a.write(snap(), [v], "ok").appended).toBe(1);
    expect(b.write(snap(), [v, ev("2026-08-14T10:00:01Z")], "ok").appended).toBe(1);
    expect(a.write(snap(), [v, ev("2026-08-14T10:00:01Z")], "ok").appended).toBe(0);
    const lines = readFileSync(a.eventsPath, "utf8").trim().split("\n");
    expect(lines).toHaveLength(2);
  });

  it("a row caught mid-append by the other TUI is read whole on the next sync", () => {
    const a = new FeedWriter(dir);
    a.start();
    const v = ev("2026-08-14T10:00:00Z", "verdict");
    const line = JSON.stringify(v) + "\n";
    const half = Math.floor(line.length / 2);
    appendFileSync(a.eventsPath, line.slice(0, half)); // the other TUI, mid-write
    a.write(snap(), [], "ok");
    appendFileSync(a.eventsPath, line.slice(half));
    expect(a.write(snap(), [v], "ok").appended).toBe(0);
  });

  it("a row the other TUI appends between our sync and our append is not skipped", () => {
    const a = new FeedWriter(dir);
    a.start();
    a.write(snap(), [ev("2026-08-14T10:00:00Z")], "ok");
    const other = ev("2026-08-14T10:00:01Z", "verdict");
    // B's row lands in the window between A's pre-append sync and A's append.
    const probe = a as unknown as { syncJournal: () => void };
    const sync = probe.syncJournal.bind(a);
    let calls = 0;
    probe.syncJournal = () => {
      sync();
      if (++calls === 1) appendFileSync(a.eventsPath, JSON.stringify(other) + "\n");
    };
    a.write(snap(), [ev("2026-08-14T10:00:02Z")], "ok");
    probe.syncJournal = sync;
    expect(a.write(snap(), [other], "ok").appended).toBe(0);
    expect(readFileSync(a.eventsPath, "utf8").trim().split("\n")).toHaveLength(3);
  });

  it("re-seeds after another TUI compacted the journal under it", () => {
    const a = new FeedWriter(dir);
    const b = new FeedWriter(dir);
    a.start();
    b.start();
    const bulk = Array.from({ length: EVENT_TAIL_CAP + 1 }, (_, i) =>
      ev(`2026-08-14T10:${String(i).padStart(6, "0")}Z`),
    );
    a.write(snap(), bulk, "ok"); // appends then compacts to the kept tail
    const kept = readFileSync(a.eventsPath, "utf8").trim().split("\n");
    const last = bulk[bulk.length - 1]!;
    expect(b.write(snap(), [last], "ok").appended).toBe(0);
    expect(readFileSync(a.eventsPath, "utf8").trim().split("\n")).toEqual(kept);
  });

  it("stores state changes and events without ever creating a chat wake", () => {
    const w = new FeedWriter(dir);
    // A stale `wake` marker from an older writer; start() must clean it.
    writeFileSync(join(dir, "wake"), "legacy");
    w.write(snap(), [], "ok");
    w.write(
      snap({
        prs: [
          {
            number: 5012,
            state: "awaiting_author",
            title: "t",
            head_sha: "abc",
            stale_recheck: 0,
            rounds: 1,
            last_verdict: "REQUEST_CHANGES",
          },
        ],
      }),
      [ev("2026-08-14T10:01:00Z")],
      "stale",
    );
    expect(readdirSync(dir)).not.toContain("wake");
    expect(readFileSync(w.eventsPath, "utf8")).toContain("2026-08-14T10:01:00Z");
  });

  it("bounds an old event journal as short-term state", () => {
    const lines = Array.from({ length: EVENT_TAIL_CAP + 1 }, (_, i) =>
      JSON.stringify(ev(`2026-08-14T10:${String(i).padStart(6, "0")}Z`)),
    );
    writeFileSync(join(dir, "events.jsonl"), lines.join("\n") + "\n");
    const w = new FeedWriter(dir);
    w.start();
    expect(readFileSync(w.eventsPath, "utf8").trim().split("\n")).toHaveLength(EVENT_TAIL_CAP / 2);
  });
});

// ---- alert schema -----------------------------------------------------------

describe("alert schema", () => {
  const body = (o: Record<string, unknown>): string => JSON.stringify(o);

  it("parses the prompt's exact schema", () => {
    const r = parseAlert(
      body({
        tier: "alert",
        cause: "round-overdue",
        pr: 5012,
        title: "round 3 overdue",
        body: "40m past deadline",
        ts: "2026-08-14T12:00:00Z",
      }),
      "a.json",
    );
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.alert).toMatchObject({
      tier: "alert",
      cause: "round-overdue",
      pr: 5012,
      file: "a.json",
    });
  });

  it("coerces a digit-string pr and accepts pr: null", () => {
    const r = parseAlert(body({ tier: "notice", cause: "c", pr: "5012", title: "t" }), "a.json");
    expect(r.ok && r.alert.pr).toBe(5012);
    const n = parseAlert(body({ tier: "notice", cause: "c", pr: null, title: "t" }), "a.json");
    expect(n.ok && n.alert.pr).toBe(null);
  });

  it("rejects every off-schema shape with a reason", () => {
    expect(parseAlert("{not json", "a.json")).toMatchObject({ ok: false });
    expect(parseAlert(body({ tier: "URGENT", cause: "c", title: "t" }), "a.json")).toMatchObject({
      ok: false,
      error: expect.stringContaining("tier"),
    });
    expect(parseAlert(body({ tier: "alert", cause: "", title: "t" }), "a.json")).toMatchObject({
      ok: false,
      error: expect.stringContaining("cause"),
    });
    expect(parseAlert(body({ tier: "alert", cause: "c" }), "a.json")).toMatchObject({
      ok: false,
      error: expect.stringContaining("title"),
    });
    expect(
      parseAlert(body({ tier: "alert", cause: "c", title: "t", pr: "not-a-number" }), "a.json"),
    ).toMatchObject({ ok: false, error: expect.stringContaining("pr") });
  });

  it("trims an over-long title rather than dropping the alert", () => {
    const r = parseAlert(body({ tier: "notice", cause: "c", title: "x".repeat(120) }), "a.json");
    expect(r.ok && r.alert.title.length).toBe(60);
  });
});

// ---- policy: cooldown, fold, escalation ------------------------------------

describe("AlertPolicy", () => {
  const rec = (tier: "notice" | "alert", cause = "round-overdue"): AlertRecord => ({
    tier,
    cause,
    pr: 5012,
    title: "t",
    body: "b",
    ts: "",
    file: "f.json",
  });

  it("routes a fresh cause and folds repeats inside the cooldown", () => {
    let t = new Date("2026-08-14T10:00:00Z");
    const p = new AlertPolicy(20, () => t);
    expect(p.decide(rec("notice"))).toEqual({ action: "route", bypass: false });
    t = new Date("2026-08-14T10:05:00Z");
    expect(p.decide(rec("notice"))).toEqual({ action: "fold", count: 1 });
    expect(p.decide(rec("notice"))).toEqual({ action: "fold", count: 2 });
    expect(p.totalFolds()).toBe(2);
    // …and routes again once the window has passed.
    t = new Date("2026-08-14T10:25:00Z");
    expect(p.decide(rec("notice"))).toEqual({ action: "route", bypass: false });
  });

  it("lets a notice→alert escalation break the cooldown exactly once a day", () => {
    let t = new Date("2026-08-14T10:00:00Z");
    const p = new AlertPolicy(120, () => t);
    p.decide(rec("notice"));
    t = new Date("2026-08-14T10:05:00Z");
    expect(p.decide(rec("alert"))).toEqual({ action: "route", bypass: true });
    t = new Date("2026-08-14T10:06:00Z");
    expect(p.decide(rec("alert"))).toMatchObject({ action: "fold" });
    // A second escalation attempt after folding back to notice is not a new bypass.
    p.decide(rec("notice"));
    expect(p.decide(rec("alert"))).toMatchObject({ action: "fold" });
  });

  // The boundary is the configured ops timezone, not UTC — with
  // Europe/Warsaw, 21:50Z in summer is 23:50 local, 22:05Z is already the
  // next day. The TUI threads the zone from config.
  it("forgets its daily memory across the configured zone's day boundary", () => {
    let t = new Date("2026-08-14T21:50:00Z");
    const p = new AlertPolicy(120, () => t, undefined, "Europe/Warsaw");
    p.decide(rec("notice"));
    p.decide(rec("notice"));
    expect(p.folds("round-overdue")).toBe(1);
    t = new Date("2026-08-14T22:05:00Z");
    // Yesterday's folds are not today's, even before a decision reaps them.
    // MUTATION: read the cause's folds without its day — red.
    expect(p.folds("round-overdue")).toBe(0);
    expect(p.decide(rec("notice"))).toEqual({ action: "route", bypass: false });
    expect(p.totalFolds()).toBe(0);
  });

  it("keeps causes independent", () => {
    const t = new Date("2026-08-14T10:00:00Z");
    const p = new AlertPolicy(120, () => t);
    expect(p.decide(rec("notice", "a"))).toMatchObject({ action: "route" });
    expect(p.decide(rec("notice", "b"))).toMatchObject({ action: "route" });
  });

  // The badge's fold counter is the DAY's: a cause that routes again after its
  // window restarts the counter its status line shows, but the folds it
  // already took stay in the day's total. MUTATION: sum each cause's window
  // `folds` in totalFolds — red.
  it("the day's fold total never drops when a cause starts another cooldown window", () => {
    let t = new Date("2026-08-14T10:00:00Z");
    const p = new AlertPolicy(20, () => t);
    p.decide(rec("notice"));
    t = new Date("2026-08-14T10:05:00Z");
    p.decide(rec("notice"));
    p.decide(rec("notice"));
    expect(p.totalFolds()).toBe(2);
    t = new Date("2026-08-14T10:25:00Z");
    expect(p.decide(rec("notice"))).toEqual({ action: "route", bypass: false });
    expect(p.totalFolds()).toBe(2);
    t = new Date("2026-08-14T10:30:00Z");
    expect(p.decide(rec("notice"))).toEqual({ action: "fold", count: 1 });
    expect(p.totalFolds()).toBe(3);
  });

  it("a state file written before the day's fold total existed counts its window's folds", () => {
    const t = new Date("2026-08-14T10:00:00Z");
    const legacy: PolicyState = {
      day: "2026-08-14",
      causes: {
        x: {
          day: "2026-08-14",
          lastAt: t.getTime(),
          lastTier: "notice",
          folds: 2,
          bypassed: false,
        },
      },
    };
    const p = new AlertPolicy(20, () => t, { load: () => legacy, save: () => {} });
    expect(p.totalFolds()).toBe(2);
  });
});

// ---- consumer: routing per tier + malformed surfacing ----------------------

function fakeSinks(): {
  sinks: AlertSinks;
  notices: string[];
  notified: string[][];
  badges: AlertBadge[];
} {
  const notices: string[] = [];
  const notified: string[][] = [];
  const badges: AlertBadge[] = [];
  return {
    notices,
    notified,
    badges,
    sinks: {
      notice: (t) => notices.push(stripAnsi(t)),
      badge: (b) => badges.push({ ...b }),
      notify: (title, body) => notified.push([title, body]),
    },
  };
}

function dropAlert(d: string, name: string, obj: unknown): void {
  writeFileSync(join(d, name), typeof obj === "string" ? obj : JSON.stringify(obj));
}

describe("AlertConsumer", () => {
  it("routes a notice to the status line only", () => {
    const f = fakeSinks();
    const c = new AlertConsumer(dir, new AlertPolicy(20), f.sinks);
    dropAlert(dir, "2026-08-14T10-00-00Z-quiet.json", {
      tier: "notice",
      cause: "awaiting-aging",
      pr: 5012,
      title: "PR #5012 waiting 2d",
      body: "b",
      ts: "2026-08-14T10:00:00Z",
    });
    c.scanOnce();
    expect(f.notices).toHaveLength(1);
    expect(f.notified).toEqual([]);
    expect(f.badges.at(-1)).toMatchObject({ count: 1, latest: { tier: "notice" } });
  });

  it("routes an alert to the status line + notify-send, and injects nothing (no overseer)", () => {
    const f = fakeSinks();
    const c = new AlertConsumer(dir, new AlertPolicy(20), f.sinks);
    dropAlert(dir, "2026-08-14T10-00-00Z-stuck.json", {
      tier: "alert",
      cause: "round-overdue",
      pr: 5012,
      title: "round 3 overdue",
      body: "40m past deadline",
      ts: "2026-08-14T10:00:00Z",
    });
    c.scanOnce();
    expect(f.notified).toEqual([["round 3 overdue", "40m past deadline"]]);
    expect(f.notices[0]).toContain("round 3 overdue");
  });

  it("folds a repeat into a counter instead of re-notifying", () => {
    const f = fakeSinks();
    let t = new Date("2026-08-14T10:00:00Z");
    const c = new AlertConsumer(dir, new AlertPolicy(60, () => t), f.sinks, () => t);
    dropAlert(dir, "a1.json", {
      tier: "alert",
      cause: "daemon-stale",
      pr: null,
      title: "status.json stale",
      body: "b",
      ts: "x",
    });
    c.scanOnce();
    t = new Date("2026-08-14T10:10:00Z");
    dropAlert(dir, "a2.json", {
      tier: "alert",
      cause: "daemon-stale",
      pr: null,
      title: "status.json stale",
      body: "b",
      ts: "x",
    });
    c.scanOnce();
    expect(f.notified).toHaveLength(1); // no second KDE popup
    expect(f.notices.at(-1)).toContain("×2");
    expect(f.badges.at(-1)).toMatchObject({ count: 1, folds: 1 });
  });

  // The badge says "landed today": the count follows the ops day, like the
  // folds beside it, and survives a TUI restart the way the policy does.
  it("the badge count is TODAY's — it resets at the ops-day boundary and survives a restart", () => {
    let t = new Date("2026-08-14T21:00:00Z");
    let saved: PolicyState | undefined;
    const store: PolicyStore = { load: () => saved, save: (st) => (saved = st) };
    const policy = (): AlertPolicy => new AlertPolicy(60, () => t, store, "Europe/Warsaw");
    const alertFor = (cause: string) => ({
      tier: "notice",
      cause,
      pr: null,
      title: cause,
      body: "b",
      ts: "x",
    });
    const f = fakeSinks();
    const c = new AlertConsumer(dir, policy(), f.sinks, () => t);
    dropAlert(dir, "a1.json", alertFor("one"));
    dropAlert(dir, "a2.json", alertFor("two"));
    c.scanOnce();
    expect(f.badges.at(-1)).toMatchObject({ count: 2 });

    // A restart the same day keeps counting from what already landed.
    const restarted = new AlertConsumer(dir, policy(), f.sinks, () => t);
    dropAlert(dir, "a3.json", alertFor("three"));
    restarted.scanOnce();
    expect(f.badges.at(-1)).toMatchObject({ count: 3 });

    // 22:30Z is 00:30 in Warsaw: a new day, a fresh count.
    t = new Date("2026-08-14T22:30:00Z");
    dropAlert(dir, "a4.json", alertFor("four"));
    restarted.scanOnce();
    expect(f.badges.at(-1)).toMatchObject({ count: 1, folds: 0 });
  });

  // The badge follows the day with no alert arriving: a restart shows the
  // count already persisted, and midnight clears the count and the latest
  // alert. MUTATION: publish the badge only from route() — red.
  it("the badge shows today's persisted count at startup and resets at midnight, alert or no alert", () => {
    let t = new Date("2026-08-14T21:00:00Z");
    let saved: PolicyState | undefined;
    const store: PolicyStore = { load: () => saved, save: (st) => (saved = st) };
    const policy = (): AlertPolicy => new AlertPolicy(60, () => t, store, "Europe/Warsaw");
    const f = fakeSinks();
    const first = new AlertConsumer(dir, policy(), f.sinks, () => t);
    for (const cause of ["one", "two"])
      dropAlert(dir, `${cause}.json`, {
        tier: "notice",
        cause,
        pr: null,
        title: cause,
        body: "b",
        ts: "x",
      });
    first.scanOnce();
    expect(f.badges.at(-1)).toMatchObject({ count: 2, latest: { title: "two" } });

    const g = fakeSinks();
    const restarted = new AlertConsumer(dir, policy(), g.sinks, () => t);
    restarted.scanOnce(); // an empty queue
    expect(g.badges).toEqual([{ count: 2, folds: 0 }]);
    restarted.scanOnce();
    expect(g.badges).toHaveLength(1); // nothing moved, nothing re-published

    t = new Date("2026-08-14T22:30:00Z"); // 00:30 in Warsaw
    first.scanOnce();
    expect(f.badges.at(-1)).toEqual({ count: 0, folds: 0 });
  });

  // Two TUIs on one alerts dir share one policy state file: each takes in what
  // the other already decided before it decides, so neither save drops the
  // other's causes and a cause the other just routed folds here.
  // MUTATION: decide from this TUI's own memory alone — red.
  it("two TUIs sharing the policy state keep each other's history and fold what the other routed", () => {
    let t = new Date("2026-08-14T10:00:00Z");
    let saved = "";
    // The file round trip: each TUI reads its own copy of what is on disk.
    const store: PolicyStore = {
      load: () => (saved ? (JSON.parse(saved) as PolicyState) : undefined),
      save: (st) => (saved = JSON.stringify(st)),
    };
    const alertFor = (cause: string) => ({
      tier: "alert",
      cause,
      pr: null,
      title: cause,
      body: "b",
      ts: "x",
    });
    const a = fakeSinks();
    const b = fakeSinks();
    const tuiA = new AlertConsumer(dir, new AlertPolicy(60, () => t, store), a.sinks, () => t);
    const tuiB = new AlertConsumer(dir, new AlertPolicy(60, () => t, store), b.sinks, () => t);
    dropAlert(dir, "a1.json", alertFor("daemon-stale"));
    tuiA.scanOnce();
    dropAlert(dir, "a2.json", alertFor("round-overdue"));
    tuiB.scanOnce();
    expect(Object.keys((JSON.parse(saved) as PolicyState).causes).sort()).toEqual([
      "daemon-stale",
      "round-overdue",
    ]);
    t = new Date("2026-08-14T10:05:00Z");
    dropAlert(dir, "a3.json", alertFor("daemon-stale"));
    tuiB.scanOnce();
    expect(a.notified.map(([title]) => title)).toEqual(["daemon-stale"]);
    expect(b.notified.map(([title]) => title)).toEqual(["round-overdue"]); // no second popup
    expect(b.notices.at(-1)).toContain("×2");
  });

  // Two TUIs read one alert before either moves it: only the one whose move
  // succeeded routes it. MUTATION: route after an ENOENT move — red.
  it("an alert another TUI moved first is not routed again here", () => {
    const mine = fakeSinks();
    const theirs = fakeSinks();
    const other = new AlertConsumer(dir, new AlertPolicy(20), theirs.sinks);
    class Racing extends AlertConsumer {
      protected override archive(file: string): "claimed" | "taken" | "failed" {
        other.scanOnce(); // the other TUI wins the move after this one read the file
        return super.archive(file);
      }
    }
    const c = new Racing(dir, new AlertPolicy(20), mine.sinks);
    dropAlert(dir, "a1.json", {
      tier: "alert",
      cause: "c",
      pr: null,
      title: "t",
      body: "",
      ts: "x",
    });
    c.scanOnce();
    expect(theirs.notified).toHaveLength(1);
    expect(mine.notified).toEqual([]);
    expect(mine.notices).toEqual([]);
  });

  // A file routed through the archive-failure fallback is delivered; when the
  // move later succeeds the next scan only archives it. MUTATION: route a
  // claimed file that was already delivered by the fallback — red.
  it("a fallback-delivered alert is not routed again once archiving recovers", () => {
    const f = fakeSinks();
    let broken = true;
    class Flaky extends AlertConsumer {
      protected override archive(file: string): "claimed" | "taken" | "failed" {
        return broken ? "failed" : super.archive(file);
      }
    }
    const c = new Flaky(dir, new AlertPolicy(20), f.sinks);
    dropAlert(dir, "a1.json", {
      tier: "alert",
      cause: "c",
      pr: null,
      title: "t",
      body: "",
      ts: "x",
    });
    c.scanOnce();
    expect(f.notified).toHaveLength(1);
    const noticesBefore = f.notices.length;
    broken = false;
    c.scanOnce();
    expect(f.notified).toHaveLength(1);
    expect(f.notices).toHaveLength(noticesBefore); // no second fold line either
    expect(c.pending()).toEqual([]);
  });

  it("surfaces a malformed file by name and never swallows it", () => {
    const f = fakeSinks();
    const c = new AlertConsumer(dir, new AlertPolicy(20), f.sinks);
    dropAlert(dir, "broken.json", "{oops");
    c.scanOnce();
    expect(f.notices[0]).toContain("broken.json");
    expect(f.notices[0]).toContain("malformed");
    expect(f.notified).toEqual([]);
    expect(f.badges).toEqual([]);
  });

  it("archives every processed file into .done/, so a rescan is a no-op", () => {
    const f = fakeSinks();
    const c = new AlertConsumer(dir, new AlertPolicy(20), f.sinks);
    dropAlert(dir, "a1.json", {
      tier: "notice",
      cause: "c",
      pr: null,
      title: "t",
      body: "",
      ts: "x",
    });
    dropAlert(dir, "bad.json", "nope");
    c.scanOnce();
    expect(c.pending()).toEqual([]);
    expect(readdirSync(join(dir, ".done")).sort()).toEqual(["a1.json", "bad.json"]);
    const before = f.notices.length;
    c.scanOnce();
    expect(f.notices).toHaveLength(before);
  });

  it("formats the status line", () => {
    const a: AlertRecord = {
      tier: "alert",
      cause: "round-overdue",
      pr: 5012,
      title: "round 3 overdue",
      body: "40m past deadline",
      ts: "x",
      file: "f.json",
    };
    expect(stripAnsi(statusLine(a, 0))).toBe("▲ #5012 round 3 overdue");
    expect(stripAnsi(statusLine(a, 2))).toContain("(×3)");
  });
});

// ---- TUI surfaces -----------------------------------------------------------

function baseView(): BoardView {
  return {
    health: { kind: "ok", heartbeatAgeS: 2 },
    dryRun: true,
    events: [],
    selected: 0,
    eventsFocus: false,
    eventsScroll: 0,
    help: false,
    snapshot: snap(),
    now: new Date("2026-08-14T10:00:00Z"),
  };
}

describe("alert badge in the top bar", () => {
  const badge: AlertBadge = {
    count: 2,
    folds: 3,
    latest: { tier: "alert", title: "round 3 overdue", cause: "round-overdue", pr: 5012, ts: "x" },
  };

  it("renders count, PR, title and the fold counter", () => {
    const view = { ...baseView(), alerts: badge };
    const bar = stripAnsi(topBar(view, 120));
    expect(bar).toContain("▲ 2 #5012 round 3 overdue +3");
  });

  it("themes by tier", () => {
    expect(alertSegment(badge, false)).toContain("\x1b[38;2;224;108;117m"); // FG.anomaly
    expect(
      alertSegment({ ...badge, latest: { ...badge.latest!, tier: "notice" } }, false),
    ).toContain(FG.accent); // FG.accent
    expect(alertSegment(badge, false)).toBe(alertSegment(badge, false));
    expect(alertSegment({ count: 0, folds: 0 }, false)).toBe("");
  });

  it("declares a click zone over exactly the badge text", () => {
    const view = { ...baseView(), alerts: badge };
    const zone = alertZone(view, 120)!;
    const bar = stripAnsi(topBar(view, 120));
    const seg = stripAnsi(alertSegment(badge, false));
    expect(bar.slice(zone.x1 - 1, zone.x2)).toBe(seg);
    const frame = renderBoard(view, 120, 30);
    expect(
      frame.zones.some(
        (z) => z.y1 === 1 && JSON.stringify(z.action) === JSON.stringify({ t: "companion" }),
      ),
    ).toBe(true);
  });

  it("has no zone when there is no alert", () => {
    expect(alertZone(baseView(), 120)).toBeUndefined();
  });

  // A same-day restart restores today's count from the policy state but not
  // the latest alert (that is never persisted): the badge shows the count it
  // knows, and no title it does not. MUTATION: return "" from alertSegment
  // whenever `latest` is absent — red.
  it("a restored count with no latest alert still shows, with its click zone", () => {
    const restored: AlertBadge = { count: 2, folds: 1 };
    const view = { ...baseView(), alerts: restored };
    const bar = stripAnsi(topBar(view, 120));
    expect(bar).toContain("• 2 alerts today +1");
    const zone = alertZone(view, 120)!;
    expect(bar.slice(zone.x1 - 1, zone.x2)).toBe(stripAnsi(alertSegment(restored, false)));
    expect(stripAnsi(alertSegment({ count: 1, folds: 0 }, false))).toBe("• 1 alert today");
  });
});

function fakeStreams() {
  const out = new EventEmitter() as any;
  let buf = "";
  out.columns = 100;
  out.rows = 24;
  out.write = (s: string) => ((buf += s), true);
  const input = new EventEmitter() as any;
  input.isTTY = false;
  input.resume = () => {};
  input.pause = () => {};
  input.setRawMode = () => {};
  return {
    out,
    input,
    written: () => buf,
    type: (s: string) => input.emit("data", Buffer.from(s)),
  };
}

const CFG = resolveCompanionPaths(
  {
    ...COMPANION_DEFAULTS,
    repo_dir: "/host/repo",
    feed_dir: "/host/feed",
    alerts_dir: "/host/alerts",
  },
  "/host/repo",
);

describe("companion tab", () => {
  const noDocker: DockerRunner = async () => ({ ok: false, stdout: "", stderr: "", code: 1 });

  function harness(available = true) {
    const s = fakeStreams();
    const app = new App(
      TUI_DEFAULTS,
      async () => ({ ok: false, stdout: "", stderr: "", code: 1 }),
      s.out,
      s.input,
    );
    // The companion is the sidebar column — there is no pty to spawn
    // and no screen to take over, so the harness wires the column instead.
    app.sidebar = new CompanionSidebar(CFG, noDocker, { available: () => available });
    installCompanionTabHooks(app, {
      available: () => available,
      failure: () => (available ? undefined : "docker build qcr-companion failed: boom"),
    });
    // run() installs the input listener; the poller's ssh always fails here.
    const running = app.run();
    return { app, s, close: () => (app.quit(), running) };
  }

  it("takes the keyboard in the column — never full-screen, never a tab change", async () => {
    const h = harness();
    h.app.openCompanion();
    await Promise.resolve();
    expect(h.app.tab).toBe("board"); // the companion is not a tab
    // Nor is it a screen. Asking for the companion focuses the
    // column that is already painted; nothing is spawned, nothing suspends.
    expect(h.app.sidebar?.focused).toBe(true);
    expect(h.app.isBusy()).toBe(true); // focused input owns the keyboard
    await h.close();
  });

  // A companion that heals on retry focuses the column after the operator
  // may have focused a PR pane: the pane must let go, or its keys keep going
  // to the PR session under an accented column. MUTATION: focus the column
  // without blurring the pane — red.
  it("focusing the column takes the keyboard from a focused PR pane", async () => {
    const h = harness();
    h.app.view.piFocus = true;
    h.app.focusCompanion();
    expect(h.app.sidebar?.focused).toBe(true);
    expect(h.app.piFocused()).toBe(false);
    await h.close();
  });

  it("the companion tab keys are retired: 5 is deploy now, c is no tab at all", async () => {
    const h = harness();
    h.s.type("5");
    expect(h.app.tab).toBe("deploy");
    h.s.type("1");
    h.s.type("c");
    expect(h.app.tab).toBe("board");
    // `c` opens no tab — it is an unregistered printable, so it hands the
    // keyboard to the companion column and the character goes to pi (there
    // is no TUI-side draft for it to land in).
    expect(h.app.sidebar?.focused).toBe(true);
    expect("input" in (h.app.sidebar as unknown as Record<string, unknown>)).toBe(false);
    await h.close();
  });

  it("clears the Enter action when the latest alert disappears", async () => {
    const h = harness();
    h.app.setAlertBadge({
      count: 1,
      folds: 0,
      latest: { tier: "alert", title: "t", cause: "c", pr: 5012, ts: "x" },
    });
    h.app.setAlertBadge({ count: 0, folds: 0 });
    expect(h.app.view.alertFocus).toBe(false);
    await h.close();
  });

  it("an alert-tier badge gives ⏎ to the companion, Esc gives it back", async () => {
    const h = harness();
    h.app.setAlertBadge({
      count: 1,
      folds: 0,
      latest: { tier: "alert", title: "t", cause: "c", pr: 5012, ts: "x" },
    });
    expect(h.app.view.alertFocus).toBe(true);
    h.s.type("\x1b"); // Esc acknowledges
    expect(h.app.view.alertFocus).toBe(false);
    h.app.setAlertBadge({
      count: 2,
      folds: 0,
      latest: { tier: "alert", title: "t", cause: "c", pr: 5012, ts: "x" },
    });
    h.s.type("\r");
    await Promise.resolve();
    expect(h.app.sidebar?.focused).toBe(true); // ⏎ followed the alert into the companion
    expect(h.app.view.alertFocus).toBe(false);
    await h.close();
  });

  // The bar paints what ⏎ does on this frame: while the alert owns it, its
  // button names the companion — with no PR selected too, since ⏎ answers then
  // as well. MUTATION: drop the `alertFocus` branch from boardKeys — the
  // button is missing here (nothing selected), red.
  it("while an alert owns ⏎, the bar's ⏎ button names the companion", async () => {
    const h = harness();
    const enter = () => h.app.liveKeys().bar.find((b) => b.key === "\r");
    expect(enter()).toBeUndefined(); // nothing selected, no alert: ⏎ does nothing
    h.app.setAlertBadge({
      count: 1,
      folds: 0,
      latest: { tier: "alert", title: "t", cause: "c", pr: 5012, ts: "x" },
    });
    expect(enter()).toEqual({ key: "\r", label: "⏎ companion" });
    h.s.type("\x1b"); // Esc acknowledges: ⏎ goes back to doing nothing here
    expect(enter()).toBeUndefined();
    await h.close();
  });

  it("a folded repeat of an acknowledged alert does not take ⏎ back", async () => {
    const h = harness();
    // The consumer publishes ONE badge object; a fold bumps its counters and
    // keeps `latest`, a new alert replaces `latest`.
    const badge: AlertBadge = {
      count: 1,
      folds: 0,
      latest: { tier: "alert", title: "t", cause: "c", pr: 5012, ts: "x" },
    };
    h.app.setAlertBadge(badge);
    expect(h.app.view.alertFocus).toBe(true);
    h.s.type("\x1b"); // Esc acknowledges
    expect(h.app.view.alertFocus).toBe(false);
    badge.count = 2;
    badge.folds = 1;
    h.app.setAlertBadge(badge);
    expect(h.app.view.alertFocus).toBe(false);
    // A genuinely new alert arms it again.
    badge.count = 3;
    badge.latest = { tier: "alert", title: "t2", cause: "c2", pr: 5012, ts: "y" };
    h.app.setAlertBadge(badge);
    expect(h.app.view.alertFocus).toBe(true);
    await h.close();
  });

  it("a notice-tier badge never steals ⏎", async () => {
    const h = harness();
    h.app.setAlertBadge({
      count: 1,
      folds: 0,
      latest: { tier: "notice", title: "t", cause: "c", pr: 5012, ts: "x" },
    });
    expect(h.app.view.alertFocus).toBeFalsy();
    await h.close();
  });

  it("surfaces the REAL failure when the companion is down, never a mislabel", async () => {
    const h = harness(false);
    h.app.openCompanion();
    await Promise.resolve();
    expect(h.app.sidebar?.focused).toBe(false);
    expect(h.app.view.noticeLine).toContain("not running: docker build qcr-companion failed: boom");
    expect(h.app.view.noticeLine).not.toContain("disabled (--no-companion)");
    await h.close();
  });

  it("a companion that heals on RETRY gets its channels wired — exactly once", async () => {
    // The boot start fails (docker down); the operator's later retry heals it.
    // The feed/alerts/tui-actions channels must come up then, not only when
    // the BOOT start succeeded — and never twice (each wiring chains pollers).
    let up = false;
    let attempts = 0;
    let wired = 0;
    const start = companionStarter({
      start: async () => {
        attempts++;
        if (attempts > 1) up = true;
      },
      up: () => up,
      wire: async () => {
        wired++;
      },
    });
    await start(); // bringUp: fails
    expect(wired).toBe(0);
    const s = fakeStreams();
    const app = new App(
      TUI_DEFAULTS,
      async () => ({ ok: false, stdout: "", stderr: "", code: 1 }),
      s.out,
      s.input,
    );
    app.sidebar = new CompanionSidebar(CFG, noDocker, { available: () => up });
    installCompanionTabHooks(app, {
      available: () => up,
      retry: start,
    });
    const running = app.run();
    app.openCompanion();
    await waitFor(() => app.sidebar?.focused === true, "the sidebar to be focused");
    expect(up).toBe(true);
    expect(wired).toBe(1);
    await start(); // any later start never wires a second time
    expect(wired).toBe(1);
    app.quit();
    await running;
  });

  it("the operator's alert pipeline is wired at the first start whatever its outcome — the companion's channels only once it is up", async () => {
    // MUTATION: wire the alerts only after a start that leaves the companion up — this fails.
    // The daemon inbox alerts (anomalies, heartbeat, login, EOD) reach the
    // operator through the status line, the badge and a desktop
    // notification; none of that needs the companion, so a companion whose
    // boot start failed must not take them down with it.
    let up = false;
    let attempts = 0;
    const order: string[] = [];
    const start = companionStarter({
      start: async () => {
        attempts++;
        order.push(`start ${attempts}`);
        if (attempts > 1) up = true;
      },
      up: () => up,
      wire: async () => {
        order.push("wire");
      },
      wireAlerts: async () => {
        order.push("alerts");
      },
    });
    await start(); // the boot start fails
    expect(order).toEqual(["alerts", "start 1"]);
    await start(); // the retry heals it
    await start(); // a later start wires nothing again
    expect(order).toEqual(["alerts", "start 1", "start 2", "wire", "start 3"]);
  });

  it("a failing alert wiring never keeps the companion from starting", async () => {
    let started = 0;
    const start = companionStarter({
      start: async () => {
        started++;
      },
      up: () => true,
      wire: async () => {},
      wireAlerts: async () => {
        throw new Error("alerts exploded");
      },
    });
    await start();
    expect(started).toBe(1);
  });

  it("a retry while the boot start is still in flight JOINS it — never a second start", async () => {
    // Two overlapping starts each run the day rollover: the loser kills the
    // winner's fresh conversation and queues a second day-open. The retry
    // must share the boot start's promise.
    let starts = 0;
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let wired = 0;
    const start = companionStarter({
      start: async () => {
        starts++;
        await gate;
      },
      up: () => true,
      wire: async () => {
        wired++;
      },
    });
    const boot = start();
    const retry = start(); // the operator asks for the companion mid-bring-up
    release();
    await Promise.all([boot, retry]);
    expect(starts).toBe(1);
    expect(wired).toBe(1);
    // Once settled, a later retry is a real new start again.
    await start();
    expect(starts).toBe(2);
    expect(wired).toBe(1);
  });

  it("runTui routes BOTH the boot start and the retry through the one wiring starter", () => {
    // The helper above is only half the fix: runTui must hand it to the retry
    // hook (not the bare startCompanion) and must wire channels nowhere else.
    const src = readFileSync(new URL("../src/tui/index.ts", import.meta.url), "utf8");
    expect(src).toMatch(/retry:\s*companionOn\s*\?\s*startAndWire\s*:/);
    expect(src).not.toMatch(/retry:\s*companionOn\s*\?\s*startCompanion\b/);
    expect(src.match(/wireCompanionChannels\(\)/g)).toHaveLength(1); // only inside the starter
    expect(src).toMatch(/if \(companionOn\) \{\s*await startAndWire\(\);/);
    // The operator's alert pipeline rides the starter's own once-only slot,
    // and lives in its own wiring, not the companion's.
    expect(src.match(/wireAlertChannels\(\)/g)).toHaveLength(1);
    expect(src).toMatch(/wireAlerts:\s*\(\)\s*=>\s*wireAlertChannels\(\)/);
    const alertsAt = src.indexOf("const wireAlertChannels = async");
    const companionAt = src.indexOf("const wireCompanionChannels = async");
    const alertsEnd = src.indexOf("\n  };\n", alertsAt);
    for (const piece of ["new InboxPuller(", "new AlertConsumer(", "maybeWritePiAuthAlert("]) {
      const at = src.indexOf(piece);
      expect(at).toBeGreaterThan(alertsAt);
      expect(at).toBeLessThan(alertsEnd);
    }
    expect(companionAt).toBeGreaterThan(0);
  });

  it("⏎ on a failed companion runs retry and focuses the column once it heals", async () => {
    const s = fakeStreams();
    const app = new App(
      TUI_DEFAULTS,
      async () => ({ ok: false, stdout: "", stderr: "", code: 1 }),
      s.out,
      s.input,
    );
    let up = false;
    app.sidebar = new CompanionSidebar(CFG, noDocker, { available: () => up });
    installCompanionTabHooks(app, {
      available: () => up,
      failure: () => (up ? undefined : "image missing"),
      retry: async () => {
        up = true; // the retry path healed the startup
      },
    });
    const running = app.run();
    app.openCompanion();
    await waitFor(() => app.sidebar?.focused === true, "the sidebar to be focused");
    expect(up).toBe(true);
    expect(app.sidebar.focused).toBe(true); // healed, then focused
    app.quit();
    await running;
  });
});
