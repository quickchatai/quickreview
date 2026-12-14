// qcr checklist — every automated probe against local fixtures. All I/O is
// injected (no sockets, no processes, no GitHub); the filesystem probes run in
// throwaway temp dirs.
import { afterEach, describe, expect, it } from "vitest";
import { createHmac } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_CHECKLIST_LABELS,
  manualItems,
  diffQueues,
  exitCodeFor,
  probeDigest,
  probePingPong,
  probeQueueDiff,
  probeRestartRecovery,
  probeStalenessWake,
  probeTmux,
  probeTunnelHmac,
  renderManualItems,
  renderTable,
  runChecklist,
  safeProbe,
  type ChecklistDeps,
  type HttpPost,
  type ProbeResult,
} from "../src/checklist.js";
import { verifySignature } from "../src/webhook.js";
// Static, not `await import()` inside the tests: cliops pulls in a large
// graph, and a mid-test import puts its transform on the test's clock — the
// one step that stretches without bound when the machine is loaded.
import {
  derivedQueueOf,
  manualQueueOf,
  stalenessSimulation,
  standsOnTriggerRequest,
  tunnelProbeDeps,
  untriggeredQueueOf,
} from "../src/cliops.js";
import { recheckFingerprint } from "../src/recheck.js";
import { applyEvent } from "../src/statemachine.js";
import { parseConfig } from "../src/config.js";
import type { PrRef } from "../src/github.js";
import {
  reconcileOnce,
  type ReconcileAdapter,
  type ReconcileSearchItem,
} from "../src/reconcile.js";
import { StateStore, type PrLifecycleState } from "../src/state.js";
import type { SessionHooks } from "@quickchatai/pi-quickreview/src/types.js";
import { HEAVY_TIMEOUT_MS } from "./helpers/suite-timeouts.js";

const tmpDirs: string[] = [];
function scratch(): string {
  const d = mkdtempSync(join(tmpdir(), "qcr-checklist-"));
  tmpDirs.push(d);
  return d;
}
afterEach(() => {
  while (tmpDirs.length) rmSync(tmpDirs.pop()!, { recursive: true, force: true });
});

const SECRET = "s3cret-webhook";

/** A fixture receiver: verifies the HMAC exactly as the daemon must. */
const fakeReceiver: HttpPost = async (_url, headers, body) => {
  const sig = headers["x-hub-signature-256"] ?? "";
  const want = `sha256=${createHmac("sha256", SECRET).update(body).digest("hex")}`;
  return { status: sig === want ? 200 : 403 };
};

describe("① tunnel + HMAC probe", () => {
  it("passes when a signed delivery is accepted and a forged one rejected", async () => {
    const seen: Array<Record<string, string>> = [];
    const post: HttpPost = async (u, h, b) => {
      seen.push(h);
      return fakeReceiver(u, h, b);
    };
    const r = await probeTunnelHmac({
      url: "http://127.0.0.1:8787/webhook",
      webhookSecret: SECRET,
      post,
      hostname: "review.example.dev",
    });
    expect(r.pass).toBe(true);
    expect(r.detail).toContain("signed -> 200");
    expect(r.detail).toContain("forged -> 403");
    expect(r.detail).toContain("http://127.0.0.1:8787/webhook");
    expect(r.detail).toContain("not exercised");
    expect(r.detail).not.toContain("via review.example.dev");
    expect(seen).toHaveLength(2);
    expect(seen[0]!["x-github-event"]).toBe("ping");
    expect(seen[0]!["x-github-delivery"]).not.toBe(seen[1]!["x-github-delivery"]);
  });

  it("fails when a forged signature is accepted", async () => {
    const r = await probeTunnelHmac({
      url: "u",
      webhookSecret: SECRET,
      post: async () => ({ status: 200 }),
    });
    expect(r.pass).toBe(false);
    expect(r.detail).toContain("forged -> 200");
  });

  it("fails when the signed delivery does not reach the daemon (502 through the tunnel)", async () => {
    const r = await probeTunnelHmac({
      url: "u",
      webhookSecret: SECRET,
      post: async (_u, h) => ({
        status: h["x-hub-signature-256"]!.endsWith("0".repeat(8)) ? 403 : 502,
      }),
    });
    expect(r.pass).toBe(false);
    expect(r.detail).toContain("signed -> 502");
  });

  // MUTATION: print "(want 401/403)" again while the predicate still takes 400 — this fails.
  it("prints every forged-delivery status it accepts: a 400 passes, so the detail names 400", async () => {
    const r = await probeTunnelHmac({
      url: "u",
      webhookSecret: SECRET,
      post: async (_u, h) => ({
        status: h["x-hub-signature-256"]!.endsWith("0".repeat(8)) ? 400 : 200,
      }),
    });
    expect(r.pass).toBe(true);
    expect(r.detail).toContain("forged -> 400 (want 400/401/403)");
  });

  it("signs as the daemon verifies: its signed delivery passes the webhook's own check", async () => {
    const sent: Array<{ sig: string; body: string }> = [];
    await probeTunnelHmac({
      url: "http://127.0.0.1:8787/webhook",
      webhookSecret: SECRET,
      post: async (_u, h, b) => {
        sent.push({ sig: h["x-hub-signature-256"] ?? "", body: b });
        return { status: 200 };
      },
    });
    const first = sent[0]!;
    expect(verifySignature(Buffer.from(first.body), first.sig, SECRET)).toBe(true);
    expect(first.sig).toBe(
      `sha256=${createHmac("sha256", SECRET).update(first.body).digest("hex")}`,
    );
  });
});

