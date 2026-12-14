import { describe, expect, it, vi } from "vitest";
import {
  archivedLedgerText,
  cancellationsOn,
  main,
  parseBackfillArgs,
  cmdMessage,
  parseDrainArgs,
  parseMessageArgs,
  parsePrLeverArgs,
  parseReembedArgs,
  parseRelayoutArgs,
  rebuildCompanion,
  renderStatus,
  roundSpendWord,
  spendLines,
  todayCancellationLine,
  todayJson,
  whyHeaderLine,
  whyJson,
  debugRoundAttachLines,
  splitJsonFlag,
  takeoverAttachLines,
  reembedScriptPath,
} from "../src/cli.js";
import { StateStore, type StatusSnapshot } from "../src/state.js";

const snapshot: StatusSnapshot = {
  written_at: "2026-08-13T17:04:00.000Z",
  dry_run: true,
  prs: [
    {
      number: 1421,
      state: "reviewing",
      title: "Add rate limiting to the widget API",
      head_sha: "0f1e2d3c4b5a6978",
      stale_recheck: 0,
    },
    {
      number: 88,
      state: "awaiting_author",
      title: "Bump ansible role",
      head_sha: "aaaabbbbccccdddd",
      stale_recheck: 1,
    },
  ],
  running_rounds: 2,
  total_spend_usd: 3.5,
  digest_headline: "2 approved · 1 escalated",
  heartbeat: "2026-08-13T17:04:00.000Z",
};

