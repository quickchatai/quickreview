// The worker host's own cases: what the shared conformance suite
// (session-hooks-conformance.test.ts) leaves to a host whose command IS its
// delivery. The rig is the conformance one: the real WorkerSessionHost over a real
// WorkerSupervisor whose spawn, process table and signals are fakes.
//
//   what it offers   no compaction hook of its own; the ack is the receipt
//   receipts         the command's ack, read by the silent-round net, the recheck
//                    sweep and the patience signal
//   redelivery       the cheap recovery: a worker for a pending command, a replay
//                    of a failed one, nothing written into a live worker
//   retry            fence first, then the same id and bytes under a fresh worker
//   launch refused   a refusal is not a dispatch failure; the row stays the one
//                    obligation and the daemon's timer starts it
//   held wakes       the round's own worker takes them (src/wakes.ts)
import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readLedgerCarry } from "@quickchatai/pi-quickreview/src/ledgercarry.js";
import { recoverPrForOperator } from "../src/operator-recovery.js";
import { newestSessionFile } from "../src/sessionjsonl.js";
import { AUTHOR_REPLY_WAKE_REASON, StateStore } from "../src/state.js";
import {
  recheckPromptMarker,
  roundPromptMarker,
  stampPrompt,
  type RoundOrder,
} from "@quickchatai/pi-quickreview/src/types.js";
import { sessionCommandMarker } from "@quickchatai/pi-quickreview/src/session-command.js";
import {
  HeldWakeHandoff,
  flushHeldWakes,
  pauseDefersAllHeldWakes,
  wakeOrHold,
  type WakeDeps,
} from "../src/wakes.js";
import {
  HOST_NOW,
  openWorkerRig,
  sha256,
  trackPr,
  type WorkerHostRig,
} from "./helpers/session-hooks-host.js";

const PR = 42;
const SESSION = `pr-${PR}`;
const BODY = "ROUND PROMPT BODY";
const STAMPED = `${BODY}\n\n${roundPromptMarker(PR, 1)}\n`;
const STARTED_MS = HOST_NOW.getTime();

const order: RoundOrder = {
  pr: PR,
  title: "Add rate limiting",
  round_id: 1,
  round_no: 1,
  round_type: "first",
  lenses: ["pass-baseline"],
  pass_plan: [{ lens: "pass-baseline", agent: "pass-baseline", tier: "standard", raisable_to: [] }],
  addable_lenses: [],
  base_ref: "master",
  base_sha: "base123",
  merge_base: "base123",
  migration_gate: false,
  head_sha: "abc1234",
  worktree: "wt/pr-42",
  settled_digest: "",
  issued_at: "2026-08-13T10:00:00Z",
};

let rig: WorkerHostRig;
beforeEach(() => {
  rig = openWorkerRig();
});
afterEach(() => {
  rig.dispose();
});

/** A tracked PR whose round is running and handed to a worker. */
async function dispatched() {
  trackPr(rig.store, PR);
  rig.store.startRound(PR, "first", ["pass-baseline"], 75);
  await rig.hooks.dispatchRound(order, BODY);
  return rig.store.activeSessionCommand(SESSION)!;
}

const births = (): number => rig.lifecycle().filter((e) => e.startsWith("birth")).length;
const events = (kind: string): unknown[] =>
  rig.store.db.prepare("SELECT payload FROM events WHERE kind = ?").all(kind);

describe("what the worker host offers", () => {
  it("hands a round to one worker as one claimed command, bytes saved before the row exists", async () => {
    const row = await dispatched();
    expect(row).toMatchObject({ kind: "round", status: "running", attempt: 1, started_at: null });
    expect(row.owner_token).not.toBeNull();
    expect(row.payload_sha256).toBe(sha256(STAMPED));
    expect(rig.mailbox(SESSION)).toEqual([STAMPED]);
    expect(rig.workers()).toEqual([SESSION]);
    // The slot is taken: a second instruction waits for the first, not beside it.
    await expect(rig.hooks.inject(PR, "author replied")).rejects.toThrow(/is running/);
    expect(rig.workers()).toEqual([SESSION]);
  });

  it("answers liveness from the worker, and a worker that exits is not alive", async () => {
    await dispatched();
    expect(await rig.hooks.sessionAlive(PR)).toBe(true);
    await rig.exit(SESSION, 0);
    expect(await rig.hooks.sessionAlive(PR)).toBe(false);
  });
});

