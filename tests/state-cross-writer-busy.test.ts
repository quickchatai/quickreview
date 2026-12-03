// A second WAL writer (the inject bridge's SessionCommandLedger in a pi
// process, an operator `qcr` CLI opening StateStore) holding state.db's write
// lock for a few hundred milliseconds must make the daemon WAIT inside its
// busy_timeout, never throw SQLITE_BUSY. A deferred transaction that reads
// before it writes cannot wait: SQLite does not invoke the busy handler when a
// read transaction upgrades to a write, so it fails at once. Such
// transactions run as BEGIN IMMEDIATE.
import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import { afterEach, describe, expect, it } from "vitest";
import { LEVERS_DEFAULTS } from "../src/config.js";
import { LessonLedger } from "../src/lessonledger.js";
import { drainLever, pauseLever } from "../src/levers.js";
import { StateStore } from "../src/state.js";

const HOLD_MS = 300;

const HOLDER = `
const { parentPort, workerData } = require("node:worker_threads");
const Database = require(workerData.driver);
const db = new Database(workerData.path, { fileMustExist: true });
db.exec("BEGIN IMMEDIATE");
db.prepare("INSERT INTO events (ts, kind, pr, payload) VALUES (?, 'holder', NULL, NULL)").run(new Date().toISOString());
parentPort.postMessage("locked");
Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, workerData.holdMs);
db.exec("COMMIT");
db.close();
parentPort.postMessage("released");
`;

/** Another connection takes the write lock and keeps it for `holdMs`. */
async function holdWriteLock(path: string, holdMs: number): Promise<Worker> {
  const driver = createRequire(import.meta.url).resolve("better-sqlite3");
  const worker = new Worker(HOLDER, { eval: true, workerData: { driver, path, holdMs } });
  await new Promise<void>((resolve, reject) => {
    worker.once("error", reject);
    worker.once("message", (m) => (m === "locked" ? resolve() : reject(new Error(String(m)))));
  });
  return worker;
}

const done = (w: Worker): Promise<void> => new Promise((r) => w.once("exit", () => r()));

describe("state.db: a second writer holding the lock briefly", () => {
  let dir: string;
  let store: StateStore;
  afterEach(() => {
    store?.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("acceptWebhookDelivery waits for the lock instead of throwing SQLITE_BUSY", async () => {
    dir = mkdtempSync(join(tmpdir(), "qcr-busy-"));
    const path = join(dir, "state.db");
    store = new StateStore(path);
    const worker = await holdWriteLock(path, HOLD_MS);
    const t0 = performance.now();
    const accepted = store.acceptWebhookDelivery("guid-1", "issue_comment", "created", "{}");
    const waited = performance.now() - t0;
    await done(worker);
    expect(accepted).toBe(true);
    expect(waited).toBeGreaterThanOrEqual(HOLD_MS - 50);
    expect(store.webhookInbox("guid-1")?.event).toBe("issue_comment");
    // The duplicate path still answers false, also through the lock.
    const again = await holdWriteLock(path, 100);
    expect(store.acceptWebhookDelivery("guid-1", "issue_comment", "created", "{}")).toBe(false);
    await done(again);
  });

  it("the other read-then-write transactions seen failing live wait too", async () => {
    dir = mkdtempSync(join(tmpdir(), "qcr-busy-"));
    const path = join(dir, "state.db");
    store = new StateStore(path);
    store.acceptWebhookDelivery("guid-2", "issue_comment", "created", "{}");
    let worker = await holdWriteLock(path, HOLD_MS);
    expect(store.webhookLocalOnce("guid-2", () => 7)).toBe(7);
    await done(worker);
    worker = await holdWriteLock(path, HOLD_MS);
    expect(() => store.observeTriggerLevel(1, "label", true)).not.toThrow();
    await done(worker);
  });

  // A command delivery's effect, its charge and its receipt commit in one
  // transaction (src/commandeffects.ts). Deferred, it read the receipt first
  // and threw SQLITE_BUSY on the upgrade, and the command watcher filed the
  // drain-on or pause file as failed for good.
  // MUTATION: drop `.immediate()` from atomicCommandEffect — this fails.
  it("a delivered drain-on and pause wait for the lock instead of throwing SQLITE_BUSY", async () => {
    dir = mkdtempSync(join(tmpdir(), "qcr-busy-"));
    const path = join(dir, "state.db");
    store = new StateStore(path);
    store.upsertPr({
      number: 7,
      state: "queued",
      head_sha: "sha7",
      title: "PR 7",
      author: "alice",
      trigger_ts: null,
      stale_recheck: 0,
      migration_gate: 0,
    });
    const deps = { store, levers: LEVERS_DEFAULTS, timezone: "UTC" };
    let worker = await holdWriteLock(path, HOLD_MS);
    const drained = await drainLever(
      { ...deps, deliveryKey: "operator/drain/1" },
      true,
      "operator",
      undefined,
      async () => {},
    );
    await done(worker);
    expect(drained).toMatchObject({ ok: true, draining: true });
    worker = await holdWriteLock(path, HOLD_MS);
    const paused = pauseLever(
      { ...deps, deliveryKey: "operator/pause/1" },
      7,
      "fixture",
      "operator",
      undefined,
    );
    await done(worker);
    expect(paused).toMatchObject({ ok: true, paused: 7 });
  });

  // The kill switch reads the standing value, then writes: deferred, a
  // second writer made it throw, and the operator's command was consumed
  // with the switch unchanged. MUTATION: drop `.immediate()` from
  // LessonLedger.apply — this fails.
  it("the operator's lesson kill switch waits for the lock instead of throwing SQLITE_BUSY", async () => {
    dir = mkdtempSync(join(tmpdir(), "qcr-busy-"));
    const path = join(dir, "state.db");
    store = new StateStore(path);
    const ledger = new LessonLedger(store);
    const worker = await holdWriteLock(path, HOLD_MS);
    const t0 = performance.now();
    const res = ledger.apply({ action: "off" }, "operator/lessons-off.json");
    const waited = performance.now() - t0;
    await done(worker);
    expect(res).toMatchObject({ changed: true, lessons_off: true });
    expect(ledger.lessonsOff()).toBe(true);
    expect(waited).toBeGreaterThanOrEqual(HOLD_MS - 50);
  });

  it("retrySessionCommandAfterFence waits for the lock instead of throwing SQLITE_BUSY", async () => {
    dir = mkdtempSync(join(tmpdir(), "qcr-busy-"));
    const path = join(dir, "state.db");
    store = new StateStore(path);
    store.createSessionCommand({
      id: "cmd-busy",
      pr: 3,
      session: "pr-3",
      kind: "wake",
      round_no: null,
      payload_sha256: "a".repeat(64),
      payload_path: "/p.md",
      inject_path: "/i.md",
      next_check_at: "2026-10-22T08:00:00.000Z",
    });
    const worker = await holdWriteLock(path, HOLD_MS);
    const t0 = performance.now();
    const retried = store.retrySessionCommandAfterFence("cmd-busy", 0, "2026-10-22T08:01:00.000Z");
    const waited = performance.now() - t0;
    await done(worker);
    expect(retried).toBe(true);
    expect(waited).toBeGreaterThanOrEqual(HOLD_MS - 50);
  });
});