describe("renderStatus", () => {
  it("renders the dry-run banner, digest, totals and one row per PR", () => {
    const out = renderStatus(snapshot);
    const lines = out.split("\n");

    expect(lines[0]).toBe("quickreview — DRY-RUN — snapshot 2026-08-13T17:04:00.000Z");
    expect(lines[1]).toBe("digest: 2 approved · 1 escalated");
    expect(lines[2]).toBe("rounds running: 2   total spend: $3.50");
    // The memory line, every time — a snapshot with no block (an
    // older daemon) says so, never "healthy".
    expect(lines[3]).toContain("memory: NOT REPORTED");
    // The daemon's event-loop line, every time — the same
    // honest-unknown for a snapshot with no block.
    expect(lines[4]).toBe(
      "daemon event loop: NOT REPORTED (this daemon predates the event-loop block)",
    );
    // The archiver's line, every time — the same honest-unknown.
    expect(lines[5]).toBe("archive: NOT REPORTED (this daemon predates the archive block)");
    // The model line, every time — a snapshot with no block says unknown,
    // never a model.
    expect(lines[6]).toBe("model: unknown (this daemon does not report the model reviews run on)");
    expect(lines[8]).toMatch(/^PR\s+state\s+stale\s+head\s+title$/);

    const rows = lines.slice(9);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toContain("#1421");
    expect(rows[0]).toContain("reviewing");
    expect(rows[0]).toContain("0f1e2d3c4b"); // head truncated to 10 chars
    expect(rows[0]).not.toContain("0f1e2d3c4b5");
    expect(rows[0]).toContain("Add rate limiting to the widget API");
    expect(rows[0]).toMatch(/\s-\s/); // stale column shows "-" when not stale
    expect(rows[1]).toContain("#88");
    expect(rows[1]).toContain("yes"); // stale_recheck = 1
  });

  // MUTATION: drop the FAILED_LOUD block from renderStatus — an incident
  // waiting on its automatic retry is invisible in `qcr status`; this fails.
  it("names every FAILED_LOUD incident and what lifts it: the automatic retry's time, or u", () => {
    const failure = {
      incident_id: "review-failure:cmd-1",
      command_id: "cmd-1",
      round_no: 2,
      head_sha: "0f1e2d3c4b5a6978",
      stage: "posting_receipt",
      detail: "no confirmed posting receipt",
      attempts: 1,
      retry_cap: 0,
      retry_epoch: 0,
      failed_at: "2026-08-13T17:00:00.000Z",
    };
    const out = renderStatus({
      ...snapshot,
      prs: [
        {
          ...snapshot.prs[0]!,
          review_failure: {
            ...failure,
            next_action: "retry_wait",
            next_retry_at: "2026-08-13T17:15:00.000Z",
          },
        },
        {
          ...snapshot.prs[1]!,
          review_failure: { ...failure, next_action: "operator_unwedge", next_retry_at: null },
        },
      ],
    });
    expect(out).toContain(
      "#1421 FAILED_LOUD posting_receipt — automatic retry at 2026-08-13T17:15:00.000Z (u retries now) — no confirmed posting receipt",
    );
    expect(out).toContain(
      "#88 FAILED_LOUD posting_receipt — operator u required — no confirmed posting receipt",
    );
  });

  it("says LIVE when dry-run is off and omits the digest line when absent", () => {
    const out = renderStatus({ ...snapshot, dry_run: false, digest_headline: undefined });
    const lines = out.split("\n");
    expect(lines[0]).toContain("LIVE");
    expect(out).not.toContain("digest:");
    expect(lines[1]).toBe("rounds running: 2   total spend: $3.50");
  });

  it("handles an empty fleet of PRs", () => {
    const out = renderStatus({
      ...snapshot,
      prs: [],
      running_rounds: 0,
      total_spend_usd: 0,
      digest_headline: undefined,
    });
    expect(out).toContain("no tracked PRs");
    expect(out).toContain("total spend: $0.00");
    expect(out).not.toContain("PR     state");
  });

  it("truncates long titles to 60 characters", () => {
    const long = "x".repeat(120);
    const out = renderStatus({ ...snapshot, prs: [{ ...snapshot.prs[0]!, title: long }] });
    expect(out).toContain("x".repeat(60));
    expect(out).not.toContain("x".repeat(61));
  });

  // A PR title is an author's text headed for the operator's
  // terminal — same one-line, no-control-bytes treatment as a pause reason.
  it("strips control bytes (ESC/CSI, CR, LF, C1) from a PR title", () => {
    const title = "Fix\x1b[2J\x1b[31m widget\r\nrow\x9b2Kend";
    const out = renderStatus({ ...snapshot, prs: [{ ...snapshot.prs[0]!, title }] });
    const lines = out.split("\n");
    expect(lines.slice(9)).toHaveLength(1);
    expect(out).not.toMatch(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/);
    expect(lines[9]).toContain("Fix [2J [31m widget row 2Kend");
  });

  // The model reviews run on is the newest worker's report (status.json
  // `model_route`), and every way of not having one reads `unknown`.
  describe("the model line", () => {
    const route = {
      spec: "prov-a/model-9",
      source: "config",
      pick: "pinned",
      moved_from: null,
      credential_origin: "stored",
      at: "2026-08-13T17:00:00.000Z",
    };
    const modelLine = (model_route: unknown): string =>
      renderStatus({ ...snapshot, model_route } as StatusSnapshot)
        .split("\n")
        .find((l) => l.startsWith("model:"))!;

    // MUTATION: say "the one provider pi has a credential for" again (src/ipc/routereport.ts) — this fails
    it("names the reported model, why it is the one, and when it was reported", () => {
      expect(modelLine(route)).toBe(
        "model: prov-a/model-9 (pinned by [models] model); last reported 2026-08-13T17:00:00.000Z",
      );
      expect(modelLine({ ...route, source: "only-credential", pick: "newest" })).toBe(
        "model: prov-a/model-9 (the one provider pi has a usable credential for); last reported 2026-08-13T17:00:00.000Z",
      );
    });

    it("names the move when the run left the provider the config names", () => {
      expect(modelLine({ ...route, spec: "prov-c/model-9", moved_from: "prov-a" })).toBe(
        "model: prov-c/model-9 (pinned by [models] model), moved off prov-a, which the config " +
          "names and which has no credential; last reported 2026-08-13T17:00:00.000Z",
      );
    });

    // MUTATION: print the block's `spec` whenever it is a string (skip
    // parseRouteRecord in modelRouteLine) — a block this build cannot read is
    // shown as a model, and this fails.
    it("says unknown, with why, for no report, an older daemon's snapshot and a block it cannot read", () => {
      expect(modelLine(null)).toBe(
        "model: unknown (no worker has reported the model it ran on yet)",
      );
      expect(modelLine(undefined)).toBe(
        "model: unknown (this daemon does not report the model reviews run on)",
      );
      for (const bad of [{ spec: "prov-a/model-9" }, { ...route, at: 7 }, "prov-a/model-9", 3])
        expect(modelLine(bad), JSON.stringify(bad)).toBe(
          "model: unknown (unreadable model_route block)",
        );
    });

    it("a source this build does not know is shown as written", () => {
      expect(modelLine({ ...route, source: "a-newer-source" })).toContain(
        "model: prov-a/model-9 (a-newer-source)",
      );
    });
  });

  it("strips control bytes (incl. C1) from a session's pause reason", () => {
    const out = renderStatus({
      ...snapshot,
      prs: [
        {
          ...snapshot.prs[0]!,
          paused: 1,
          pause: {
            issuer: "session",
            reason: "flaky\x1b[2J CI\n\x9b2Kdone",
            since: null,
            expires_at: null,
          },
        },
      ],
    });
    expect(out).not.toMatch(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/);
    expect(out).toContain("#1421 paused by a session — flaky [2J CI 2Kdone");
  });
});