// A wake's order (a recheck's above all) names the head it is about, and the
// session reads the checkout it is handed. GitHub's pull ref can lag the head
// the API reported, so reviving the checkout from the ref alone can land on
// an older commit than the order names: the revive asks for the PR's head.
// MUTATION: revive a wake's worktree with no expected head again — red.
describe("a wake's checkout", () => {
  it("is revived at the head the PR row holds", async () => {
    trackPr(rig.store, PR);
    const head = "c".repeat(40);
    rig.store.upsertPr({ ...rig.store.getPr(PR)!, head_sha: head });
    const ensure = vi.spyOn(rig.host.lifecycle.worktrees, "ensureWorktree").mockResolvedValue({
      path: "wt",
      head_sha: head,
      base_ref: "",
      base_sha: "",
      merge_base: "",
    });
    await rig.hooks.inject(PR, "recheck: the head moved");
    expect(ensure).toHaveBeenCalledWith(PR, { expectedHead: head });
  });
});

describe("the ack is the receipt", () => {
  it("reads null while the worker is starting, true once it accepted the order", async () => {
    await dispatched();
    expect(await rig.hooks.roundPromptAccepted(PR, 1, STARTED_MS)).toBeNull();

    rig.recordAccepted(PR, STAMPED);

    expect(await rig.hooks.roundPromptAccepted(PR, 1, STARTED_MS)).toBe(true);
  });

  it("reads false for an order its worker never accepted, and for a round with no command", async () => {
    await dispatched();
    await rig.loseDeliveredOrder(PR);

    expect(rig.store.sessionCommandForRound(PR, 1)?.status).toBe("failed");
    expect(await rig.hooks.roundPromptAccepted(PR, 1, STARTED_MS)).toBe(false);
    // Nothing was ever handed to a worker for round 2.
    expect(await rig.hooks.roundPromptAccepted(PR, 2, STARTED_MS)).toBe(false);
  });

  it("counts a served worker (exit 0) as having taken the order, even if its accepted was lost", async () => {
    await dispatched();
    await rig.settleDelivered(PR);
    expect(await rig.hooks.roundPromptAccepted(PR, 1, STARTED_MS)).toBe(true);
  });

  it("finds a wake's fate by the marker it carries, and a command's by its own", async () => {
    trackPr(rig.store, PR);
    const marker = recheckPromptMarker(PR, "fingerprint-1");
    const wake = stampPrompt("recheck: head moved", marker);
    await rig.hooks.inject(PR, wake);
    const row = rig.store.activeSessionCommand(SESSION)!;
    const own = sessionCommandMarker(row.id, row.payload_sha256);

    expect(await rig.hooks.wakeReceiptPresent(PR, marker, STARTED_MS)).toBeNull();
    expect(await rig.hooks.wakeReceiptPresent(PR, own, STARTED_MS)).toBeNull();
    rig.recordAccepted(PR, wake);
    expect(await rig.hooks.wakeReceiptPresent(PR, marker, STARTED_MS)).toBe(true);
    expect(await rig.hooks.wakeReceiptPresent(PR, own, STARTED_MS)).toBe(true);
    // No command carries this one: it was never handed over.
    expect(
      await rig.hooks.wakeReceiptPresent(PR, recheckPromptMarker(PR, "other"), STARTED_MS),
    ).toBe(false);
  });

  it("reads a round's command by its own marker too: the one the command supervisor asks with", async () => {
    const row = await dispatched();
    const own = sessionCommandMarker(row.id, row.payload_sha256);

    expect(await rig.hooks.wakeReceiptPresent(PR, own, STARTED_MS)).toBeNull();
    rig.recordAccepted(PR, STAMPED);
    expect(await rig.hooks.wakeReceiptPresent(PR, own, STARTED_MS)).toBe(true);
  });

  it("reads a round's marker off its command, and a wake whose worker ended unaccepted as false", async () => {
    await dispatched();
    expect(await rig.hooks.wakeReceiptPresent(PR, roundPromptMarker(PR, 1), STARTED_MS)).toBeNull();
    await rig.loseDeliveredOrder(PR);
    expect(await rig.hooks.wakeReceiptPresent(PR, roundPromptMarker(PR, 1), STARTED_MS)).toBe(
      false,
    );
  });

  it("does not call a wake absent when a payload could not be read: archived proves nothing", async () => {
    trackPr(rig.store, PR);
    await rig.hooks.inject(PR, "author replied");
    const row = rig.store.activeSessionCommand(SESSION)!;
    await rig.settleDelivered(PR);
    rmSync(row.payload_path);

    expect(
      await rig.hooks.wakeReceiptPresent(PR, recheckPromptMarker(PR, "gone"), STARTED_MS),
    ).toBeNull();
  });

  it("reads transcript activity from the PR's JSONL, and none as null", async () => {
    trackPr(rig.store, PR);
    expect(await rig.hooks.sessionActivityAt(PR)).toBeNull();
    rig.recordActivity(PR);
    expect(await rig.hooks.sessionActivityAt(PR)).toEqual(expect.any(Number));
  });
});

