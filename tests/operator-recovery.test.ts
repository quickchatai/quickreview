import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MutationGate, type GateResult } from "@quickchatai/pi-quickreview/src/gate.js";
import type { FetchFn, TokenMinter } from "@quickchatai/pi-quickreview/src/githubAuth.js";
import type { RoundOrder } from "@quickchatai/pi-quickreview/src/types.js";
import { parseConfig, type Config } from "../src/config.js";
import { dispatchOnce, type DispatchAdapter } from "../src/dispatch.js";
import { GitHubAdapter, type PrFileEntry } from "../src/github.js";
import {
  recoverPrForOperator,
  tendParkedReviews,
  type ParkedReviewDeps,
} from "../src/operator-recovery.js";
import { StateStore, type ReviewFailureRow } from "../src/state.js";
import { applyEvent } from "../src/statemachine.js";
import { HEAVY_TIMEOUT_MS } from "./helpers/suite-timeouts.js";

const T0 = "2026-08-31T08:00:00.000Z";
const stores: StateStore[] = [];
const dirs: string[] = [];

afterEach(() => {
  for (const store of stores.splice(0)) store.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function setup(pr = 5409) {
  const store = new StateStore(":memory:", () => new Date(T0));
  stores.push(store);
  store.upsertPr({
    number: pr,
    state: "queued",
    head_sha: "a".repeat(40),
    title: `PR ${pr}`,
    author: "alice",
    trigger_ts: T0,
    stale_recheck: 0,
    migration_gate: 0,
  });
  const dir = mkdtempSync(join(tmpdir(), "qcr-operator-recovery-"));
  dirs.push(dir);
  return { store, dir, pr };
}

function postingReceiptFailure(
  store: StateStore,
  dir: string,
  pr: number,
  withAuthorReply = false,
  verdict: "REQUEST_CHANGES" | "APPROVE" = "REQUEST_CHANGES",
  shellOnlyMark = false,
  commandTerminal: "acked" | "failed" = "acked",
) {
  const head = "a".repeat(40);
  store.recordReviewedHead(pr, {
    head_sha: head,
    verdict,
    posted_event: verdict,
    round_no: 8,
  });
  if (shellOnlyMark)
    store.db.prepare("UPDATE reviewed_heads SET verdict=NULL, round_no=NULL WHERE pr=?").run(pr);
  if (withAuthorReply) store.noteAuthorReply(pr, T0);
  store.setPrState(pr, "reviewing");
  const roundId = store.startRound(pr, "re-review", ["pass-baseline"], 75);
  const roundNo = store.roundsFor(pr)[0]!.round_no;
  const payload = "round order\n";
  const payloadPath = join(dir, "posting.payload.md");
  const injectPath = join(dir, "posting.inject.md");
  writeFileSync(payloadPath, payload);
  writeFileSync(injectPath, payload);
  const commandId = "cmd-posting";
  store.createSessionCommand({
    id: commandId,
    pr,
    session: `pr-${pr}`,
    kind: "round",
    round_no: roundNo,
    payload_sha256: createHash("sha256").update(payload).digest("hex"),
    payload_path: payloadPath,
    inject_path: injectPath,
    next_check_at: T0,
  });
  if (commandTerminal === "failed")
    store.failPendingSessionCommand(commandId, "posting receipt absent");
  else {
    expect(store.claimSessionCommand(commandId, "test-owner", T0)).toBeDefined();
    expect(store.markSessionCommandStarted(commandId, "test-owner", T0)).toBe(true);
    expect(store.finishSessionCommand(commandId, "test-owner", "acked")).toBe(true);
  }
  store.markRoundCancelled(roundId, "posting receipt absent", "infrastructure_failure");
  store.setPrState(pr, "queued");
  const failure = store.openReviewFailure({
    pr,
    command_id: commandId,
    round_id: roundId,
    round_no: roundNo,
    head_sha: head,
    stage: "posting_receipt",
    detail: "receipt absent",
    attempts: 1,
    retry_cap: 0,
  });
  return { failure, commandId, roundId, roundNo, head };
}

function command(
  store: StateStore,
  dir: string,
  pr: number,
  kind: "round" | "wake" = "round",
  payload = kind === "round" ? "round order\n" : "author reply\n",
) {
  const payloadPath = join(dir, `${kind}.payload.md`);
  const injectPath = join(dir, `${kind}.inject.md`);
  writeFileSync(payloadPath, payload);
  writeFileSync(injectPath, payload);
  const row = store.createSessionCommand({
    id: `cmd-${kind}`,
    pr,
    session: `pr-${pr}`,
    kind,
    round_no: kind === "round" ? 9 : null,
    payload_sha256: createHash("sha256").update(payload).digest("hex"),
    payload_path: payloadPath,
    inject_path: injectPath,
    next_check_at: T0,
  });
  return { row, payload, payloadPath, injectPath };
}

describe("operator PR recovery", () => {
  it(
    "refuses rerun-round while durable session ownership still blocks dispatch",
    { timeout: HEAVY_TIMEOUT_MS },
    async () => {
      const { store, dir, pr } = setup();
      command(store, dir, pr);
      const pump = vi.fn(async () => {});

      const result = await recoverPrForOperator({ store, pump }, pr, "rerun-round");

      expect(result).toMatchObject({ ok: false, blocking_command: "cmd-round" });
      expect(result.reason).toContain("restart-session");
      expect(pump).not.toHaveBeenCalled();
      expect(store.blockingSessionCommand(`pr-${pr}`)?.id).toBe("cmd-round");
    },
  );

  it("restart-session fences the old consumer, clears its round command, and proves redispatch", async () => {
    const { store, dir, pr } = setup();
    const c = command(store, dir, pr);
    const killSession = vi.fn(async () => {});
    const pump = vi.fn(async () => {
      store.setPrState(pr, "reviewing");
      store.startRound(pr, "re-review", ["pass-baseline"], 75);
      return;
    });

    const result = await recoverPrForOperator({ store, pump, killSession }, pr, "restart-session");

    expect(killSession).toHaveBeenCalledWith(pr);
    expect(readFileSync(c.payloadPath, "utf8")).toBe(c.payload); // immutable evidence stays
    expect(store.getSessionCommand(c.row.id)?.status).toBe("cancelled");
    expect(store.blockingSessionCommand(`pr-${pr}`)).toBeUndefined();
    expect(result).toMatchObject({
      ok: true,
      redispatched: true,
      cancelled_session_commands: [c.row.id],
    });
  });

  it("rerun-round and restart-session unpark a PR the worker breaker parked", async () => {
    const park = (store: StateStore, pr: number): void => {
      for (let i = 0; i < 2; i++)
        store.recordWorkerFailure(pr, { commandId: `w${i}`, error: "boom", at: T0, parkAfter: 2 });
      expect(store.isWorkerParked(pr)).toBe(true);
    };
    const rerun = setup(5410);
    park(rerun.store, rerun.pr);
    await recoverPrForOperator(
      { store: rerun.store, pump: async () => {} },
      rerun.pr,
      "rerun-round",
    );
    expect(rerun.store.workerBreaker(rerun.pr)).toBeUndefined();
    expect(
      (
        rerun.store.db
          .prepare("SELECT COUNT(*) AS c FROM events WHERE kind='worker_unparked'")
          .get() as {
          c: number;
        }
      ).c,
    ).toBe(1);

    const restart = setup(5411);
    park(restart.store, restart.pr);
    command(restart.store, restart.dir, restart.pr);
    await recoverPrForOperator(
      { store: restart.store, pump: async () => {}, killSession: async () => {} },
      restart.pr,
      "restart-session",
    );
    expect(restart.store.workerBreaker(restart.pr)).toBeUndefined();
  });

  it("restores a cancelled wake ahead of dispatch and reports that no round started", async () => {
    const { store, dir, pr } = setup(5454);
    const c = command(store, dir, pr, "wake", "zażółć 🧭\0\n");
    const pump = vi.fn(async () => {
      expect(store.heldWakes(pr).map((wake) => wake.payload)).toEqual([c.payload]);
      return;
    });

    const result = await recoverPrForOperator(
      { store, pump, killSession: async () => {} },
      pr,
      "restart-session",
    );

    expect(result).toMatchObject({ ok: false, redispatched: false, recovered_wakes: 1 });
    expect(result.reason).toContain("held conversational wake");
    expect(store.heldWakes(pr).map((wake) => wake.payload)).toEqual([c.payload]);
  });

  it("refuses to cancel a successor command that appears while the old session is being fenced", async () => {
    const { store, dir, pr } = setup();
    const old = command(store, dir, pr, "round");
    const successorPayload = "successor round\n";
    const successorPayloadPath = join(dir, "successor.payload.md");
    const successorInjectPath = join(dir, "successor.inject.md");
    writeFileSync(successorPayloadPath, successorPayload);
    writeFileSync(successorInjectPath, successorPayload);
    const pump = vi.fn(async () => {});

    await expect(
      recoverPrForOperator(
        {
          store,
          pump,
          killSession: async () => {
            store.claimSessionCommand(old.row.id, "bridge-old", T0);
            store.markSessionCommandStarted(old.row.id, "bridge-old", T0);
            store.finishSessionCommand(old.row.id, "bridge-old", "acked");
            store.createSessionCommand({
              id: "cmd-successor",
              pr,
              session: `pr-${pr}`,
              kind: "round",
              round_no: 10,
              payload_sha256: createHash("sha256").update(successorPayload).digest("hex"),
              payload_path: successorPayloadPath,
              inject_path: successorInjectPath,
              next_check_at: T0,
            });
          },
        },
        pr,
        "restart-session",
      ),
    ).rejects.toThrow(/blocker set changed/);

    expect(pump).not.toHaveBeenCalled();
    expect(store.getSessionCommand("cmd-successor")?.status).toBe("pending");
    expect(readFileSync(successorInjectPath, "utf8")).toBe(successorPayload);
  });

  it("never reopens a PR that closes while its old session is being fenced", async () => {
    const { store, dir, pr } = setup();
    command(store, dir, pr, "round");
    const pump = vi.fn(async () => {});

    const result = await recoverPrForOperator(
      {
        store,
        pump,
        killSession: async () => {
          store.setPrState(pr, "closed");
        },
      },
      pr,
      "restart-session",
    );

    expect(result).toMatchObject({ ok: false, redispatched: false, no_op_state: "closed" });
    expect(store.getPr(pr)?.state).toBe("closed");
  });

  it("changes nothing when the old session cannot be fenced", async () => {
    const { store, dir, pr } = setup();
    const c = command(store, dir, pr, "wake");
    const pump = vi.fn(async () => {});

    await expect(
      recoverPrForOperator(
        {
          store,
          pump,
          killSession: async () => {
            throw new Error("tmux survived");
          },
        },
        pr,
        "restart-session",
      ),
    ).rejects.toThrow(/tmux survived/);

    expect(pump).not.toHaveBeenCalled();
    expect(store.blockingSessionCommand(`pr-${pr}`)?.id).toBe(c.row.id);
    expect(readFileSync(c.injectPath, "utf8")).toBe(c.payload);
    expect(store.heldWakes(pr)).toEqual([]);
  });

  it("restart-session rotates the session after the kill and before the command is released", async () => {
    const { store, dir, pr } = setup();
    const c = command(store, dir, pr);
    const order: string[] = [];
    const killSession = vi.fn(async () => void order.push("kill"));
    const rotateSession = vi.fn(async () => {
      order.push(`rotate (command ${store.getSessionCommand(c.row.id)?.status})`);
      return () => void order.push("undo");
    });
    const pump = vi.fn(async () => {
      order.push("pump");
      store.setPrState(pr, "reviewing");
      store.startRound(pr, "re-review", ["pass-baseline"], 75);
    });

    const result = await recoverPrForOperator(
      { store, pump, killSession, rotateSession },
      pr,
      "restart-session",
    );

    // The old worker is gone and the command still owns the slot while the JSONL
    // moves: no worker can start and resume it between the two.
    expect(order).toEqual(["kill", "rotate (command pending)", "pump"]);
    expect(rotateSession).toHaveBeenCalledWith(pr);
    expect(result).toMatchObject({ ok: true, redispatched: true });
  });

  it("restart-session puts the rotated session back when the release is refused", async () => {
    const { store, dir, pr } = setup();
    const c = command(store, dir, pr);
    const undo = vi.fn();
    const killSession = vi.fn(async () => {
      // The blocker set changes while the kill is in flight: the release must refuse.
      store.db.prepare("UPDATE session_commands SET status='cancelled' WHERE id=?").run(c.row.id);
    });
    const pump = vi.fn(async () => {});

    await expect(
      recoverPrForOperator(
        { store, pump, killSession, rotateSession: async () => undo },
        pr,
        "restart-session",
      ),
    ).rejects.toThrow();

    expect(undo).toHaveBeenCalledTimes(1);
    expect(pump).not.toHaveBeenCalled();
  });

  it("restart-session without a rotate hook (the tmux host births afresh) is unchanged", async () => {
    const { store, dir, pr } = setup();
    command(store, dir, pr);
    const result = await recoverPrForOperator(
      { store, pump: vi.fn(async () => {}), killSession: vi.fn(async () => {}) },
      pr,
      "restart-session",
    );
    expect(result).toMatchObject({ cancelled_session_commands: ["cmd-round"] });
  });

  it("the daemon's restart-session hook is the worker host's proven-gone kill, never a bare has-session probe", () => {
    // `Tmux.hasSession` reads every failed probe as absence; the worker host's
    // `killSession` returns only once the worker is reaped and throws when it
    // outlives the kill — the throw above that leaves ownership unchanged.
    const wire = readFileSync(join(import.meta.dirname, "..", "src", "wire.ts"), "utf8");
    const hook = /return recoverPrForOperator\(\s*\{[\s\S]*?\},\s*target,\s*"restart-session"/.exec(
      wire,
    );
    expect(hook).not.toBeNull();
    expect(hook![0]).toMatch(/killSession: \(pr\) => workerWorld\.host\.killSession\(pr\),/);
    expect(hook![0]).not.toMatch(/hasSession/);
  });

  it("changes nothing when immutable payload evidence is corrupt", async () => {
    const { store, dir, pr } = setup();
    const c = command(store, dir, pr);
    writeFileSync(c.payloadPath, "corrupt\n");
    const killSession = vi.fn(async () => {});
    const pump = vi.fn(async () => {});

    const result = await recoverPrForOperator({ store, pump, killSession }, pr, "restart-session");

    expect(result).toMatchObject({ ok: false });
    expect(result.reason).toContain("payload hash");
    expect(killSession).not.toHaveBeenCalled();
    expect(pump).not.toHaveBeenCalled();
    expect(store.blockingSessionCommand(`pr-${pr}`)?.id).toBe(c.row.id);
  });

  it("retires an impossible same-head posting-receipt retry without dispatch", async () => {
    const { store, dir, pr } = setup();
    const fixture = postingReceiptFailure(store, dir, pr);
    const pump = vi.fn(async () => {});

    const result = await recoverPrForOperator({ store, pump }, pr, "rerun-round");

    expect(result).toMatchObject({
      ok: true,
      redispatched: false,
      exact_head_retired: true,
      recovery_hold_cleared: fixture.failure.incident_id,
      restored_state: "awaiting_author",
    });
    expect(pump).not.toHaveBeenCalled();
    expect(store.getPr(pr)?.state).toBe("awaiting_author");
    expect(store.getSessionCommand(fixture.commandId)?.status).toBe("acked");
    expect(store.openReviewFailure(pr)).toBeUndefined();
    expect(store.roundsFor(pr).find((round) => round.id === fixture.roundId)?.status).toBe(
      "cancelled",
    );
    const event = store
      .eventsOn("2026-08-31")
      .find((row) => row.kind === "exact_head_review_failure_retired");
    expect(JSON.parse(event!.payload!)).toMatchObject({
      incident_id: fixture.failure.incident_id,
      command_id: fixture.commandId,
      round_id: fixture.roundId,
      head_sha: fixture.head,
      standing_verdict: "REQUEST_CHANGES",
      restored_state: "awaiting_author",
    });
  });

  it("recognizes a substantive shell-only posting mark before verdict enrichment", async () => {
    const { store, dir, pr } = setup();
    postingReceiptFailure(store, dir, pr, false, "REQUEST_CHANGES", true);
    expect(store.reviewedHead(pr)).toMatchObject({
      verdict: null,
      posted_event: "REQUEST_CHANGES",
      round_no: null,
    });
    const pump = vi.fn(async () => {});

    const result = await recoverPrForOperator({ store, pump }, pr, "rerun-round");

    expect(result).toMatchObject({
      ok: true,
      redispatched: false,
      exact_head_retired: true,
      restored_state: "awaiting_author",
    });
    expect(pump).not.toHaveBeenCalled();
  });

  it("cancels an exact failed command while retiring its receipt debt", async () => {
    const { store, dir, pr } = setup();
    const fixture = postingReceiptFailure(
      store,
      dir,
      pr,
      false,
      "REQUEST_CHANGES",
      false,
      "failed",
    );
    const pump = vi.fn(async () => {});

    const result = await recoverPrForOperator({ store, pump }, pr, "rerun-round");

    expect(result).toMatchObject({
      ok: true,
      exact_head_retired: true,
      restored_state: "awaiting_author",
    });
    expect(store.getSessionCommand(fixture.commandId)?.status).toBe("cancelled");
    expect(pump).not.toHaveBeenCalled();
  });

  it.each([false, true])(
    "restores tracked for an exact-head standing approval (shellOnly=%s)",
    async (shellOnly) => {
      const { store, dir, pr } = setup();
      postingReceiptFailure(store, dir, pr, false, "APPROVE", shellOnly);
      const pump = vi.fn(async () => {});

      const result = await recoverPrForOperator({ store, pump }, pr, "rerun-round");

      expect(result).toMatchObject({
        ok: true,
        exact_head_retired: true,
        restored_state: "tracked",
      });
      expect(store.getPr(pr)?.state).toBe("tracked");
      expect(pump).not.toHaveBeenCalled();
    },
  );

  it.each(["COMMENT", "NEEDS_HUMAN", "request_changes", ""])(
    "does not treat posted event %j as substantive proof",
    (postedEvent) => {
      const { store, dir, pr } = setup();
      const fixture = postingReceiptFailure(store, dir, pr, false, "REQUEST_CHANGES", true);
      store.db.prepare("UPDATE reviewed_heads SET posted_event=? WHERE pr=?").run(postedEvent, pr);

      expect(
        store.resolveExactHeadReviewedFailure({
          pr,
          incident_id: fixture.failure.incident_id,
          command_id: fixture.commandId,
          round_id: fixture.roundId,
          round_no: fixture.roundNo,
          head_sha: fixture.head,
        }),
      ).toEqual({ kind: "not_applicable" });
      expect(store.openReviewFailure(pr)?.work_owed).toBe(1);
    },
  );

  it("refuses mismatched failed-round identity without clearing or dispatching", async () => {
    const { store, dir, pr } = setup();
    const fixture = postingReceiptFailure(store, dir, pr);
    store.db
      .prepare("UPDATE review_failures SET round_id=? WHERE incident_id=?")
      .run(fixture.roundId + 999, fixture.failure.incident_id);
    const pump = vi.fn(async () => {});

    const result = await recoverPrForOperator({ store, pump }, pr, "rerun-round");

    expect(result).toMatchObject({
      ok: false,
      reason: expect.stringContaining("command/round identity"),
    });
    expect(store.openReviewFailure(pr)?.work_owed).toBe(1);
    expect(store.getSessionCommand(fixture.commandId)?.status).toBe("acked");
    expect(pump).not.toHaveBeenCalled();
  });

  it("refuses a second failed owner even under a malformed session name", async () => {
    const { store, dir, pr } = setup();
    const fixture = postingReceiptFailure(store, dir, pr);
    store.createSessionCommand({
      id: "legacy-failed",
      pr,
      session: "overseer",
      kind: "wake",
      round_no: null,
      payload_sha256: "hash",
      payload_path: join(dir, "legacy.payload"),
      inject_path: join(dir, "legacy.inject"),
      next_check_at: T0,
    });
    store.failPendingSessionCommand("legacy-failed", "legacy owner failed");
    const pump = vi.fn(async () => {});

    const result = await recoverPrForOperator({ store, pump }, pr, "rerun-round");

    expect(result).toMatchObject({ ok: false, reason: expect.stringContaining("legacy-failed") });
    expect(store.openReviewFailure(pr)?.incident_id).toBe(fixture.failure.incident_id);
    expect(store.getSessionCommand(fixture.commandId)?.status).toBe("acked");
    expect(pump).not.toHaveBeenCalled();
  });

  it("ignores obsolete failed commands whose rounds are already terminal", async () => {
    const { store, dir, pr } = setup();
    const fixture = postingReceiptFailure(store, dir, pr);
    store.setPrState(pr, "reviewing");
    const obsoleteRoundId = store.startRound(pr, "re-review", [], 75);
    const obsoleteRoundNo = store
      .roundsFor(pr)
      .find((round) => round.id === obsoleteRoundId)!.round_no;
    store.createSessionCommand({
      id: "obsolete-round-command",
      pr,
      session: `pr-${pr}`,
      kind: "round",
      round_no: obsoleteRoundNo,
      payload_sha256: "hash",
      payload_path: join(dir, "obsolete.payload"),
      inject_path: join(dir, "obsolete.inject"),
      next_check_at: T0,
    });
    store.failPendingSessionCommand("obsolete-round-command", "old failed attempt");
    store.markRoundCancelled(obsoleteRoundId, "old terminal attempt", "infrastructure_failure");
    store.setPrState(pr, "queued");
    const pump = vi.fn(async () => {});

    const result = await recoverPrForOperator({ store, pump }, pr, "rerun-round");

    expect(result).toMatchObject({ ok: true, exact_head_retired: true });
    expect(store.getSessionCommand(fixture.commandId)?.status).toBe("acked");
    expect(store.getSessionCommand("obsolete-round-command")?.status).toBe("failed");
  });

  it("is transactionally idempotent for the same captured incident", () => {
    const { store, dir, pr } = setup();
    const fixture = postingReceiptFailure(store, dir, pr);
    const input = {
      pr,
      incident_id: fixture.failure.incident_id,
      command_id: fixture.commandId,
      round_id: fixture.roundId,
      round_no: fixture.roundNo,
      head_sha: fixture.head,
    };

    expect(store.resolveExactHeadReviewedFailure(input)).toMatchObject({
      kind: "resolved",
      already_resolved: false,
    });
    // Idempotence is a historical exact-identity receipt: later evidence does
    // not rewrite the already-committed result or emit a second event.
    store.noteAuthorReply(pr, T0);
    store.upsertPr({
      number: pr,
      state: "queued",
      head_sha: "b".repeat(40),
      title: `PR ${pr}`,
      author: "alice",
      trigger_ts: T0,
      trigger_provenance: "human",
      stale_recheck: 0,
      migration_gate: 0,
    });
    expect(store.resolveExactHeadReviewedFailure(input)).toMatchObject({
      kind: "resolved",
      already_resolved: true,
    });
    expect(store.getPr(pr)).toMatchObject({
      head_sha: "b".repeat(40),
      trigger_provenance: "human",
    });
    expect(
      store
        .eventsOn("2026-08-31")
        .filter((row) => row.kind === "exact_head_review_failure_retired"),
    ).toHaveLength(1);
  });

  it("preserves a fresh human retrigger through ordinary recovery", async () => {
    const { store, dir, pr } = setup();
    postingReceiptFailure(store, dir, pr);
    const humanTs = "2026-08-31T08:05:00.000Z";
    store.db
      .prepare("UPDATE pr_state SET trigger_ts=?, trigger_provenance='human' WHERE number=?")
      .run(humanTs, pr);
    const pump = vi.fn(async () => {});

    const result = await recoverPrForOperator({ store, pump }, pr, "rerun-round");

    expect(result).toMatchObject({ ok: false, redispatched: false });
    expect(result).not.toHaveProperty("exact_head_retired");
    expect(store.getPr(pr)).toMatchObject({
      state: "queued",
      trigger_ts: humanTs,
      trigger_provenance: "human",
    });
    expect(store.openReviewFailure(pr)).toBeUndefined();
    expect(pump).toHaveBeenCalledOnce();
  });

  // MUTATION: drop the liftSelfRequeueBackoff call from operator recovery —
  // u keeps the human row's FIFO identity, nothing else lifts the backoff, and
  // the pump holds the round u asked for; this fails.
  it("lifts a self-requeue's backoff on a human row it keeps queued", async () => {
    const { store, pr } = setup();
    store.db.prepare("UPDATE pr_state SET trigger_provenance='human' WHERE number=?").run(pr);
    const queued = store.getPr(pr)!;
    store.logEvent("round_self_requeued", pr, {
      head_sha: queued.head_sha,
      not_before: "2026-08-31T08:08:00.000Z",
      queued_head_sha: queued.head_sha,
      queued_trigger_ts: queued.trigger_ts,
    });
    expect(store.selfRequeueNotBefore(pr, queued)).toBe("2026-08-31T08:08:00.000Z");
    let heldAtPump: string | undefined = "unread";
    const pump = vi.fn(async () => {
      heldAtPump = store.selfRequeueNotBefore(pr, store.getPr(pr)!);
    });

    await recoverPrForOperator({ store, pump }, pr, "rerun-round");

    expect(store.getPr(pr)).toMatchObject({ trigger_ts: T0, trigger_provenance: "human" });
    expect(heldAtPump).toBeUndefined();
  });

  it("restart-session preserves a human retrigger that arrived while it awaited the kill", async () => {
    const { store, dir, pr } = setup();
    command(store, dir, pr);
    const humanTs = "2026-08-31T08:05:00.000Z";
    const killSession = vi.fn(async () => {
      store.db
        .prepare(
          "UPDATE pr_state SET state='queued', trigger_ts=?, trigger_provenance='human' WHERE number=?",
        )
        .run(humanTs, pr);
    });
    const pump = vi.fn(async () => {});

    await recoverPrForOperator({ store, pump, killSession }, pr, "restart-session");

    expect(killSession).toHaveBeenCalledWith(pr);
    expect(store.getPr(pr)).toMatchObject({ trigger_ts: humanTs, trigger_provenance: "human" });
  });

  it("preserves a held wake by falling through to ordinary recovery", async () => {
    const { store, dir, pr } = setup();
    postingReceiptFailure(store, dir, pr);
    store.holdWake(pr, "author reply", "author_reply");
    const pump = vi.fn(async () => {});

    const result = await recoverPrForOperator({ store, pump }, pr, "rerun-round");

    expect(result).toMatchObject({ ok: false, redispatched: false });
    expect(result).not.toHaveProperty("exact_head_retired");
    expect(store.heldWakes(pr).map((wake) => wake.payload)).toEqual(["author reply"]);
    expect(pump).toHaveBeenCalledOnce();
  });

  it("promotes successor work instead of retiring it as already reviewed", async () => {
    const { store, dir, pr } = setup();
    const fixture = postingReceiptFailure(store, dir, pr);
    store.recordSuccessor({
      pr,
      predecessor_round_id: fixture.roundId,
      head_sha: "b".repeat(40),
      provenance: "system",
      reason: "push",
    });
    const pump = vi.fn(async () => {
      expect(store.getPr(pr)?.head_sha).toBe("b".repeat(40));
      store.setPrState(pr, "reviewing");
      store.startRound(pr, "re-review", ["pass-baseline"], 75);
      return;
    });

    const result = await recoverPrForOperator({ store, pump }, pr, "rerun-round");

    expect(result).toMatchObject({ ok: true, redispatched: true });
    expect(result).not.toHaveProperty("exact_head_retired");
    expect(store.successorFor(pr)?.head_sha).toBe("b".repeat(40));
  });

  it("keeps the ordinary recovery path when an author reply is new evidence", async () => {
    const { store, dir, pr } = setup();
    postingReceiptFailure(store, dir, pr, true);
    const pump = vi.fn(async () => {
      store.setPrState(pr, "reviewing");
      store.startRound(pr, "re-review", ["pass-baseline"], 75);
      return;
    });

    const result = await recoverPrForOperator({ store, pump }, pr, "rerun-round");

    expect(result).toMatchObject({ ok: true, redispatched: true });
    expect(result).not.toHaveProperty("exact_head_retired");
    expect(pump).toHaveBeenCalledOnce();
  });

  it("does not call a mere pump invocation success when the PR stays queued", async () => {
    const { store, pr } = setup();

    const result = await recoverPrForOperator({ store, pump: async () => {} }, pr, "rerun-round");

    expect(result).toMatchObject({ ok: false, redispatched: false });
    expect(result.reason).toContain("no running round");
  });

  it("does not infer redispatch from reviewing state without a running round", async () => {
    const { store, pr } = setup();

    const result = await recoverPrForOperator(
      {
        store,
        pump: async () => {
          store.setPrState(pr, "reviewing");
          return;
        },
      },
      pr,
      "rerun-round",
    );

    expect(result).toMatchObject({ ok: false, redispatched: false, no_op_state: "reviewing" });
    expect(result.reason).toContain("no running round");
  });

  it("refuses a non-UTF8 command payload instead of changing its bytes", async () => {
    const { store, dir, pr } = setup();
    const c = command(store, dir, pr, "wake");
    const bytes = Buffer.from([0xff, 0xfe, 0xfd]);
    writeFileSync(c.payloadPath, bytes);
    store.db
      .prepare("UPDATE session_commands SET payload_sha256=? WHERE id=?")
      .run(createHash("sha256").update(bytes).digest("hex"), c.row.id);

    const result = await recoverPrForOperator(
      {
        store,
        pump: async () => {},
        killSession: async () => {},
      },
      pr,
      "restart-session",
    );

    expect(result).toMatchObject({ ok: false });
    expect(result.reason).toContain("not UTF-8");
    expect(store.blockingSessionCommand(`pr-${pr}`)?.id).toBe(c.row.id);
  });
});

describe("restart command delivery receipts", () => {
  it("does not kill a replacement session when the same command delivery is replayed", async () => {
    const { store } = setup();
    const pump = vi.fn(async () => {});
    const killSession = vi.fn(async () => {});
    const deps = { store, pump, killSession, deliveryKey: "watcher/restart/version-1" };
    const first = await recoverPrForOperator(deps, 5409, "restart-session");
    expect(await recoverPrForOperator(deps, 5409, "restart-session")).toEqual(first);
    expect(killSession).toHaveBeenCalledTimes(1);
  });
  it("retains an uncertain restart rather than repeating a potentially completed kill", async () => {
    const { store } = setup();
    const pump = vi.fn(async () => {});
    const killSession = vi
      .fn()
      .mockRejectedValueOnce(new Error("kill acknowledgement lost"))
      .mockResolvedValue(undefined);
    const deps = { store, pump, killSession, deliveryKey: "watcher/restart/version-2" };
    await expect(recoverPrForOperator(deps, 5409, "restart-session")).rejects.toThrow(
      "kill acknowledgement lost",
    );
    expect(await recoverPrForOperator(deps, 5409, "restart-session")).toMatchObject({
      ok: false,
      reason: expect.stringMatching(/unknown/),
    });
    expect(killSession).toHaveBeenCalledTimes(1);
  });
});

describe("restart-session never acts beside a pane that holds the session", () => {
  const grant = (store: StateStore, pr: number, kind: "takeover" | "debug") =>
    store.grantHostLease({
      pr,
      kind,
      token: `t-${kind}`,
      commandId: `${kind}-t`,
      holder: "operator",
      at: T0,
    });

  it("refuses under a takeover lease: no kill, no rotation, nothing requeued", async () => {
    const { store, pr } = setup();
    expect(grant(store, pr, "takeover").ok).toBe(true);
    const killSession = vi.fn(async () => {});
    const rotateSession = vi.fn(async () => () => {});
    const pump = vi.fn(async () => {});

    const result = await recoverPrForOperator(
      { store, pump, killSession, rotateSession, workerRuns: () => false },
      pr,
      "restart-session",
    );

    expect(result).toMatchObject({ ok: false });
    expect(result.reason).toContain("takeover lease");
    expect(result.reason).toContain("release");
    expect(killSession).not.toHaveBeenCalled();
    expect(rotateSession).not.toHaveBeenCalled();
    expect(pump).not.toHaveBeenCalled();
    expect(store.hostLease(pr)?.kind).toBe("takeover");
  });

  it("refuses under a debug lease, and leaves the pane's round command running", async () => {
    const { store, dir, pr } = setup();
    const c = command(store, dir, pr);
    // the debug round adopts the pending round order, and its pane runs it
    expect(grant(store, pr, "debug").ok).toBe(true);
    expect(store.claimSessionCommand(c.row.id, "debug-pane", T0)).toBeDefined();
    const killSession = vi.fn(async () => {});
    const rotateSession = vi.fn(async () => () => {});
    const pump = vi.fn(async () => {});

    const result = await recoverPrForOperator(
      { store, pump, killSession, rotateSession, workerRuns: () => false },
      pr,
      "restart-session",
    );

    expect(result).toMatchObject({ ok: false });
    expect(result.reason).toContain("debug lease");
    expect(killSession).not.toHaveBeenCalled();
    expect(rotateSession).not.toHaveBeenCalled();
    expect(store.getSessionCommand(c.row.id)?.status).toBe("running");
    expect(store.blockingSessionCommand(`pr-${pr}`)?.id).toBe(c.row.id);
  });

  it("refuses a lease granted while the kill was in flight, before anything rotates", async () => {
    const { store, pr } = setup();
    const killSession = vi.fn(async () => {
      expect(grant(store, pr, "takeover").ok).toBe(true);
    });
    const rotateSession = vi.fn(async () => () => {});
    const pump = vi.fn(async () => {});

    const result = await recoverPrForOperator(
      { store, pump, killSession, rotateSession, workerRuns: () => false },
      pr,
      "restart-session",
    );

    expect(killSession).toHaveBeenCalledWith(pr);
    expect(result).toMatchObject({ ok: false });
    expect(result.reason).toContain("takeover lease");
    expect(rotateSession).not.toHaveBeenCalled();
    expect(pump).not.toHaveBeenCalled();
  });
});

describe("operator PR recovery reads worker liveness", () => {
  it("rerun-round refuses a PR a worker runs for, and a lease directory it cannot read", async () => {
    const { store, pr } = setup();
    const pump = vi.fn(async () => {});

    const running = await recoverPrForOperator(
      { store, pump, workerRuns: () => true },
      pr,
      "rerun-round",
    );
    expect(running).toMatchObject({ ok: false });
    expect(running.reason).toContain("running worker");
    expect(running.reason).toContain("restart-session");

    const unknown = await recoverPrForOperator(
      { store, pump, workerRuns: () => null },
      pr,
      "rerun-round",
    );
    expect(unknown).toMatchObject({ ok: false });
    expect(unknown.reason).toContain("could not be read");
    expect(pump).not.toHaveBeenCalled();
  });

  it("rerun-round goes on when no worker runs", async () => {
    const { store, pr } = setup();
    const pump = vi.fn(async () => {
      store.setPrState(pr, "reviewing");
      store.startRound(pr, "re-review", ["pass-baseline"], 75);
    });
    const result = await recoverPrForOperator(
      { store, pump, workerRuns: () => false },
      pr,
      "rerun-round",
    );
    expect(result).toMatchObject({ ok: true, redispatched: true });
  });

  it("restart-session releases ownership only once no worker runs after the fence", async () => {
    const { store, dir, pr } = setup();
    const c = command(store, dir, pr);
    const killSession = vi.fn(async () => {});
    const pump = vi.fn(async () => {});

    const survived = await recoverPrForOperator(
      { store, pump, killSession, workerRuns: () => true },
      pr,
      "restart-session",
    );
    expect(killSession).toHaveBeenCalledWith(pr);
    expect(survived).toMatchObject({ ok: false });
    expect(survived.reason).toContain("still runs after the fence");
    // Nothing was released: the command still owns the slot and its file stays.
    expect(store.blockingSessionCommand(`pr-${pr}`)?.id).toBe(c.row.id);
    expect(readFileSync(c.injectPath, "utf8")).toBe(c.payload);
    expect(pump).not.toHaveBeenCalled();

    const unreadable = await recoverPrForOperator(
      { store, pump, killSession, workerRuns: () => null },
      pr,
      "restart-session",
    );
    expect(unreadable).toMatchObject({ ok: false });
    expect(store.blockingSessionCommand(`pr-${pr}`)?.id).toBe(c.row.id);

    pump.mockImplementation(async () => {
      store.setPrState(pr, "reviewing");
      store.startRound(pr, "re-review", ["pass-baseline"], 75);
    });
    const gone = await recoverPrForOperator(
      { store, pump, killSession, workerRuns: () => false },
      pr,
      "restart-session",
    );
    expect(gone).toMatchObject({ ok: true, cancelled_session_commands: [c.row.id] });
  });
});

describe("a review parked for the operator", () => {
  const cfg: Config = parseConfig(
    readFileSync(join(process.cwd(), "tests/fixtures/config.toml"), "utf8"),
  );
  const HEAD = "a".repeat(40);
  const NEXT = "b".repeat(40);
  const at = { now: () => new Date(T0) };

  /** A round of the PR failed, its workers failed twice in a row, and the
   * incident is the operator's: the PR sits queued behind it. */
  function parked(
    store: StateStore,
    pr: number,
    o: { stage?: string; head?: string } = {},
  ): ReviewFailureRow {
    store.setPrState(pr, "reviewing");
    const roundId = store.startRound(pr, "first", ["pass-baseline"], 75);
    const roundNo = store.roundsFor(pr).at(-1)!.round_no;
    store.markRoundCancelled(roundId, "the worker failed", "infrastructure_failure");
    for (let i = 0; i < 2; i++)
      store.recordWorkerFailure(pr, {
        commandId: `w${roundNo}-${i}`,
        error: "the worker was ended: stage_accept",
        at: T0,
        parkAfter: 2,
      });
    store.setPrState(pr, "queued");
    const failure = store.openReviewFailure({
      pr,
      round_id: roundId,
      round_no: roundNo,
      head_sha: o.head ?? store.getPr(pr)!.head_sha,
      stage: o.stage ?? "command_start",
      detail: `PR #${pr} is parked after 2 consecutive worker failures`,
      attempts: 2,
      retry_cap: 2,
    });
    expect(failure.next_action).toBe("operator_unwedge");
    return failure;
  }

  /** The real adapter over a live gate and a fetch that records: what reaches
   * GitHub is what went through `create_issue_comment`. */
  function gated(dir: string) {
    const posts: Array<{ url: string; method: string; body: unknown }> = [];
    const fetchFn = (async (url: string | URL, init: RequestInit = {}) => {
      posts.push({
        url: String(url),
        method: init.method ?? "GET",
        body: init.body ? JSON.parse(String(init.body)) : undefined,
      });
      return {
        ok: true,
        status: 200,
        json: async () => ({ id: 1 }),
        text: async () => '{"id":1}',
      } as unknown as Response;
    }) as unknown as FetchFn;
    const minter = {
      appJwt: () => "jwt.fake.token",
      installationToken: async () => "ghs_installation",
      invalidate: () => {},
    } as unknown as TokenMinter;
    let adapter!: GitHubAdapter;
    const gate = new MutationGate(false, join(dir, "dryrun"), (intent) =>
      adapter.executeMutation(intent),
    );
    adapter = new GitHubAdapter(cfg, minter, gate, fetchFn, "https://api.github.com", {
      sleep: async () => {},
      random: () => 0.5,
      checkRestartMs: 0,
    });
    const comment: NonNullable<ParkedReviewDeps["comment"]> = (pr, body, note) =>
      adapter.createIssueComment(pr, body, note);
    return { posts, comment };
  }

  function recovery() {
    return {
      killSession: vi.fn(async () => {}),
      rotateSession: vi.fn(() => () => {}),
    };
  }

  const lifts = (store: StateStore): Array<Record<string, unknown>> =>
    (
      store.db
        .prepare("SELECT payload FROM events WHERE kind='review_park_lifted' ORDER BY id")
        .all() as Array<{ payload: string }>
    ).map((r) => JSON.parse(r.payload) as Record<string, unknown>);

  class FakeDispatchAdapter implements DispatchAdapter {
    async getPr(): Promise<{ base_ref: string }> {
      return { base_ref: "main" };
    }
    async listPrFiles(): Promise<PrFileEntry[]> {
      return [{ filename: "a.py", additions: 5, deletions: 1, status: "modified" }];
    }
    async addLabel(): Promise<GateResult> {
      return { executed: false, dryRunFile: "x" };
    }
    async removeLabel(): Promise<GateResult> {
      return { executed: false, dryRunFile: "x" };
    }
    async deleteTeamReviewRequest(): Promise<GateResult> {
      return { executed: false, dryRunFile: "x" };
    }
    async createReview(): Promise<GateResult> {
      return { executed: false, dryRunFile: "x" };
    }
  }

  const pump = (store: StateStore): Promise<RoundOrder[]> =>
    dispatchOnce({
      cfg,
      store,
      adapter: new FakeDispatchAdapter(),
      hooks: { async dispatchRound() {}, async inject() {}, async archiveAndClose() {} },
      now: at.now,
    });

  // MUTATION: drop the `record.said` check in tendParkedReviews
  // (src/operator-recovery.ts) — every pass posts the comment again; this
  // fails. Call nothing at all — the pull request is told nothing; this fails.
  it("is said once on its pull request, through the gate's issue comment, in plain words", async () => {
    const { store, dir, pr } = setup();
    const failure = parked(store, pr);
    const g = gated(dir);

    expect(await tendParkedReviews({ store, comment: g.comment })).toEqual({
      lifted: [],
      said: [pr],
    });
    expect(await tendParkedReviews({ store, comment: g.comment })).toEqual({
      lifted: [],
      said: [],
    });

    expect(g.posts).toEqual([
      {
        url: `https://api.github.com/repos/example-org/example-app/issues/${pr}/comments`,
        method: "POST",
        body: {
          body:
            "The automatic review of this pull request could not be completed, and nothing was " +
            "posted for commit `aaaaaaa`: the review session did not start. It will be tried " +
            "again when a new commit is pushed or a review is requested again.",
        },
      },
    ]);
    const body = (g.posts[0]!.body as { body: string }).body;
    expect(body).not.toContain(failure.incident_id);
    expect(body).not.toContain("stage_accept");
    expect(store.openReviewFailure(pr)?.incident_id).toBe(failure.incident_id);
  });

  // MUTATION: drop the `row.state === "closed"` skip in tendParkedReviews — a
  // closed pull request is told its review will be tried again; this fails.
  it("says nothing on a closed pull request", async () => {
    const { store, dir, pr } = setup();
    parked(store, pr);
    store.setPrState(pr, "closed");
    const g = gated(dir);

    expect(await tendParkedReviews({ store, comment: g.comment })).toEqual({
      lifted: [],
      said: [],
    });
    expect(g.posts).toEqual([]);
  });

  // MUTATION: drop the try/catch around `deps.comment` — the post's failure
  // throws out of the pass and the dispatch behind it never runs; this fails.
  // Drop the PARKED_COMMENT_MAX_FAILURES bound — the fourth pass posts again.
  it("a comment that cannot be posted is logged and tried a bounded number of times, never thrown", async () => {
    const { store, pr } = setup();
    parked(store, pr);
    const comment = vi.fn(async (): Promise<GateResult> => {
      throw new Error("GitHub 502");
    });

    for (let i = 0; i < 5; i++)
      expect(await tendParkedReviews({ store, comment })).toEqual({ lifted: [], said: [] });

    expect(comment).toHaveBeenCalledTimes(3);
  });

  // MUTATION: drop the new-head evidence from parkEvidence — a push to a
  // parked pull request is ignored until an operator acts; this fails.
  it(
    "is recovered by a new head, as restart-session recovers it, and its round dispatches",
    { timeout: HEAVY_TIMEOUT_MS },
    async () => {
      const { store, pr } = setup();
      const failure = parked(store, pr);
      const r = recovery();
      // Parked: the same head, no request. Nothing lifts it and nothing dispatches.
      expect(await tendParkedReviews({ store, recovery: r })).toEqual({ lifted: [], said: [] });
      expect(await pump(store)).toEqual([]);

      applyEvent(store, pr, { type: "synchronize" }, { head_sha: NEXT }, at);
      expect(await tendParkedReviews({ store, recovery: r, now: at.now })).toEqual({
        lifted: [pr],
        said: [],
      });

      expect(r.killSession).toHaveBeenCalledWith(pr);
      expect(r.rotateSession).toHaveBeenCalledWith(pr);
      expect(store.openReviewFailure(pr)).toBeUndefined();
      expect(store.isWorkerParked(pr)).toBe(false);
      expect(
        store.db
          .prepare("SELECT recovery FROM review_failures WHERE incident_id=?")
          .get(failure.incident_id),
      ).toEqual({ recovery: "auto-restart:new-head" });
      expect(lifts(store)).toEqual([
        {
          incident_id: failure.incident_id,
          evidence: `head:${NEXT}`,
          recovery: "auto-restart:new-head",
          ok: true,
        },
      ]);
      const orders = await pump(store);
      expect(orders.map((o) => [o.pr, o.head_sha])).toEqual([[pr, NEXT]]);
    },
  );

  // MUTATION: drop the `parkLiftSpent` filter from parkEvidence — a failure
  // that names an older head than the PR's is lifted on every pass, and the
  // PR is restarted for ever; this fails.
  it("a head lifts once: a review that parks again with that head as its only evidence stays parked", async () => {
    const { store, pr } = setup();
    parked(store, pr);
    const r = recovery();
    applyEvent(store, pr, { type: "synchronize" }, { head_sha: NEXT }, at);
    expect((await tendParkedReviews({ store, recovery: r })).lifted).toEqual([pr]);

    // It parks again, the incident names the head before the push, and the
    // poll reports the PR's own head as it did before.
    const again = parked(store, pr, { head: HEAD });
    applyEvent(store, pr, { type: "synchronize" }, { head_sha: NEXT }, at);
    expect(store.getPr(pr)!.head_sha).not.toBe(again.head_sha);

    expect((await tendParkedReviews({ store, recovery: r })).lifted).toEqual([]);
    expect(r.killSession).toHaveBeenCalledTimes(1);
    expect(store.openReviewFailure(pr)?.incident_id).toBe(again.incident_id);
    expect(store.isWorkerParked(pr)).toBe(true);
  });

  // MUTATION: drop the new-request evidence from parkEvidence — asking for
  // the review again does nothing; this fails.
  it("a person's fresh request at the same head recovers it once; parked again on that request, it stays parked", async () => {
    const { store, pr } = setup();
    const first = parked(store, pr);
    const r = recovery();
    applyEvent(store, pr, { type: "trigger", source: "team_request" }, {}, at);

    expect((await tendParkedReviews({ store, recovery: r })).lifted).toEqual([pr]);
    expect(lifts(store)).toEqual([
      expect.objectContaining({
        incident_id: first.incident_id,
        evidence: expect.stringMatching(/^request:\d+$/),
        recovery: "auto-restart:new-request",
        ok: true,
      }),
    ]);
    expect(store.getPr(pr)).toMatchObject({ state: "queued", head_sha: HEAD });

    const again = parked(store, pr);
    expect((await tendParkedReviews({ store, recovery: r })).lifted).toEqual([]);
    expect(r.killSession).toHaveBeenCalledTimes(1);
    expect(store.openReviewFailure(pr)?.incident_id).toBe(again.incident_id);

    // A request made after it parked again is new evidence.
    applyEvent(store, pr, { type: "trigger", source: "label" }, {}, at);
    expect((await tendParkedReviews({ store, recovery: r })).lifted).toEqual([pr]);
  });

  // MUTATION: drop the bound on the incident's `review_failed_loud` row in
  // StateStore.humanRequestSinceFailure — the request that started the review
  // lifts the park the moment it is set; this fails. Count the reconcile
  // poll's own triggers as requests — the second expectation fails.
  it("only a person's request made after the failure counts", async () => {
    const { store, pr } = setup();
    applyEvent(store, pr, { type: "trigger", source: "label" }, {}, at);
    parked(store, pr);
    const r = recovery();
    expect((await tendParkedReviews({ store, recovery: r })).lifted).toEqual([]);

    applyEvent(store, pr, { type: "trigger", source: "reconcile" }, {}, at);
    expect((await tendParkedReviews({ store, recovery: r })).lifted).toEqual([]);
    expect(r.killSession).not.toHaveBeenCalled();
  });

  // MUTATION: drop the `!maybePosted` condition on the request evidence — a
  // round whose review may already be on GitHub is redone at the same head
  // and can post a second review; this fails.
  it("a failure that may have posted is not recovered by a request, only by a new head", async () => {
    const { store, dir, pr } = setup();
    parked(store, pr, { stage: "posting_receipt" });
    const r = recovery();
    const g = gated(dir);
    applyEvent(store, pr, { type: "trigger", source: "team_request" }, {}, at);

    expect(await tendParkedReviews({ store, recovery: r, comment: g.comment })).toEqual({
      lifted: [],
      said: [pr],
    });
    expect(r.killSession).not.toHaveBeenCalled();
    expect(store.isWorkerParked(pr)).toBe(true);
    // It does not claim that nothing was posted, or that asking again helps.
    expect((g.posts[0]!.body as { body: string }).body).toBe(
      "The automatic review of this pull request could not be completed for commit `aaaaaaa`: " +
        "it could not be confirmed whether the review was posted. It will be tried again when " +
        "a new commit is pushed.",
    );

    applyEvent(store, pr, { type: "synchronize" }, { head_sha: NEXT }, at);
    expect((await tendParkedReviews({ store, recovery: r, comment: g.comment })).lifted).toEqual([
      pr,
    ]);
    expect(lifts(store).at(-1)).toMatchObject({ recovery: "auto-restart:new-head", ok: true });
  });

  // MUTATION: drop `held` from the lift's condition — a paused PR's session
  // is restarted and its round queued under the operator's own hold.
  it("leaves a paused PR parked, with its evidence unspent", async () => {
    const { store, pr } = setup();
    parked(store, pr);
    const r = recovery();
    applyEvent(store, pr, { type: "synchronize" }, { head_sha: NEXT }, at);
    store.pausePr(pr, { issuer: "operator", expires_at: null }, "hold");

    expect((await tendParkedReviews({ store, recovery: r })).lifted).toEqual([]);
    expect(r.killSession).not.toHaveBeenCalled();

    store.resumePr(pr, "operator");
    expect((await tendParkedReviews({ store, recovery: r })).lifted).toEqual([pr]);
  });
});