describe("model-written text on the operator's terminal", () => {
  it("status prints the digest headline on one line with no control bytes", () => {
    const out = renderStatus({
      ...snapshot,
      digest_headline: "calm\x1b]0;pwned\x07day\n\x9b2Kend",
    });
    expect(out).not.toMatch(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/);
    expect(out).toContain("digest: calm ]0;pwned day 2Kend");
  });

  it("why's archived ledger keeps its lines and loses its control bytes", () => {
    const text = archivedLedgerText("# Ledger\n- F1 \x1b[2Jopen\x1b]0;x\x07\n- F2 done\x9b\n");
    expect(text).toBe("# Ledger\n- F1 [2Jopen]0;x\n- F2 done\n");
  });
});

describe("whyHeaderLine", () => {
  it("renders the PR header with its title stripped of control bytes", () => {
    const line = whyHeaderLine(7, {
      state: "reviewing",
      head_sha: "0123456789abcdef",
      stale_recheck: 0,
      title: "evil\x1b]0;pwned\x07\ntitle",
    });
    expect(line).toBe('#7 state=reviewing head=0123456789 stale=0 "evil ]0;pwned title"');
  });
});

describe("usage-aware spend reporting", () => {
  function seededStore(): StateStore {
    const store = new StateStore(":memory:");
    const a = store.startRound(7, "initial", [], 45);
    const b = store.startRound(7, "re_review", [], 45);
    store.finishRound(a, "REQUEST_CHANGES", 1.25); // legacy: self-reported only
    store.finishRound(b, "APPROVE", 1.25); // measured figures supersede the fiction
    store.recordRoundUsage(b, { tokens_in: 120_000, tokens_out: 8_000, est_usd: 0.31 });
    return store;
  }

  it("whyJson sums est_usd — the ONE spend field — and exposes tokens per round", () => {
    const store = seededStore();
    try {
      const payload = whyJson(store, 7, "/nonexistent-archive");
      expect(payload.spend_usd).toBeCloseTo(1.25 + 0.31, 6);
      // finishRound's figure lands in est_usd; the retired spend_usd column stays null.
      expect(payload.rounds[0]).toMatchObject({
        est_usd: 1.25,
        tokens_in: null,
        tokens_out: null,
        spend_usd: null,
      });
      expect(payload.rounds[1]).toMatchObject({
        est_usd: 0.31,
        tokens_in: 120_000,
        tokens_out: 8_000,
      });
    } finally {
      store.close();
    }
  });

  it("whyJson exposes the running round plan, timing and executed-pass telemetry", () => {
    const store = new StateStore(":memory:");
    try {
      const id = store.startRound(5408, "re-review", ["pass-baseline", "pass-validate"], 75, {
        validate_tier: "deep",
      });
      store.db
        .prepare("UPDATE rounds SET executed_passes = ? WHERE id = ?")
        .run(JSON.stringify([{ name: "pass-baseline", status: "completed" }]), id);
      const round = whyJson(store, 5408, "/nonexistent-archive").rounds[0]!;
      expect(round.deadline_at).toMatch(/Z$/);
      expect(round.validate_tier).toBe("deep");
      expect(round.executed_passes).toEqual([{ name: "pass-baseline", status: "completed" }]);
    } finally {
      store.close();
    }
  });

  // A row keeps the tier names it was written with, so an older round's
  // executed passes carry the retired spelling; the validator tier beside them
  // was already folded, and the two disagreed in one round's JSON.
  // MUTATION: return the parsed array unfolded from parseExecutedPasses — this fails.
  it("whyJson gives the executed passes' tiers in the ladder's spelling, as it gives the validator's", () => {
    const store = new StateStore(":memory:");
    try {
      const id = store.startRound(5409, "re-review", ["pass-baseline", "pass-validate"], 75, {
        validate_tier: "sol-high",
      });
      store.db.prepare("UPDATE rounds SET executed_passes = ? WHERE id = ?").run(
        JSON.stringify([
          { name: "pass-baseline", tier: "terra-med", findings: 2 },
          { name: "pass-validate", tier: "sol-high", survived: 1 },
          { name: "pass-sweep", tier: null },
          { name: "pass-odd", tier: "custom-tier" },
        ]),
        id,
      );
      const round = whyJson(store, 5409, "/nonexistent-archive").rounds[0]!;
      expect(round.validate_tier).toBe("deep");
      expect(round.executed_passes).toEqual([
        { name: "pass-baseline", tier: "light", findings: 2 },
        { name: "pass-validate", tier: "deep", survived: 1 },
        { name: "pass-sweep", tier: null },
        // a name that is no tier passes through
        { name: "pass-odd", tier: "custom-tier" },
      ]);
      expect(store.executedPasses(id)?.map((p) => p.tier)).toEqual([
        "light",
        "deep",
        null,
        "custom-tier",
      ]);
    } finally {
      store.close();
    }
  });

  it("todayJson sums est-preferred spend and tokens", () => {
    const store = seededStore();
    try {
      const today = new Date().toISOString().slice(0, 10);
      const payload = todayJson(store, today);
      expect(payload.spend_usd).toBeCloseTo(1.56, 6);
      expect(payload.tokens_in).toBe(120_000);
      expect(payload.tokens_out).toBe(8_000);
    } finally {
      store.close();
    }
  });

  it("counts an expired round's spend", () => {
    const store = seededStore();
    try {
      const zombie = store.startRound(9, "first", [], 45);
      store.db
        .prepare("UPDATE rounds SET status = 'expired', est_usd = 2.0 WHERE id = ?")
        .run(zombie);
      const today = new Date().toISOString().slice(0, 10);
      expect(todayJson(store, today).spend_usd).toBeCloseTo(3.56, 6);
      expect(whyJson(store, 9, "/nonexistent-archive").spend_usd).toBeCloseTo(2.0, 6);
    } finally {
      store.close();
    }
  });
});