describe("a refused launch is not a failed dispatch", () => {
  it("leaves the pending command as the one obligation, and the daemon's timer starts it", async () => {
    trackPr(rig.store, PR);
    rig.store.startRound(PR, "first", ["pass-baseline"], 75);
    rig.holdLogin(true);

    await rig.hooks.dispatchRound(order, BODY);

    const row = rig.store.activeSessionCommand(SESSION)!;
    expect(row).toMatchObject({ status: "pending", attempt: 0 });
    expect(rig.workers()).toEqual([]);
    expect(events("worker_launch_deferred")).toHaveLength(1);
    // Still on its way: not lost, not delivered.
    expect(await rig.hooks.roundPromptAccepted(PR, 1, STARTED_MS)).toBeNull();
    expect(await rig.hooks.sessionAlive(PR)).toBe(false);

    rig.holdLogin(false);
    await rig.host.launchPending();

    expect(rig.store.getSessionCommand(row.id)).toMatchObject({ status: "running", attempt: 1 });
    expect(rig.workers()).toEqual([SESSION]);
  });

  it("starts a worker for a command a crashed worker handed back", async () => {
    const row = await dispatched();
    await rig.exit(SESSION, 143); // killed from outside: the supervisor requeues the round
    expect(rig.store.getSessionCommand(row.id)).toMatchObject({
      status: "pending",
      started_at: null,
    });

    await rig.host.launchPending();

    expect(rig.store.getSessionCommand(row.id)).toMatchObject({ status: "running", attempt: 2 });
    expect(births()).toBe(2);
  });
});