// A polling-only install (`[ingress] shape = "polling"`, and so every
// own-account install) takes no webhooks: its `/webhook` route refuses every
// delivery as `webhooks-disabled` and no secret exists. Demanding a 2xx for a
// signed delivery failed every healthy one; the probe checks the refusal.
describe("① under the polling shape: no webhook to sign, a route that refuses", () => {
  /** The daemon's own route under `[ingress] shape = "polling"`: no secret,
   * every delivery refused unread (webhook.ts `handleDelivery`). */
  const pollingRoute: HttpPost = async () => ({
    status: 404,
    text: JSON.stringify({ ok: false, reason: "webhooks-disabled" }),
  });

  // MUTATION: drop the `polling` branch from probeTunnelHmac — the signed
  // delivery a polling route refuses fails a healthy install, and this fails.
  it("passes a healthy polling-only install: one delivery, refused as webhooks-disabled, and nothing signed", async () => {
    const seen: Array<Record<string, string>> = [];
    const r = await probeTunnelHmac({
      url: "http://127.0.0.1:8787/webhook",
      webhookSecret: "",
      polling: true,
      post: async (u, h, b) => {
        seen.push(h);
        return pollingRoute(u, h, b);
      },
    });
    expect(r.pass).toBe(true);
    expect(r.detail).toContain("polling");
    expect(r.detail).toContain("-> 404 webhooks-disabled (want 404 webhooks-disabled");
    expect(seen.map((h) => h["x-github-event"])).toEqual(["ping"]);
  });

  // MUTATION: accept any 404 in the polling branch (drop the body read in
  // webhooksDisabledAnswer) — the second case fails.
  it.each([
    ["takes the delivery", { status: 200, text: '{"ok":true}' }],
    ["answers a 404 that is not the daemon's refusal", { status: 404, text: "" }],
    ["refuses it for its signature instead", { status: 403, text: '{"reason":"bad-signature"}' }],
  ])("fails a polling-only install whose route %s", async (_label, answer) => {
    const r = await probeTunnelHmac({
      url: "u",
      webhookSecret: "",
      polling: true,
      post: async () => answer,
    });
    expect(r.pass).toBe(false);
    expect(r.detail).toContain(`-> ${answer.status}`);
  });

  // MUTATION: build the tunnel deps without `polling: !webhooksEnabled(cfg)`
  // in cliops — a polling install's ① signs with a secret it never had, and this fails.
  it("the checklist's wiring: the polling shape reads no webhook secret and probes the refusal", async () => {
    const secretsDir = scratch();
    const polling = {
      ...checklistCfg,
      ingress: { ...checklistCfg.ingress, shape: "polling" as const },
      github: { ...checklistCfg.github, secrets_dir: secretsDir },
    };
    const deps = tunnelProbeDeps(polling, pollingRoute);
    expect(deps).toMatchObject({ polling: true, webhookSecret: "" });
    expect((await probeTunnelHmac(deps)).pass).toBe(true);
    // An App install reads its secret and signs with it.
    writeFileSync(join(secretsDir, "webhook_secret"), `${SECRET}\n`);
    const app = {
      ...checklistCfg,
      ingress: { ...checklistCfg.ingress, shape: "none" as const },
      github: { ...checklistCfg.github, secrets_dir: secretsDir },
    };
    const appDeps = tunnelProbeDeps(app, fakeReceiver);
    expect(appDeps).toMatchObject({ polling: false, webhookSecret: SECRET });
    expect((await probeTunnelHmac(appDeps)).pass).toBe(true);
  });
});

describe("② reconcile queue diff", () => {
  it("diffs the union of both trigger searches against the derived queue", () => {
    const d = diffQueues([1, 2, 2, 3], [3, 1, 4]);
    expect(d.manual).toEqual([1, 2, 3]);
    expect(d.derived).toEqual([1, 3, 4]);
    expect(d.missing).toEqual([2]);
    expect(d.extra).toEqual([4]);
  });

  it("passes on an exact match", async () => {
    const r = await probeQueueDiff({
      labelTriggered: async () => [11, 12],
      teamTriggered: async () => [13],
      derivedQueue: () => [13, 12, 11],
    });
    expect(r.pass).toBe(true);
  });

  it("fails and names the divergence", async () => {
    const r = await probeQueueDiff({
      labelTriggered: async () => [11],
      teamTriggered: async () => [12],
      derivedQueue: () => [11, 99],
    });
    expect(r.pass).toBe(false);
    expect(r.detail).toContain("missing=[12]");
    expect(r.detail).toContain("extra=[99]");
  });
});