// Fence 7: unknown spend is never zero. A round with tokens and no price (a
// model pi has no price for is stamped at 0, and the round's est_usd is NULL)
// is counted beside the sum and said as "unknown" on every line `qcr` prints.
describe("spend where a round's cost is not known", () => {
  const TODAY = new Date().toISOString().slice(0, 10);

  /** PR 7: one priced round ($0.31) and `unpriced` rounds with tokens and no price. */
  function storeWith(unpriced: number, priced = true): StateStore {
    const store = new StateStore(":memory:");
    if (priced) {
      const a = store.startRound(7, "initial", [], 45);
      store.recordRoundUsage(a, { tokens_in: 120_000, tokens_out: 8_000, est_usd: 0.31 });
    }
    for (let i = 0; i < unpriced; i++) {
      const b = store.startRound(7, "re_review", [], 45);
      store.recordRoundUsage(b, { tokens_in: 50_000, tokens_out: 2_000, est_usd: null });
    }
    return store;
  }

  // MUTATION: restore `r.est_usd ?? 0` without the count in roundUsage - the
  // lines read "$0.31" alone and this fails.
  it("qcr spend says the sum at list prices and the rounds it could not count", () => {
    const store = storeWith(2);
    try {
      const [total, today] = spendLines(store, TODAY);
      expect(total).toBe(
        "total spend: $0.31 at list prices + 2 rounds unknown — 220000 in / 12000 out tokens",
      );
      expect(today).toBe(
        `today (${TODAY}, UTC): $0.31 + 2 rounds unknown across 3 rounds — 220000 in / 12000 out tokens`,
      );
      expect(total).not.toContain("(est)");
    } finally {
      store.close();
    }
  });

  // MUTATION: read today's rounds by the UTC date prefix — this fails.
  it("qcr spend's today is the operations day, named with its zone", () => {
    // 12:00 UTC on 1 Dec is 02:00 on 2 Dec on Kiritimati (UTC+14).
    const store = new StateStore(":memory:", () => new Date("2026-12-01T12:00:00Z"));
    try {
      const r = store.startRound(7, "initial", [], 45);
      store.recordRoundUsage(r, { tokens_in: 10, tokens_out: 1, est_usd: 0.5 });
      const [, ahead] = spendLines(store, "2026-12-02", "Pacific/Kiritimati");
      expect(ahead).toBe(
        "today (2026-12-02, Pacific/Kiritimati): $0.50 across 1 rounds — 10 in / 1 out tokens",
      );
      expect(spendLines(store, "2026-12-01", "Pacific/Kiritimati")[1]).toContain("across 0 rounds");
    } finally {
      store.close();
    }
  });

  it("qcr spend with nothing priced says unknown, never $0.00", () => {
    const store = storeWith(1, false);
    try {
      const [total, today] = spendLines(store, TODAY);
      expect(total).toContain("total spend: unknown (1 round) — ");
      expect(today).toContain(": unknown (1 round) across 1 rounds");
      expect(`${total}${today}`).not.toContain("$0.00");
    } finally {
      store.close();
    }
  });

  it("qcr spend with every round priced says the sum alone", () => {
    const store = storeWith(0);
    try {
      const [total, today] = spendLines(store, TODAY);
      expect(total).toBe("total spend: $0.31 at list prices — 120000 in / 8000 out tokens");
      expect(today).not.toContain("unknown");
    } finally {
      store.close();
    }
  });

  it("qcr today says each round's spend: its price, unknown, or never measured", () => {
    expect(roundSpendWord({ est_usd: 0.31, tokens_in: 10, tokens_out: 1 })).toBe("$0.31");
    expect(roundSpendWord({ est_usd: null, tokens_in: 10, tokens_out: 1 })).toBe("unknown");
    expect(roundSpendWord({ est_usd: null, tokens_in: null, tokens_out: null })).toBe("—");
  });

  it("the JSON payloads carry the count beside the sum", () => {
    const store = storeWith(2);
    try {
      expect(todayJson(store, TODAY)).toMatchObject({ unknown_spend_rounds: 2 });
      expect(todayJson(store, TODAY).spend_usd).toBeCloseTo(0.31, 6);
      const why = whyJson(store, 7, "/nonexistent-archive");
      expect(why.spend_usd).toBeCloseTo(0.31, 6);
      expect(why.unknown_spend_rounds).toBe(2);
    } finally {
      store.close();
    }
  });

  it("qcr status says the count the snapshot carries, and the sum alone for a snapshot without one", () => {
    const line = (s: StatusSnapshot): string =>
      renderStatus(s)
        .split("\n")
        .find((l) => l.startsWith("rounds running:"))!;
    expect(line({ ...snapshot, total_unknown_spend_rounds: 4 })).toBe(
      "rounds running: 2   total spend: $3.50 + 4 rounds unknown",
    );
    expect(line({ ...snapshot, total_spend_usd: 0, total_unknown_spend_rounds: 1 })).toBe(
      "rounds running: 2   total spend: unknown (1 round)",
    );
    expect(line({ ...snapshot, total_unknown_spend_rounds: 0 })).toBe(
      "rounds running: 2   total spend: $3.50",
    );
    // An older daemon's snapshot has no count: unknown, so nothing is claimed.
    expect(line(snapshot)).toBe("rounds running: 2   total spend: $3.50");
  });
});