describe("redelivery is the cheap recovery", () => {
  it("redeliverRound is a no-op while a worker holds the order, and says so", async () => {
    await dispatched();
    expect(await rig.hooks.redeliverRound(PR, 1)).toBe(false);
    rig.recordAccepted(PR, STAMPED);
    expect(await rig.hooks.redeliverRound(PR, 1)).toBe(true);
    expect(births()).toBe(1);
  });

  it("redeliverRound gives a pending command its worker", async () => {
    trackPr(rig.store, PR);
    rig.store.startRound(PR, "first", ["pass-baseline"], 75);
    rig.holdLogin(true);
    await rig.hooks.dispatchRound(order, BODY);
    rig.holdLogin(false);

    expect(await rig.hooks.redeliverRound(PR, 1)).toBe(true);

    expect(rig.workers()).toEqual([SESSION]);
    expect(rig.store.activeSessionCommand(SESSION)).toMatchObject({ status: "running" });
  });

  it("redeliverRound replays a failed command under its own id, with the same bytes", async () => {
    const original = await dispatched();
    await rig.loseDeliveredOrder(PR);

    expect(await rig.hooks.redeliverRound(PR, 1)).toBe(true);

    const replayed = rig.store.activeSessionCommand(SESSION)!;
    expect(replayed.id).toBe(original.id);
    expect(replayed.attempt).toBe(2);
    expect(replayed.payload_sha256).toBe(original.payload_sha256);
    expect(rig.mailbox(SESSION)).toEqual([STAMPED]);
    expect(rig.store.db.prepare("SELECT COUNT(*) AS c FROM session_commands").get()).toEqual({
      c: 1,
    });
  });

  it("redeliverRound says false when nothing was saved, when the bytes no longer verify, and when the round ended", async () => {
    await dispatched();
    expect(await rig.hooks.redeliverRound(PR, 99)).toBe(false);

    await rig.loseDeliveredOrder(PR);
    const row = rig.store.sessionCommandForRound(PR, 1)!;
    writeFileSync(row.payload_path, "tampered\n");
    expect(await rig.hooks.redeliverRound(PR, 1)).toBe(false);

    writeFileSync(row.payload_path, STAMPED);
    rig.store.cancelRunningRounds(PR, "ended");
    expect(await rig.hooks.redeliverRound(PR, 1)).toBe(false);
    expect(births()).toBe(1);
  });

  describe("redeliverSessionCommand", () => {
    const observed = (row: { attempt: number; redeliveries: number; next_check_at: string }) => ({
      attempt: row.attempt,
      redeliveries: row.redeliveries,
      next_check_at: row.next_check_at,
    });

    it("leaves a live worker that has not accepted to the kill-and-replay recovery", async () => {
      const row = await dispatched();
      expect(await rig.hooks.redeliverSessionCommand(row.id, observed(row))).toBe("not_live");
      expect(births()).toBe(1);
    });

    it("never touches a row that moved, started or settled since the supervisor saw it", async () => {
      const row = await dispatched();
      expect(
        await rig.hooks.redeliverSessionCommand(row.id, {
          ...observed(row),
          attempt: row.attempt + 1,
        }),
      ).toBe("raced");

      rig.recordAccepted(PR, STAMPED);
      expect(await rig.hooks.redeliverSessionCommand(row.id, observed(row))).toBe("started");

      await rig.settleDelivered(PR);
      expect(await rig.hooks.redeliverSessionCommand(row.id, observed(row))).toBe("settled");
      expect(await rig.hooks.redeliverSessionCommand("no-such-command", observed(row))).toBe(
        "redelivery_failed",
      );
    });

    it("starts the worker a pending command never got", async () => {
      trackPr(rig.store, PR);
      rig.store.startRound(PR, "first", ["pass-baseline"], 75);
      rig.holdLogin(true);
      await rig.hooks.dispatchRound(order, BODY);
      const row = rig.store.activeSessionCommand(SESSION)!;
      rig.holdLogin(false);

      expect(await rig.hooks.redeliverSessionCommand(row.id, observed(row))).toBe("redelivered");
      expect(rig.workers()).toEqual([SESSION]);
    });
  });
});