describe("④ push does not review", () => {
  const fixture = { number: 4242, head_sha: "beef0000", approved_sha: "cafe1111" };

  it("fails when reconcile issues an unsolicited staleness round", async () => {
    const injected: unknown[] = [];
    const orders: Array<{ pr: number; round_type: string }> = [];
    const r = await probeStalenessWake({
      fixture,
      injectStalePr: (p) => void injected.push(p),
      runStalenessReconcile: async () =>
        void orders.push({ pr: fixture.number, round_type: "staleness" }),
      issuedOrders: () => orders,
    });
    expect(injected).toHaveLength(1);
    expect(r.pass).toBe(false);
    expect(r.detail).toContain("unsolicited staleness round");
  });

  it("passes when a pushed approved PR produces no staleness round", async () => {
    const r = await probeStalenessWake({
      fixture,
      injectStalePr: () => {},
      runStalenessReconcile: async () => {},
      issuedOrders: () => [{ pr: 9999, round_type: "first" }],
    });
    expect(r.pass).toBe(true);
    expect(r.detail).toContain("push stayed quiet");
  });
});

describe("④ push does not review — any unsolicited round, and a REAL fixture (selfscan)", () => {
  const fixture = { number: 4242, head_sha: "beef0000", approved_sha: "cafe1111" };

  it("fails on an unsolicited first or re-review round too, not only one spelled staleness", async () => {
    for (const round_type of ["first", "re-review"]) {
      const r = await probeStalenessWake({
        fixture,
        injectStalePr: () => {},
        runStalenessReconcile: async () => {},
        issuedOrders: () => [{ pr: fixture.number, round_type }],
      });
      expect(r.pass, round_type).toBe(false);
      expect(r.detail).toContain(round_type);
    }
  });

  it(
    "the offline simulation tracks an APPROVED PR at the old head, so reconcile really sees a push",
    { timeout: HEAVY_TIMEOUT_MS },
    async () => {
      const cfg = parseConfig(
        readFileSync(join(process.cwd(), "tests/fixtures/config.toml"), "utf8"),
      );
      const sim = stalenessSimulation(cfg, scratch());
      const r = await probeStalenessWake(sim);
      expect(r.pass).toBe(true);
      const row = sim.store.getPr(sim.fixture.number);
      expect(row).toMatchObject({ head_sha: sim.fixture.head_sha });
      expect(sim.store.reviewedHead(sim.fixture.number)).toMatchObject({
        head_sha: sim.fixture.approved_sha,
        verdict: "APPROVE",
      });
      expect(sim.store.priorRoundCount(sim.fixture.number)).toBe(1);
    },
  );
});

describe('④ under trigger = "all": the simulation runs production\'s push path (selfscan)', () => {
  const allCfg = (onPush: boolean) => ({
    ...checklistCfg,
    github: { ...checklistCfg.github, trigger: "all" as const },
    recheck: { ...checklistCfg.recheck, enabled: true, on_push: onPush },
  });

  // MUTATION: drop `onHeadPush` from stalenessSimulation's reconcile — the
  // push recheck production asks never claims the pushed head, "all" queues a
  // full round there, and this fails.
  it(
    "the pushed head of an approved PR goes to the push recheck production asks, so no round is issued",
    { timeout: HEAVY_TIMEOUT_MS },
    async () => {
      const sim = stalenessSimulation(allCfg(true), scratch());
      const r = await probeStalenessWake(sim);
      expect(r.detail).toContain("push stayed quiet");
      expect(r.pass).toBe(true);
      expect(
        sim.store.hasRecheck(
          sim.fixture.number,
          recheckFingerprint({ trigger: "push" }, sim.fixture.head_sha),
        ),
      ).toBe(true);
    },
  );

  // MUTATION: drop the `everyHeadAsked` branch from probeStalenessWake — the
  // round "all" asks for at every head reads as unsolicited, and this fails.
  it(
    'with the push recheck off, "all" asks a review of every head: the round at the pushed head is that ask, never unsolicited',
    { timeout: HEAVY_TIMEOUT_MS },
    async () => {
      const sim = stalenessSimulation(allCfg(false), scratch());
      const r = await probeStalenessWake(sim);
      expect(sim.issuedOrders().map((o) => o.pr)).toEqual([sim.fixture.number]);
      expect(r.detail).not.toContain("unsolicited");
      expect(r.detail).toContain('trigger = "all"');
      expect(r.pass).toBe(true);
    },
  );

  it("label mode with the push recheck off still fails any round the push produced", async () => {
    const r = await probeStalenessWake({
      fixture: { number: 4242, head_sha: "beef0000", approved_sha: "cafe1111" },
      injectStalePr: () => {},
      runStalenessReconcile: async () => {},
      issuedOrders: () => [{ pr: 4242, round_type: "first" }],
      everyHeadAsked: false,
    });
    expect(r.pass).toBe(false);
    expect(r.detail).toContain("unsolicited first round");
  });
});