describe("cancellation reporting", () => {
  it("`qcr today` reports the split by cause, loud first, and never stays silent", () => {
    const store = new StateStore(":memory:");
    try {
      const today = new Date().toISOString().slice(0, 10);
      expect(todayCancellationLine(cancellationsOn(store, today))).toBe("cancelled: none");

      for (const pr of [1, 2])
        store.markRoundCancelled(store.startRound(pr, "first", [], 45), "x", "orphan_sweep");
      store.markRoundCancelled(store.startRound(3, "re-review", [], 45), "y", "deadline_overrun");

      expect(cancellationsOn(store, today)).toEqual([
        { cause: "deadline_overrun", count: 1, loud: true },
        { cause: "orphan_sweep", count: 2, loud: false },
      ]);
      expect(todayCancellationLine(cancellationsOn(store, today))).toBe(
        "cancelled: 3 — stopped dead 1 ⚑, orphan sweep (redeploy) 2  (1 needing a look)",
      );
      expect(todayJson(store, today).cancellations).toHaveLength(2);
    } finally {
      store.close();
    }
  });

  it("whyJson carries the cause per round — null on everything not cancelled", () => {
    const store = new StateStore(":memory:");
    try {
      store.markRoundCancelled(store.startRound(5, "first", [], 45), "x", "deadline_overrun");
      const done = store.startRound(5, "re-review", [], 45);
      store.finishRound(done, "APPROVE", null);
      const payload = whyJson(store, 5, "/nonexistent-archive");
      expect(payload.rounds.map((r) => r.cancel_cause)).toEqual(["deadline_overrun", null]);
    } finally {
      store.close();
    }
  });
});