describe("retry fences the old worker first", () => {
  it("ends the worker, then replays the same id and bytes under a fresh one", async () => {
    const original = await dispatched();

    expect(await rig.hooks.retrySessionCommand(original.id, "start lease expired")).toBe("retried");

    expect(rig.lifecycle()).toEqual([`birth ${SESSION}`, `kill ${SESSION}`, `birth ${SESSION}`]);
    const retried = rig.store.activeSessionCommand(SESSION)!;
    expect(retried).toMatchObject({ id: original.id, attempt: 2, status: "running" });
    expect(rig.mailbox(SESSION)).toEqual([STAMPED]);
    expect(rig.workers()).toEqual([SESSION]);
  });

  it("refuses a round that already started: its merits lifecycle owns that", async () => {
    const row = await dispatched();
    rig.recordAccepted(PR, STAMPED);

    expect(await rig.hooks.retrySessionCommand(row.id, "expired")).toBe("retry_failed");
    expect(rig.lifecycle()).toEqual([`birth ${SESSION}`]);
  });

  it("leaves a round whose verdict is already on disk, after the fence", async () => {
    const row = await dispatched();
    mkdirSync(join(rig.root, "verdict"), { recursive: true });
    writeFileSync(join(rig.root, "verdict", `pr-${PR}-round-1.json`), "{}");

    expect(await rig.hooks.retrySessionCommand(row.id, "expired")).toBe("round_finished");
    // The old worker is fenced all the same: nothing runs beside a decided round.
    expect(rig.isRunning(SESSION)).toBe(false);
    expect(births()).toBe(1);
  });

  it("will not replay bytes that no longer verify, and records why on the row", async () => {
    const row = await dispatched();
    writeFileSync(row.payload_path, "tampered\n");

    expect(await rig.hooks.retrySessionCommand(row.id, "expired")).toBe("retry_failed");

    expect(rig.isRunning(SESSION)).toBe(true);
    expect(rig.store.getSessionCommand(row.id)?.failure).toMatch(/hash/);
  });

  it("settles a closed PR's wake instead of starting a worker for it", async () => {
    trackPr(rig.store, PR);
    await rig.hooks.inject(PR, "author replied");
    const row = rig.store.activeSessionCommand(SESSION)!;
    rig.store.setPrState(PR, "closed");

    expect(await rig.hooks.retrySessionCommand(row.id, "expired")).toBe("settled");

    expect(rig.store.getSessionCommand(row.id)?.status).toBe("cancelled");
    expect(births()).toBe(1);
  });

  it("reports a replay it could not start as failed, and keeps the pending row", async () => {
    const row = await dispatched();
    rig.holdLogin(true);

    expect(await rig.hooks.retrySessionCommand(row.id, "expired")).toBe("retry_failed");

    // Fenced and handed back, but no worker could be started for it: still the one
    // obligation, due again for the supervisor's next finite check.
    expect(rig.isRunning(SESSION)).toBe(false);
    expect(rig.store.getSessionCommand(row.id)).toMatchObject({ status: "pending" });
    expect(events("session_command_rebirth_failed")).toHaveLength(1);
  });
});

describe("the fence leaves the row to the caller", () => {
  it("ends the worker and does not settle its command", async () => {
    const row = await dispatched();

    await rig.hooks.killSession(PR);

    expect(rig.isRunning(SESSION)).toBe(false);
    expect(rig.store.getSessionCommand(row.id)).toMatchObject({
      status: "running",
      owner_token: row.owner_token,
    });
    expect(events("worker_exited")).toHaveLength(1);
  });
});

describe("a round's replay keeps its pinned checkout", () => {
  it("does not refresh the worktree from the PR ref when it retries a round", async () => {
    const original = await dispatched();
    mkdirSync(rig.host.worktrees.worktreePath(PR), { recursive: true });
    const refreshed: number[] = [];
    rig.host.worktrees.ensureWorktree = (async (pr: number) => {
      refreshed.push(pr);
      throw new Error("must not be fetched");
    }) as typeof rig.host.worktrees.ensureWorktree;

    expect(await rig.hooks.retrySessionCommand(original.id, "start lease expired")).toBe("retried");

    expect(refreshed).toEqual([]);
  });
});