describe("② derived queue (selfscan)", () => {
  it("live: a reviewing PR already had its trigger consumed, so it is not owed; dry-run keeps it", async () => {
    const rows = [
      { number: 1, state: "queued" },
      { number: 2, state: "reviewing" },
      { number: 3, state: "tracked" },
    ] as const;
    expect(derivedQueueOf(rows, false)).toEqual([1]);
    expect(derivedQueueOf(rows, true)).toEqual([1, 2]);
  });

  it("dry-run: a PR reviewed at its current head keeps a trigger reconcile suppresses — dropped from the manual side; a withdrawn trigger counts nowhere", async () => {
    const store = new StateStore(":memory:");
    const heads: Record<number, [PrLifecycleState, string]> = {
      1: ["queued", "h1"],
      2: ["reviewing", "h2"],
      3: ["tracked", "h3"], // reviewed at head, label still on
      4: ["awaiting_author", "h4"], // reviewed at head, label removed
      5: ["tracked", "h5-new"], // pushed since its review
    };
    for (const [n, [state, head]] of Object.entries(heads)) seedPr(store, Number(n), state, head);
    const verdictHeads: Record<number, string> = { 2: "h2", 3: "h3", 4: "h4", 5: "h5-old" };
    for (const [n, head] of Object.entries(verdictHeads))
      store.logEvent("verdict_applied", Number(n), { head_sha: head, verdict: "COMMENT" });
    const derived = derivedQueueOf(store.allPrs(), true);
    expect(derived).toEqual([1, 2]);
    const manual = (found: number[], dryRun = true) =>
      manualQueueOf(
        found.map((n) => hit(n)),
        "label",
        dryRun,
        BOT,
        store,
      );
    // 3 is suppressed; 2 is reviewing (reconcile never reaches the check), so it stays.
    expect(manual([1, 2, 3])).toEqual([1, 2]);
    const probe = (found: number[]) =>
      probeQueueDiff({
        labelTriggered: async () => manual(found),
        teamTriggered: async () => [],
        derivedQueue: () => derived,
      });
    expect((await probe([1, 2, 3])).pass).toBe(true);
    // 4's label was withdrawn: no search finds it and nothing derives it.
    expect((await probe([1, 2])).pass).toBe(true);
    // 5 was pushed after its review: reconcile would re-queue it, so a 5
    // still unqueued is a real disagreement.
    expect((await probe([1, 2, 5])).pass).toBe(false);
    // Live, a reviewed head is not suppressed: the trigger was consumed.
    expect(manual([1, 2, 3], false)).toEqual([1, 2, 3]);
  });

  // The manual side is reconcile's own skip set: after a reconcile pass over
  // the same searches, every hit is either queued by it or skipped by both.
  for (const dryRun of [true, false]) {
    it(`agrees with a reconcile pass over the same searches (${dryRun ? "dry-run" : "live"})`, async () => {
      const store = new StateStore(":memory:");
      const runCfg = { ...checklistCfg, dry_run: dryRun };
      seedPr(store, 11, "closed", "h11"); // a lagging search still lists it
      seedPr(store, 12, "tracked", "h12");
      store.pausePr(12, { issuer: "operator", expires_at: null }, "test");
      for (const n of [13, 14]) {
        // Approved at an older head; the push recheck claimed the current one.
        seedPr(store, n, "tracked", "layout");
        store.recordReviewedHead(n, { head_sha: "approved", verdict: "APPROVE", round_no: 1 });
        store.claimRecheck(n, "push:layout::", { head_sha: "layout", trigger: "push" });
      }
      store.observeTriggerLevel(14, "label", false); // 14's label is a fresh edge
      seedPr(store, 15, "tracked", "h15");
      store.logEvent("verdict_applied", 15, { head_sha: "h15", verdict: "COMMENT" });
      const label = [10, 11, 12, 13, 14, 15, 16].map((n) =>
        hit(n, n === 16 ? "dependabot[bot]" : "alice"),
      );
      const open = [10, 12, 13, 14, 15, 16].map((n) =>
        openRef(n, store.getPr(n)?.head_sha ?? `h${n}`),
      );
      const adapter: ReconcileAdapter = {
        searchLabelTriggered: async () => label,
        searchTeamTriggered: async () => [],
        listOpenPrs: async () => open,
        getPr: async (n) => open.find((r) => r.number === n) ?? openRef(n, `h${n}`, "closed"),
        listBotReviewComments: async () => [],
      };
      const hooks: SessionHooks = {
        async dispatchRound() {},
        async inject() {},
        async archiveAndClose() {},
      };
      // The checklist reads the store BEFORE the pass that acts on 14's edge,
      // so 14 is owed and the pass then queues it.
      const before = manualQueueOf(label, "label", dryRun, BOT, store);
      await reconcileOnce({ cfg: runCfg, store, adapter, hooks });
      const derived = derivedQueueOf(store.allPrs(), dryRun);
      expect(before.sort((a, b) => a - b)).toEqual(derived);
      const after = manualQueueOf(label, "label", dryRun, BOT, store);
      expect(after.sort((a, b) => a - b)).toEqual(derived);
      expect(derived).toEqual(dryRun ? [10, 14] : [10, 14, 15]);
    });
  }
});