describe("qcr memory relayout — flags", () => {
  const fromConfig = () => "reviewer";
  const noConfig = (): string => {
    throw new Error("the config was read");
  };

  it("plans by default and writes only on an explicit --apply", () => {
    expect(parseRelayoutArgs([], fromConfig)).toEqual({ apply: false, user: "reviewer" });
    expect(parseRelayoutArgs(["--plan"], fromConfig)).toEqual({ apply: false, user: "reviewer" });
    expect(parseRelayoutArgs(["--apply"], fromConfig)).toEqual({ apply: true, user: "reviewer" });
  });

  it("takes a plain --user name, and reads no config when one is given", () => {
    expect(parseRelayoutArgs(["--user", "companion"], noConfig)).toEqual({
      apply: false,
      user: "companion",
    });
    expect(parseRelayoutArgs(["--apply", "--user", "companion"], noConfig)).toEqual({
      apply: true,
      user: "companion",
    });
  });

  it("refuses --plan with --apply, a bad or missing --user, and any unknown token", () => {
    for (const rest of [
      ["--plan", "--apply"],
      ["--apply", "--plan"],
      ["--user", "../x"],
      ["--user"],
      ["--user", "--apply"],
      ["--user", "Reviewer"],
      ["--aply"],
      ["apply"],
      ["--user", "a", "--user", "b"],
    ])
      expect(() => parseRelayoutArgs(rest, fromConfig), rest.join(" ")).toThrow(
        /usage: qcr memory .*relayout \[--plan\|--apply\]/,
      );
  });
});

describe("qcr companion rebuild", () => {
  it("refreshes the token and config mirror after the build and before the new container starts", async () => {
    const order: string[] = [];
    const lines: string[] = [];
    await rebuildCompanion(
      {
        checkBuildable: () => void order.push("check"),
        removeContainer: async () => void order.push("remove"),
        buildImage: async () => void order.push("build"),
        ensureUp: async () => {
          order.push("ensureUp");
          return "created";
        },
        spawnPi: async () => {
          order.push("spawnPi");
          return true;
        },
      },
      "qcr-companion",
      async () => void order.push("refresh"),
      (l) => lines.push(l),
    );
    expect(order).toEqual(["check", "build", "remove", "refresh", "ensureUp", "spawnPi"]);
    expect(lines.at(-1)).toBe(
      "companion qcr-companion: image rebuilt, created; pi session spawned",
    );
  });

  // The running container is the operator's companion until a replacement
  // exists. MUTATION: remove the container before the build — this fails.
  it("a build that fails leaves the running container in place", async () => {
    const order: string[] = [];
    await expect(
      rebuildCompanion(
        {
          checkBuildable: () => void order.push("check"),
          removeContainer: async () => void order.push("remove"),
          buildImage: async () => {
            order.push("build");
            throw new Error("docker build qcr-companion failed: no space left on device");
          },
          ensureUp: async () => "created",
          spawnPi: async () => true,
        },
        "qcr-companion",
        async () => {},
        () => {},
      ),
    ).rejects.toThrow(/no space left/);
    expect(order).toEqual(["check", "build"]);
  });

  it("an app with nothing built is refused before the running container is removed", async () => {
    const order: string[] = [];
    await expect(
      rebuildCompanion(
        {
          checkBuildable: () => {
            throw new Error("run `npm run build` first");
          },
          removeContainer: async () => void order.push("remove"),
          buildImage: async () => void order.push("build"),
          ensureUp: async () => "created",
          spawnPi: async () => true,
        },
        "qcr-companion",
        async () => {},
        () => {},
      ),
    ).rejects.toThrow(/npm run build/);
    expect(order).toEqual([]);
  });
});