describe("held wakes ride the round's own worker", () => {
  const wakeDeps = (): WakeDeps => ({
    store: rig.store,
    inject: (pr, message) => rig.hooks.inject(pr, message),
  });

  it("holds a wake while the round runs, and the daemon's flush finds the worker's slot taken", async () => {
    await dispatched();

    expect(await wakeOrHold(wakeDeps(), PR, "author replied", "author_reply")).toBe("held");
    expect(await flushHeldWakes(wakeDeps(), PR)).toBe(0);

    expect(rig.store.heldWakes(PR).map((w) => w.payload)).toEqual(["author replied"]);
    expect(births()).toBe(1);
  });

  it("flushes what the worker did not take once it is gone, to a worker of its own", async () => {
    const round = await dispatched();
    await wakeOrHold(wakeDeps(), PR, "late reply", "author_reply");
    // The round's worker exits without taking it (it arrived after the last pass).
    await rig.settleDelivered(PR);
    rig.store.cancelRunningRounds(PR, "round ended");
    expect(rig.store.getSessionCommand(round.id)?.status).toBe("acked");

    expect(await flushHeldWakes(wakeDeps(), PR)).toBe(1);

    expect(rig.store.heldWakes(PR)).toEqual([]);
    expect(rig.mailbox(SESSION)).toEqual(["late reply\n"]);
    expect(rig.store.activeSessionCommand(SESSION)?.kind).toBe("wake");
    expect(births()).toBe(2);
  });

  it("keeps conversation behind owed FAILED_LOUD review work, for a reply and a flush alike", async () => {
    trackPr(rig.store, PR);
    rig.store.openReviewFailure({
      pr: PR,
      head_sha: "sha42",
      stage: "command_start",
      detail: "no start",
      attempts: 1,
      retry_cap: 3,
    });

    expect(await wakeOrHold(wakeDeps(), PR, "author replied", "author_reply")).toBe("held");
    expect(await wakeOrHold(wakeDeps(), PR, "second reply", "author_reply")).toBe("held");
    expect(await flushHeldWakes(wakeDeps(), PR)).toBe(0);

    expect(rig.store.heldWakes(PR)).toHaveLength(2);
    expect(births()).toBe(0);
  });

  describe("the handoff the worker takes them through", () => {
    // A store on the real clock: a delivery's lease is read against it.
    let store: StateStore;
    beforeEach(() => {
      store = new StateStore(":memory:");
      trackPr(store, PR);
    });
    afterEach(() => {
      store.close();
    });
    const hold = (text: string, reason = "author_reply"): number =>
      store.holdWakeWithIdentity(PR, text, reason).id;

    it("gives the worker a wake once, leased until it acks", () => {
      hold("author replied");
      const handoff = new HeldWakeHandoff(store);

      const [batch, ...rest] = handoff.take(PR);
      expect(rest).toEqual([]);
      expect(batch!.message).toBe("author replied");
      // Leased to this delivery: nobody else takes it, the daemon's flush included.
      expect(handoff.take(PR)).toEqual([]);

      handoff.ack(PR, batch!.id);

      expect(store.heldWakes(PR)).toEqual([]);
      expect(handoff.take(PR)).toEqual([]);
    });

    it("serves the supervisor's wakes dependency: take and ack by the request's PR", async () => {
      hold("author replied");
      const wakes = new HeldWakeHandoff(store).forWorker();

      const [batch] = await wakes.take({ pr: PR });
      expect(batch!.message).toBe("author replied");
      wakes.ack({ pr: PR }, batch!.id);

      expect(store.heldWakes(PR)).toEqual([]);
    });

    // Every wake is about the head the PR row holds: the host revives a wake's checkout at
    // it. The worker that takes held wakes after its own turn reads the checkout that turn
    // read, which a push landing meanwhile leaves at another head. Then the wakes stay
    // held, and go out once the worker has exited, through the host's wake path, which
    // revives the checkout at the row's head. A checkout head that cannot be read proves
    // nothing and holds them too.
    // MUTATION: make forWorker().take skip the checkout check — the recheck goes out into
    // the checkout at the old head, and this fails.
    it("holds the wakes from the worker while the PR's checkout is at another head than the row's", async () => {
      hold("recheck: push", "recheck:push");
      let at: string | null = "0ld";
      const asked: number[] = [];
      const wakes = new HeldWakeHandoff(store, {
        checkoutHead: async (pr) => {
          asked.push(pr);
          return at;
        },
      }).forWorker();

      expect(await wakes.take({ pr: PR })).toEqual([]);
      expect(store.heldWakes(PR)).toHaveLength(1);
      const held = store
        .recentEvents(20)
        .find((event) => event.kind === "wakes_held_checkout_behind");
      expect(JSON.parse(held?.payload ?? "{}")).toMatchObject({
        checkout_head: "0ld",
        pr_head: "abc1234",
      });

      at = null; // unreadable
      expect(await wakes.take({ pr: PR })).toEqual([]);

      at = "abc1234"; // the row's head
      const [batch] = await wakes.take({ pr: PR });
      expect(batch!.message).toBe("recheck: push");
      expect(asked).toEqual([PR, PR, PR]);
    });

    it("asks nothing of the checkout when the PR holds no wake", async () => {
      let asked = 0;
      const wakes = new HeldWakeHandoff(store, {
        checkoutHead: async () => {
          asked++;
          return null;
        },
      }).forWorker();
      expect(await wakes.take({ pr: PR })).toEqual([]);
      expect(asked).toBe(0);
    });

    it("names a delivery by its wakes, so a worker that died before acking is not sent it twice", () => {
      const id = hold("author replied");
      const [batch] = new HeldWakeHandoff(store).take(PR);
      expect(batch!.id).toBe(`held.${id}`);
    });

    it("delivers a burst of author replies as one unit, in order", () => {
      for (const text of ["reply one", "reply two", "reply three"])
        hold(text, AUTHOR_REPLY_WAKE_REASON);
      const handoff = new HeldWakeHandoff(store);

      const [batch] = handoff.take(PR);

      const at = ["reply one", "reply two", "reply three"].map((t) => batch!.message.indexOf(t));
      expect(at.every((i) => i >= 0)).toBe(true);
      expect(at).toEqual([...at].sort((a, b) => a - b));
      handoff.ack(PR, batch!.id);
      expect(store.heldWakes(PR)).toEqual([]);
      expect(
        store.db.prepare("SELECT COUNT(*) AS c FROM events WHERE kind = 'wakes_coalesced'").get(),
      ).toEqual({ c: 1 });
    });

    it("serves one unit at a time, oldest first: the next only after the last was acked", () => {
      hold("first wake", "recheck:push");
      hold("second wake", "recheck:ci");
      const handoff = new HeldWakeHandoff(store);

      const [one] = handoff.take(PR);
      expect(one!.message).toBe("first wake");
      expect(handoff.take(PR)).toEqual([]);
      handoff.ack(PR, one!.id);
      const [two] = handoff.take(PR);
      expect(two!.message).toBe("second wake");
    });

    it("refuses an ack for a delivery it did not hand out, or for another PR", () => {
      hold("author replied");
      const handoff = new HeldWakeHandoff(store);
      const [batch] = handoff.take(PR);

      expect(() => handoff.ack(PR, "held.999")).toThrow(/no wake delivery/);
      expect(() => handoff.ack(43, batch!.id)).toThrow(/no wake delivery/);
      expect(store.heldWakes(PR)).toHaveLength(1);
    });

    it("leaves a paused PR's recheck nudges held, as the injecting flush does", () => {
      hold("recheck: ci", "recheck:ci");
      store.db.prepare("UPDATE pr_state SET paused = 1 WHERE number = ?").run(PR);

      expect(new HeldWakeHandoff(store).take(PR)).toEqual([]);
      expect(store.heldWakes(PR)).toHaveLength(1);
    });

    it("reads an operator-recovered recheck as deferred by a pause, as the delivery does", () => {
      hold("recheck: ci", "operator_recovered:recheck:ci");
      expect(pauseDefersAllHeldWakes(store, PR)).toBe(false);
      store.db.prepare("UPDATE pr_state SET paused = 1 WHERE number = ?").run(PR);

      expect(pauseDefersAllHeldWakes(store, PR)).toBe(true);
      expect(new HeldWakeHandoff(store).take(PR)).toEqual([]);
      hold("author replied", AUTHOR_REPLY_WAKE_REASON);
      expect(pauseDefersAllHeldWakes(store, PR)).toBe(false);
    });

    it("re-offers an unacked unit under the id it had, though more replies arrived since", () => {
      const first = hold("reply one", AUTHOR_REPLY_WAKE_REASON);
      const [offered] = new HeldWakeHandoff(store).take(PR);
      expect(offered!.id).toBe(`held.${first}`);
      hold("reply two", AUTHOR_REPLY_WAKE_REASON);
      store.db
        .prepare("UPDATE pending_wakes SET claimed_at = ? WHERE id = ?")
        .run("2000-01-01T00:00:00.000Z", first);

      const [again] = new HeldWakeHandoff(store).take(PR);

      expect(again!.id).toBe(offered!.id);
      expect(again!.message).toBe("reply one");
    });

    it("releases nothing on its own: an unacked delivery waits out its lease", () => {
      hold("author replied");
      new HeldWakeHandoff(store).take(PR);

      // A second handoff (another daemon life) cannot take what is leased.
      expect(new HeldWakeHandoff(store).take(PR)).toEqual([]);
      expect(store.heldWakes(PR)).toHaveLength(1);
    });
  });
});