describe("② work queued without a label or team request (selfscan)", () => {
  // MUTATION: return `true` from standsOnTriggerRequest whenever both levels
  // were observed absent (drop the events read) — the label whose webhook
  // queued 40 after the pass reads as queued otherwise, and this fails; drop
  // untriggeredQueue from the probe's deps — 20 and 30 read as extra.
  it(
    'a PR queued by trigger = "all", or by a request that is no label or team request, is not extra; a label that arrived after the pass still counts',
    { timeout: HEAVY_TIMEOUT_MS },
    async () => {
      const store = new StateStore(":memory:");
      const runCfg = {
        ...checklistCfg,
        dry_run: false,
        github: { ...checklistCfg.github, trigger: "all" as const },
      };
      const label = [hit(10)];
      const open = [10, 20, 30, 40].map((n) => openRef(n, `h${n}`));
      const adapter: ReconcileAdapter = {
        searchLabelTriggered: async () => label,
        searchTeamTriggered: async () => [],
        listOpenPrs: async () => open,
        getPr: async (n) => open.find((r) => r.number === n) ?? openRef(n, `h${n}`, "closed"),
        listBotReviewComments: async () => [],
      };
      const hooks: SessionHooks = {
        async dispatchRound() {},
        async inject() {},
        async archiveAndClose() {},
      };
      // 30 and 40 are tracked and quiet at the pass; "all" queues 20 (and the
      // tracked ones it has not reviewed yet), the label queues 10.
      for (const n of [30, 40]) {
        seedPr(store, n, "tracked", `h${n}`);
        // A finished round at the head: "all" has this head handled.
        const id = store.startRound(n, "first", [], 60);
        store.db.prepare("UPDATE rounds SET head_sha = ? WHERE id = ?").run(`h${n}`, id);
        store.finishRound(id, "COMMENT", null);
      }
      await reconcileOnce({ cfg: runCfg, store, adapter, hooks });
      expect(store.getPr(20)?.state).toBe("queued");
      // After the pass: the operator's review-now on 30, and a label on 40
      // whose webhook queued it before the next pass observed the label.
      applyEvent(store, 30, { type: "trigger", source: "manual" }, {}, { botLogin: BOT });
      applyEvent(store, 40, { type: "trigger", source: "label" }, {}, { botLogin: BOT });
      const queued = store
        .allPrs()
        .filter((r) => r.state === "queued")
        .map((r) => r.number);
      expect(queued).toEqual(expect.arrayContaining([10, 20, 30, 40]));
      const derived = derivedQueueOf(store.allPrs(), false);
      expect(derived).toEqual([10, 20, 30, 40]);
      expect(untriggeredQueueOf(store.allPrs(), false, store)).toEqual([20, 30]);
      const r = await probeQueueDiff({
        labelTriggered: async () =>
          manualQueueOf(label.concat(hit(40)), "label", false, BOT, store),
        teamTriggered: async () => [],
        derivedQueue: () => derived,
        untriggeredQueue: () => untriggeredQueueOf(store.allPrs(), false, store),
      });
      expect(r.detail).not.toContain("extra");
      expect(r.detail).toContain("queued-otherwise=[20,30]");
      expect(r.pass).toBe(true);
    },
  );

  it("a PR the passes never observed is counted: its backing is unknown, never assumed absent", () => {
    const store = new StateStore(":memory:");
    seedPr(store, 7, "queued", "h7");
    expect(standsOnTriggerRequest(store, 7)).toBe(true);
    store.observeTriggerLevel(7, "label", false);
    // One kind observed is not both: still unknown.
    expect(standsOnTriggerRequest(store, 7)).toBe(true);
    store.observeTriggerLevel(7, "team_request", false);
    expect(standsOnTriggerRequest(store, 7)).toBe(false);
    store.observeTriggerLevel(7, "team_request", true);
    expect(standsOnTriggerRequest(store, 7)).toBe(true);
  });
});