describe("qcr memory reembed — flags", () => {
  it("names namespaces with --user, and leaves the default set to the caller without it", () => {
    expect(parseReembedArgs([])).toBeNull();
    expect(parseReembedArgs(["--user", "companion"])).toEqual(["companion"]);
    expect(parseReembedArgs(["--user", "companion,reviewer"])).toEqual(["companion", "reviewer"]);
  });

  it("refuses an unknown token, an empty --user and a repeated one rather than re-embedding the defaults", () => {
    for (const rest of [
      ["--usr", "reviewer"],
      ["reviewer"],
      ["--user"],
      ["--user", ""],
      ["--user", "a", "--user", "b"],
      ["--user", "a", "--force"],
    ])
      expect(() => parseReembedArgs(rest), rest.join(" ")).toThrow(/usage: qcr memory reembed/);
  });
});

describe("qcr message", () => {
  it("takes the PR and the words, and may_post only from the explicit flag", () => {
    expect(parseMessageArgs(["12", "is", "this", "safe?"])).toEqual({
      pr: 12,
      text: "is this safe?",
      mayPost: false,
    });
    expect(parseMessageArgs(["--may-post", "#12", "approve", "it"])).toEqual({
      pr: 12,
      text: "approve it",
      mayPost: true,
    });
    expect(parseMessageArgs(["12", "--may-post", "approve"])).toMatchObject({ mayPost: true });
    // A flag spelled inside the words is words: the mark is never taken from the text.
    expect(parseMessageArgs(["12", "say", "--may-post"])).toEqual({
      pr: 12,
      text: "say --may-post",
      mayPost: false,
    });
    for (const rest of [[], ["12"], ["x", "hello"], ["0", "hello"], ["--may-post"], ["12", "  "]])
      expect(() => parseMessageArgs(rest), rest.join(" ")).toThrow(/usage: qcr message/);
  });

  it("sends a message request through the operator channel and exits 0 only when the daemon took it", async () => {
    const lines: string[] = [];
    for (const [state, code] of [
      ["queued", 0],
      ["handled", 0],
      ["refused", 1],
      ["unacked", 1],
    ] as const) {
      const seen: unknown[] = [];
      const exit = await cmdMessage(["12", "--may-post", "hi"], {
        sender: {
          send: async (req, onState) => {
            seen.push(req);
            onState("pending", "→ message #12 pending…");
            return { state, label: state };
          },
        },
        log: (l) => lines.push(l),
      });
      expect(exit, state).toBe(code);
      expect(seen).toEqual([{ kind: "message", pr: 12, text: "hi", may_post: true }]);
    }
    expect(lines).toContain("→ message #12 pending…");
    // No flag, no mark on the wire.
    const seen: unknown[] = [];
    await cmdMessage(["12", "hi"], {
      sender: {
        send: async (req) => (seen.push(req), { state: "queued", label: "q" }),
      },
      log: () => {},
    });
    expect(seen).toEqual([{ kind: "message", pr: 12, text: "hi" }]);
  });
});