describe("closing a PR ends its worker", () => {
  it("fences the worker, cancels a wake's command and refuses every later wake", async () => {
    trackPr(rig.store, PR);
    await rig.hooks.inject(PR, "author replied");
    const row = rig.store.activeSessionCommand(SESSION)!;
    rig.store.setPrState(PR, "closed");

    await rig.hooks.archiveAndClose(PR);

    expect(rig.isRunning(SESSION)).toBe(false);
    expect(rig.store.getSessionCommand(row.id)?.status).toBe("cancelled");
    await expect(rig.hooks.inject(PR, "late reply")).rejects.toThrow(/is closed/);
    expect(births()).toBe(1);
  });

  it("ends a round's worker too, and leaves the round's own command to its merits lifecycle", async () => {
    const row = await dispatched();
    rig.store.setPrState(PR, "closed");

    await rig.hooks.archiveAndClose(PR);

    expect(rig.isRunning(SESSION)).toBe(false);
    expect(rig.store.getSessionCommand(row.id)?.status).toBe("running");
  });
});

describe("operator-recovery's restart-session on the worker host", () => {
  const sessionDir = (): string => join(rig.root, "state", "pi-sessions", SESSION);
  const ledger = (): string => join(rig.root, "state", "ledgers", `pr-${PR}.md`);

  function seedSession(): string {
    mkdirSync(sessionDir(), { recursive: true });
    const file = join(sessionDir(), "2026-10-19T10-00-00Z_abc.jsonl");
    writeFileSync(file, '{"type":"session","id":"abc"}\n');
    mkdirSync(join(rig.root, "state", "ledgers"), { recursive: true });
    writeFileSync(ledger(), `LEDGER PR #${PR} @ abc1234\nSETTLED: lock order ok\n`);
    return file;
  }

  it("fences the worker, rotates the JSONL, keeps the ledger, and cancels the command", async () => {
    const row = await dispatched();
    const file = seedSession();
    expect(rig.isRunning(SESSION)).toBe(true);

    const result = await recoverPrForOperator(
      {
        store: rig.store,
        pump: async () => {},
        killSession: (pr) => rig.host.killSession(pr),
        rotateSession: (pr) => rig.host.rotateSession(pr),
      },
      PR,
      "restart-session",
    );

    // The worker was ended through the supervisor's fence, and proven gone.
    expect(rig.isRunning(SESSION)).toBe(false);
    expect(rig.lifecycle()).toContain(`kill ${SESSION}`);
    expect(result).toMatchObject({ cancelled_session_commands: [row.id] });
    // The next worker finds no JSONL to resume: it births a session.
    expect(existsSync(file)).toBe(false);
    expect(newestSessionFile(sessionDir())).toBeUndefined();
    expect(readdirSync(sessionDir()).some((f) => f.includes(".jsonl.rotated-"))).toBe(true);
    // ...and the round order re-hands it the ledger, which the rotation did not touch.
    expect(readLedgerCarry(ledger(), PR).carry?.text).toContain("SETTLED: lock order ok");
    expect(events("session_rotated")).toHaveLength(1);
  });

  it("will not rotate beside a worker that is still there", async () => {
    await dispatched();
    const file = seedSession();
    expect(() => rig.host.rotateSession(PR)).toThrow(/has a worker/);
    expect(existsSync(file)).toBe(true);
  });

  it("will not rotate the JSONL a takeover or debug pane holds", async () => {
    const file = seedSession();
    expect(
      rig.store.grantHostLease({
        pr: PR,
        kind: "takeover",
        token: "t1",
        commandId: "takeover-t1",
        holder: "operator",
        at: new Date().toISOString(),
      }).ok,
    ).toBe(true);
    expect(() => rig.host.rotateSession(PR)).toThrow(/takeover lease/);
    expect(existsSync(file)).toBe(true);
  });

  it("an undone rotation brings the session back", async () => {
    const file = seedSession();
    const undo = rig.host.rotateSession(PR);
    expect(existsSync(file)).toBe(false);
    undo();
    expect(existsSync(file)).toBe(true);
  });
});