// Work no label or team request produced — `[github] trigger = "all"`, a
// CI-green retry, a staleness recheck, a pushed-head successor, review-now —
// is owed and queued, and no trigger search lists it: never "extra". A row
// the store holds a label on, or never observed, still is.
// MUTATION: drop untriggeredQueue from the probe's diff — this fails.
describe("② queue work no trigger search lists", () => {
  for (const dryRun of [true, false]) {
    it(
      `a reconcile pass under trigger = "all" queues work the probe accepts (${dryRun ? "dry-run" : "live"})`,
      { timeout: HEAVY_TIMEOUT_MS },
      async () => {
        const store = new StateStore(":memory:");
        const runCfg = {
          ...checklistCfg,
          dry_run: dryRun,
          github: { ...checklistCfg.github, trigger: "all" as const },
        };
        const open = [openRef(20, "h20"), openRef(21, "h21")];
        const label = [hit(21)];
        const adapter: ReconcileAdapter = {
          searchLabelTriggered: async () => label,
          searchTeamTriggered: async () => [],
          listOpenPrs: async () => open,
          getPr: async (n) => open.find((r) => r.number === n) ?? openRef(n, `h${n}`, "closed"),
          listBotReviewComments: async () => [],
        };
        const hooks: SessionHooks = {
          async dispatchRound() {},
          async inject() {},
          async archiveAndClose() {},
        };
        await reconcileOnce({ cfg: runCfg, store, adapter, hooks });
        const derived = derivedQueueOf(store.allPrs(), dryRun);
        expect(derived).toEqual([20, 21]);
        expect(untriggeredQueueOf(store.allPrs(), dryRun, store)).toEqual([20]);
        const r = await probeQueueDiff({
          labelTriggered: async () => manualQueueOf(label, "label", dryRun, BOT, store),
          teamTriggered: async () => [],
          derivedQueue: () => derived,
          untriggeredQueue: () => untriggeredQueueOf(store.allPrs(), dryRun, store),
        });
        expect(r.pass, r.detail).toBe(true);
        expect(r.detail).toContain("queued-otherwise=[20]");
        expect(r.detail).not.toContain("extra=");
      },
    );
  }

  it("a queued row the store holds a label on, or never observed, is still extra", async () => {
    const store = new StateStore(":memory:");
    seedPr(store, 30, "queued", "h30"); // label still recorded present
    store.observeTriggerLevel(30, "label", true);
    store.observeTriggerLevel(30, "team_request", false);
    seedPr(store, 31, "queued", "h31"); // no level observed: unknown, never absence
    seedPr(store, 32, "queued", "h32"); // both observed absent: queued otherwise
    store.observeTriggerLevel(32, "label", false);
    store.observeTriggerLevel(32, "team_request", false);
    expect(untriggeredQueueOf(store.allPrs(), false, store)).toEqual([32]);
    const r = await probeQueueDiff({
      labelTriggered: async () => [],
      teamTriggered: async () => [],
      derivedQueue: () => derivedQueueOf(store.allPrs(), false),
      untriggeredQueue: () => untriggeredQueueOf(store.allPrs(), false, store),
    });
    expect(r.pass).toBe(false);
    expect(r.detail).toContain("extra=[30,31]");
    expect(r.detail).toContain("queued-otherwise=[32]");
  });

  it("a row both searches list is never set aside as queued otherwise", () => {
    expect(diffQueues([5], [5, 6], [5, 6])).toMatchObject({ extra: [], otherwise: [6] });
  });
});

const BOT = "example-review[bot]";
const checklistCfg = parseConfig(
  readFileSync(join(process.cwd(), "tests/fixtures/config.toml"), "utf8"),
);

function hit(number: number, login = "alice"): ReconcileSearchItem {
  return {
    number,
    title: `PR ${number}`,
    user: { login, type: login.endsWith("[bot]") ? "Bot" : "User" },
    updated_at: "2026-08-13T09:05:00Z",
  };
}

function openRef(number: number, head_sha: string, state: "open" | "closed" = "open"): PrRef {
  return {
    number,
    title: `PR ${number}`,
    author: number === 16 ? "dependabot[bot]" : "alice",
    head_sha,
    base_ref: "master",
    updated_at: "2026-08-13T09:00:00Z",
    state,
    draft: false,
    merged: false,
    labels: [],
  };
}

function seedPr(store: StateStore, number: number, state: PrLifecycleState, head: string): void {
  store.upsertPr({
    number,
    state,
    head_sha: head,
    title: `PR ${number}`,
    author: "alice",
    trigger_ts: null,
    stale_recheck: 0,
    migration_gate: 0,
  });
}

describe("⑤ ping-pong", () => {
  it("passes when the interpreter drops an inject file", async () => {
    const dir = scratch();
    const r = await probePingPong({
      injectDir: dir,
      event: { action: "created", comment: { in_reply_to_id: 7, user: { login: "author" } } },
      interpret: async () => writeFileSync(join(dir, "pr-77-reply.md"), "wake up"),
    });
    expect(r.pass).toBe(true);
    expect(r.detail).toContain("pr-77-reply.md");
  });

  it("fails when nothing is injected", async () => {
    const dir = scratch();
    writeFileSync(join(dir, "pre-existing.md"), "old");
    const r = await probePingPong({ injectDir: dir, event: {}, interpret: async () => {} });
    expect(r.pass).toBe(false);
    expect(r.detail).toContain("no new inject file");
  });
});

describe("⑦ digest presence", () => {
  function digestFixture(opts: { digest?: string; headline?: string | null }): {
    digestDir: string;
    statusPath: string;
    today: string;
  } {
    const dir = scratch();
    const digestDir = join(dir, "digest");
    mkdirSync(digestDir);
    const today = "2026-08-13";
    if (opts.digest !== undefined) writeFileSync(join(digestDir, `${today}.md`), opts.digest);
    const statusPath = join(dir, "status.json");
    writeFileSync(
      statusPath,
      JSON.stringify({
        heartbeat: new Date().toISOString(),
        ...(opts.headline ? { digest_headline: opts.headline } : {}),
      }),
    );
    return { digestDir, statusPath, today };
  }

  it("passes with the file and a headline in status.json", () => {
    const r = probeDigest(
      digestFixture({ digest: "# EOD\n\n3 rounds, $1.20", headline: "3 rounds, $1.20" }),
    );
    expect(r.pass).toBe(true);
    expect(r.detail).toContain("3 rounds");
  });

  it("fails when status.json carries a different headline than today's digest", () => {
    const r = probeDigest(
      digestFixture({ digest: "# EOD\n\n3 rounds, $1.20", headline: "yesterday: 1 round" }),
    );
    expect(r.pass).toBe(false);
    expect(r.detail).toContain("headline");
  });

  it("fails without today's digest", () => {
    const r = probeDigest(digestFixture({ headline: "x" }));
    expect(r.pass).toBe(false);
    expect(r.detail).toContain("missing");
  });

  it("fails when the digest exists but the headline never reached status.json", () => {
    const r = probeDigest(digestFixture({ digest: "# EOD", headline: null }));
    expect(r.pass).toBe(false);
    expect(r.detail).toContain("no digest_headline");
  });

  // MUTATION: skip the comparison when today's digest yields no headline
  // (`expected !== undefined &&` again) — yesterday's headline passes, and this fails.
  it("fails when today's digest has no headline line to match: a standing headline proves nothing about today", () => {
    const r = probeDigest(
      digestFixture({ digest: "# EOD\n\n## Rounds\n---\n", headline: "yesterday: 1 round" }),
    );
    expect(r.pass).toBe(false);
    expect(r.detail).toContain("no headline");
  });

  it("fails on an empty digest", () => {
    const r = probeDigest(digestFixture({ digest: "   \n", headline: "x" }));
    expect(r.pass).toBe(false);
    expect(r.detail).toContain("empty");
  });
});