describe("qcr drain / qcr backfill arguments", () => {
  it("drain takes exactly one of on|off, an optional --local, and --hold with on only; anything else is refused", () => {
    expect(parseDrainArgs(["on"])).toEqual({ on: true, local: false, hold: false });
    expect(parseDrainArgs(["off", "--local"])).toEqual({ on: false, local: true, hold: false });
    expect(parseDrainArgs(["--local", "on"])).toEqual({ on: true, local: true, hold: false });
    expect(parseDrainArgs(["on", "--hold"])).toEqual({ on: true, local: false, hold: true });
    expect(parseDrainArgs(["--hold", "on", "--local"])).toEqual({
      on: true,
      local: true,
      hold: true,
    });
    for (const rest of [
      [],
      ["off", "--locl"],
      ["on", "off"],
      ["on", "on"],
      ["on", "--local", "--local"],
      ["of"],
      // A hold is engaged, never lifted, by --hold: `drain off` lifts it.
      ["off", "--hold"],
      ["on", "--hold", "--hold"],
      ["--hold"],
    ])
      expect(() => parseDrainArgs(rest), rest.join(" ")).toThrow(/usage: qcr drain/);
  });

  it("pause-pr / resume-pr take one PR number, and a pause an optional --reason", () => {
    expect(parsePrLeverArgs("pause-pr", ["12"])).toEqual({
      command: "pause-pr",
      pr: 12,
      reason: "paused by the operator (qcr pause-pr)",
    });
    expect(parsePrLeverArgs("pause-pr", ["--reason", "cutover", "12"])).toEqual({
      command: "pause-pr",
      pr: 12,
      reason: "cutover",
    });
    expect(parsePrLeverArgs("resume-pr", ["7"])).toEqual({ command: "resume-pr", pr: 7 });
    // An operator pause never carries an expiry: there is no --for flag.
    for (const [verb, rest] of [
      ["pause-pr", []],
      ["pause-pr", ["0"]],
      ["pause-pr", ["12", "13"]],
      ["pause-pr", ["12", "--reason"]],
      ["pause-pr", ["12", "--reason", " "]],
      ["pause-pr", ["12", "--for", "30"]],
      ["pause-pr", ["#12"]],
      ["resume-pr", ["12", "--reason", "x"]],
      ["resume-pr", []],
    ] as const)
      expect(() => parsePrLeverArgs(verb, rest), `${verb} ${rest.join(" ")}`).toThrow(
        /usage: qcr pause-pr/,
      );
  });

  it("backfill takes --dry-run and --limit <n> only; a mistyped flag never reads as an import", () => {
    expect(parseBackfillArgs([])).toEqual({ dryRun: false, limit: undefined });
    expect(parseBackfillArgs(["--dry-run", "--limit", "5"])).toEqual({ dryRun: true, limit: 5 });
    expect(parseBackfillArgs(["--limit", "0"])).toEqual({ dryRun: false, limit: 0 });
    for (const rest of [
      ["--dryrun"],
      ["--dry-run", "--dry-run"],
      ["--limit"],
      ["--limit", "x"],
      ["--limit", "-1"],
      ["--limit", "2", "--limit", "3"],
      ["extra"],
    ])
      expect(() => parseBackfillArgs(rest), rest.join(" ")).toThrow(/usage: qcr backfill/);
  });
});

describe("qcr with an unknown command", () => {
  it("prints the usage and exits non-zero; a bare qcr or help stays a usage request", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const saved = process.exitCode;
    try {
      for (const [argv, code] of [
        [["no-such-command"], 1],
        [[], undefined],
        [["help"], undefined],
      ] as const) {
        process.exitCode = undefined;
        // The config check after the usage may throw on a machine without
        // one; the exit code is set before it either way.
        await main([...argv]).catch(() => {});
        expect(process.exitCode, argv.join(" ") || "(none)").toBe(code);
      }
      expect(log.mock.calls[0]?.[0]).toMatch(/^usage: qcr /);
    } finally {
      process.exitCode = saved;
      log.mockRestore();
    }
  });
});

describe("qcr global flags and attach hints", () => {
  it("--json is a global flag everywhere except inside a message's words", () => {
    expect(splitJsonFlag(["metrics", "--json"])).toEqual({ json: true, argv: ["metrics"] });
    expect(splitJsonFlag(["message", "12", "Please", "support", "--json"])).toEqual({
      json: false,
      argv: ["message", "12", "Please", "support", "--json"],
    });
  });

  it("the attach hints name the configured container", () => {
    expect(takeoverAttachLines(12, "other-box").join("\n")).toContain(
      "docker exec -it other-box tmux attach -t takeover-pr-12",
    );
    expect(debugRoundAttachLines(12, "other-box").join("\n")).toContain(
      "docker exec -it other-box tmux attach -t debug-pr-12",
    );
  });
});

describe("qcr memory reembed — receipt script path", () => {
  it("follows the daemon container's layout, the sidecar's is /opt/qcr", () => {
    expect(reembedScriptPath(true, "/opt/qcr")).toBe("/opt/qcr/scripts/openviking-reembed.mjs");
    expect(reembedScriptPath(true, "/opt/quickreview/sandbox")).toBe(
      "/opt/quickreview/sandbox/scripts/openviking-reembed.mjs",
    );
    expect(reembedScriptPath(false, "/opt/quickreview/sandbox")).toBe(
      "/opt/qcr/scripts/openviking-reembed.mjs",
    );
  });
});