describe("⑧ tmux attach", () => {
  it("passes with an overseer and at least one pr- session", async () => {
    const r = await probeTmux({ listSessions: () => ["overseer", "pr-123", "main"] });
    expect(r.pass).toBe(true);
  });

  it("fails when the overseer is missing", async () => {
    const r = await probeTmux({ listSessions: () => ["pr-123"] });
    expect(r.pass).toBe(false);
    expect(r.detail).toContain("overseer=NO");
  });

  it("worker topology: an empty inventory passes without overseer or pr sessions", async () => {
    const r = await probeTmux({
      listSessions: () => [],
      requireOverseer: false,
      requirePrSession: false,
    });
    expect(r.pass).toBe(true);
  });

  it("worker topology: an unreadable inventory still fails", async () => {
    const r = await probeTmux({
      listSessions: () => {
        throw new Error("the worker leases could not be read (liveness unknown)");
      },
      requireOverseer: false,
      requirePrSession: false,
    });
    expect(r.pass).toBe(false);
  });

  it("reports a missing tmux server as a failure (the correct result off-VM)", async () => {
    const r = await probeTmux({
      listSessions: () => {
        throw new Error("no server running on /tmp/tmux-1000/default");
      },
    });
    expect(r.pass).toBe(false);
    expect(r.detail).toContain("no tmux server");
  });
});

describe("⑨ restart recovery", () => {
  function statusFixture(heartbeatIso: string | null): string {
    const dir = scratch();
    const p = join(dir, "status.json");
    writeFileSync(p, JSON.stringify(heartbeatIso === null ? {} : { heartbeat: heartbeatIso }));
    return p;
  }
  const now = () => new Date("2026-08-13T18:00:00Z");

  it("passes on a fresh heartbeat and a clean adopt pass", async () => {
    const r = await probeRestartRecovery({
      statusPath: statusFixture("2026-08-13T17:59:00Z"),
      adoptExistingSessions: () => ["pr-123", "overseer"],
      now,
    });
    expect(r.pass).toBe(true);
    expect(r.detail).toContain("pr-123");
  });

  it("fails on a stale heartbeat", async () => {
    const r = await probeRestartRecovery({
      statusPath: statusFixture("2026-08-13T17:00:00Z"),
      adoptExistingSessions: () => [],
      now,
    });
    expect(r.pass).toBe(false);
    expect(r.detail).toContain("3600s old");
  });

  it("fails when the adopt pass throws", async () => {
    const r = await probeRestartRecovery({
      statusPath: statusFixture("2026-08-13T17:59:30Z"),
      adoptExistingSessions: () => {
        throw new Error("session pr-9 has no worktree");
      },
      now,
    });
    expect(r.pass).toBe(false);
    expect(r.detail).toContain("adopt pass threw");
  });

  it("fails when there is no status.json at all", async () => {
    const r = await probeRestartRecovery({
      statusPath: join(scratch(), "nope.json"),
      adoptExistingSessions: () => [],
      now,
    });
    expect(r.pass).toBe(false);
    expect(r.detail).toContain("never wrote a heartbeat");
  });
});

describe("table + exit code + manual items", () => {
  it("reports outstanding manual checks separately from automated failures", () => {
    const rows: ProbeResult[] = [
      { item: "③", name: "live test PR", pass: false, detail: "manual", manual: true },
    ];
    expect(exitCodeFor(rows)).toBe(0);
    expect(renderTable(rows)).toContain("all 0 automated items PASS");
    expect(renderTable(rows)).toContain("guided-manual items pending: ③");
  });
  const results: ProbeResult[] = [
    { item: "①", name: "tunnel + HMAC", pass: true, detail: "ok" },
    { item: "⑧", name: "tmux attach", pass: false, detail: "no tmux server" },
  ];

  it("renders an aligned pass/fail table with a summary line", () => {
    const t = renderTable(results);
    expect(t).toContain("PASS");
    expect(t).toContain("FAIL");
    expect(t).toContain("1/2 automated items FAILED: ⑧");
  });

  it("exit code is 0 only when every automated item passes", () => {
    expect(exitCodeFor(results)).toBe(1);
    expect(exitCodeFor([results[0]!])).toBe(0);
    expect(
      exitCodeFor([
        { item: "③", name: "live test PR", pass: false, detail: "manual", manual: true },
      ]),
    ).toBe(0);
  });

  it("guided-manual items are text only — ③ and ⑥, never automated", () => {
    expect(manualItems().map((m) => m.item)).toEqual(["③", "⑥"]);
    const text = renderManualItems();
    expect(text).toContain("never automated");
    expect(text).toContain("Restore dry_run = true afterwards");
  });

  it("renders the configured bot login into the manual prose", () => {
    expect(renderManualItems("example-review[bot]")).toContain(
      "the review is posted as example-review[bot]",
    );
    // No configured login degrades to the role, never to a personal name.
    expect(renderManualItems()).toContain("the review is posted as the review App bot");
    expect(renderManualItems()).not.toContain("owner_legacy");
  });

  it("renders the configured labels, and has the operator close the PR before the worktree goes", () => {
    const text = renderManualItems("example-review[bot]", {
      trigger: "please-review",
      in_progress: "reviewing",
      reviewed: "reviewed",
    });
    expect(text).toContain('"please-review" label');
    expect(text).toContain('"reviewing" cycles, then "reviewed" lands');
    expect(text).not.toContain("AI review requested");
    expect(renderManualItems()).toContain('"AI review requested" label');
    expect(text).not.toContain("created and removed again");
    expect(text).toContain("close the test PR: its worktree is removed");
  });

  it("safeProbe turns a throwing probe into a failed item", async () => {
    const r = await safeProbe({ item: "②", name: "x" }, async () => {
      throw new Error("boom");
    });
    expect(r).toMatchObject({ item: "②", pass: false });
    expect(r.detail).toContain("boom");
  });
});

describe("shipped labels", () => {
  it("the shipped label defaults equal config.example.toml", () => {
    const toml = readFileSync(join(__dirname, "..", "config.example.toml"), "utf8");
    const get = (k: string) => new RegExp(`^${k} = "([^"]*)"`, "m").exec(toml)?.[1];
    expect(DEFAULT_CHECKLIST_LABELS).toEqual({
      trigger: get("trigger_label"),
      in_progress: get("in_progress_label"),
      reviewed: get("reviewed_label"),
    });
  });
});

describe("runChecklist", () => {
  function deps(overrides: Partial<ChecklistDeps> = {}): ChecklistDeps {
    const dir = scratch();
    const digestDir = join(dir, "digest");
    const injectDir = join(dir, "inject");
    mkdirSync(digestDir);
    mkdirSync(injectDir);
    const today = "2026-08-13";
    writeFileSync(join(digestDir, `${today}.md`), "# EOD\n2 rounds, $0.80");
    const statusPath = join(dir, "status.json");
    writeFileSync(
      statusPath,
      JSON.stringify({ heartbeat: "2026-08-13T17:59:00Z", digest_headline: "2 rounds, $0.80" }),
    );
    return {
      tunnel: { url: "http://127.0.0.1:8787/webhook", webhookSecret: SECRET, post: fakeReceiver },
      queue: {
        labelTriggered: async () => [1],
        teamTriggered: async () => [2],
        derivedQueue: () => [1, 2],
      },
      staleness: {
        fixture: { number: 5, head_sha: "aaa", approved_sha: "bbb" },
        injectStalePr: () => {},
        runStalenessReconcile: async () => {},
        issuedOrders: () => [],
      },
      pingPong: {
        injectDir,
        event: {},
        interpret: async () => writeFileSync(join(injectDir, "pr-5.md"), "x"),
      },
      digest: { digestDir, statusPath, today },
      tmux: { listSessions: () => ["overseer", "pr-5"] },
      restart: {
        statusPath,
        adoptExistingSessions: () => ["pr-5"],
        now: () => new Date("2026-08-13T18:00:00Z"),
      },
      ...overrides,
    };
  }

  it("runs the seven automated items in checklist order and exits 0 when all pass", async () => {
    const out: string[] = [];
    const run = await runChecklist(deps(), (s) => out.push(s));
    expect(run.results.map((r) => r.item)).toEqual(["①", "②", "④", "⑤", "⑦", "⑧", "⑨"]);
    expect(run.results.every((r) => r.pass)).toBe(true);
    expect(run.exitCode).toBe(0);
    expect(out.join("\n")).toContain("all 7 automated items PASS");
    expect(out.join("\n")).toContain("Guided-manual items");
  });

  it("exits 1 when any automated item fails, and keeps running the rest", async () => {
    const run = await runChecklist(
      deps({
        tmux: {
          listSessions: () => {
            throw new Error("no server running");
          },
        },
      }),
      () => {},
    );
    expect(run.exitCode).toBe(1);
    expect(run.results).toHaveLength(7);
    expect(run.results.find((r) => r.item === "⑧")!.pass).toBe(false);
    expect(run.results.find((r) => r.item === "⑨")!.pass).toBe(true);
  });
});
