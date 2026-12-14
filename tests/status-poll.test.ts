// status.json's `poll` record: the daemon's authoritative reconcile poll,
// written by the daemon itself — when its last pass ran, whether it was
// clean, the first error when it was not, and the poll interval it runs on.
// It is what "auto-review is working" is judged on beside the heartbeat (the
// home's label, src/home/autoreview.ts); a snapshot from an older daemon has
// no `poll`, and readers say unknown.
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { GateResult } from "@quickchatai/pi-quickreview/src/gate.js";
import {
  DEFAULT_POLL_INTERVAL_S,
  POLL_INTERVAL_BOUNDS_S,
  loadConfig,
  type Config,
} from "../src/config.js";
import { createDaemon, type DaemonAdapter } from "../src/daemon.js";
import type { PrRef } from "../src/github.js";
import { StateStore, type StatusSnapshot } from "../src/state.js";
import { HEAVY_TIMEOUT_MS } from "./helpers/suite-timeouts.js";

const cfg: Config = loadConfig(resolve(process.cwd(), "tests/fixtures/config.toml"));

function adapter(listOpenPrs: () => Promise<PrRef[]>): DaemonAdapter {
  const gate = async (): Promise<GateResult> => ({ executed: false });
  return {
    searchLabelTriggered: async () => [],
    searchTeamTriggered: async () => [],
    listOpenPrs,
    getPr: async () => {
      throw new Error("no PR");
    },
    stalenessScan: async () => [],
    listBotReviewComments: async () => [],
    getRequestedReviewers: async () => ({ users: [], teams: [] }),
    listPrFiles: async () => [],
    addLabel: gate,
    removeLabel: gate,
    deleteTeamReviewRequest: gate,
    createReview: gate,
  } as unknown as DaemonAdapter;
}

describe("the daemon writes the poll record", () => {
  let root: string;
  let store: StateStore;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "qcr-status-poll-"));
    for (const d of ["state", "state/dryrun", "verdict", "inject"])
      mkdirSync(join(root, d), { recursive: true });
    store = new StateStore(":memory:");
  });
  afterEach(() => {
    store.close();
    rmSync(root, { recursive: true, force: true });
  });

  const status = (): StatusSnapshot =>
    JSON.parse(readFileSync(join(root, "state", "status.json"), "utf8")) as StatusSnapshot;

  const daemonOver = (a: DaemonAdapter) =>
    createDaemon({
      cfg: { ...cfg, dry_run: true },
      root,
      store,
      adapter: a,
      listen: false,
      log: () => {},
    });

  // MUTATION: drop `snapshot.poll = …` from the heartbeat in src/daemon.ts — this fails.
  it(
    "a clean pass: its time, ok, and the daemon's own poll interval",
    { timeout: HEAVY_TIMEOUT_MS },
    async () => {
      const daemon = daemonOver(adapter(async () => []));
      await daemon.start();
      try {
        const poll = status().poll!;
        expect(poll.ok).toBe(true);
        expect(poll.error).toBeUndefined();
        expect(poll.interval_s).toBe(cfg.daemon.poll_interval_s);
        expect(Number.isFinite(Date.parse(poll.last_at!))).toBe(true);
      } finally {
        await daemon.stop();
      }
    },
  );

  // MUTATION: drop `snapshot.repo = …` from the heartbeat in src/daemon.ts —
  // the home cannot tell whose PR numbers the snapshot lists, and this fails.
  it(
    "names the repository it reviews, whose pull requests `prs` numbers",
    { timeout: HEAVY_TIMEOUT_MS },
    async () => {
      const daemon = daemonOver(adapter(async () => []));
      await daemon.start();
      try {
        expect(status().repo).toBe(cfg.github.repo);
        expect(cfg.github.repo).toBe("example-org/example-app");
      } finally {
        await daemon.stop();
      }
    },
  );

  // MUTATION: record every pass as ok in reconcilePass — this fails.
  it(
    "a pass with a step error: not ok, with the error",
    { timeout: HEAVY_TIMEOUT_MS },
    async () => {
      const daemon = daemonOver(
        adapter(async () => {
          throw new Error("GitHub 502");
        }),
      );
      await daemon.start();
      try {
        expect(status().poll).toMatchObject({
          ok: false,
          error: expect.stringMatching(/^listOpenPrs: .*GitHub 502/),
          interval_s: cfg.daemon.poll_interval_s,
        });
      } finally {
        await daemon.stop();
      }
    },
  );

  // A pass abandoned as overdue runs on beside its replacement. When it
  // settles after the replacement kept its observations, its own are the
  // older ones: the poll record and the open-PR list stay the replacement's.
  // MUTATION: drop the `pass.current()` check in reconcilePass
  // (src/daemon.ts) — the late boot pass's list overwrites the newer one and
  // this fails.
  it(
    "an abandoned pass that settles late keeps none of its older observations",
    { timeout: HEAVY_TIMEOUT_MS },
    async () => {
      const pr = (number: number): PrRef => ({
        number,
        title: `PR ${number}`,
        author: "someone",
        head_sha: "a".repeat(40),
        base_ref: "main",
        updated_at: "2026-01-01T00:00:00Z",
        state: "open",
        draft: false,
        merged: false,
        labels: [],
      });
      let calls = 0;
      let releaseBoot: (prs: PrRef[]) => void = () => {};
      const boot = new Promise<PrRef[]>((r) => (releaseBoot = r));
      const daemon = createDaemon({
        // a 3 s bound: three poll intervals of the 1 s floor
        cfg: { ...cfg, dry_run: true, daemon: { ...cfg.daemon, poll_interval_s: 1 } },
        root,
        store,
        // the boot pass hangs until released; the next lists PR 2; every
        // later one hangs for good, so nothing else writes the list
        adapter: adapter(() =>
          ++calls === 1
            ? boot
            : calls === 2
              ? Promise.resolve([pr(2)])
              : new Promise<PrRef[]>(() => {}),
        ),
        listen: false,
        log: () => {},
      });
      const started = daemon.start();
      try {
        const listed = (): number[] | undefined => {
          try {
            return status().open_prs?.prs.map((p) => p.number);
          } catch {
            return undefined;
          }
        };
        const deadline = Date.now() + 20_000;
        while (Date.now() < deadline && listed()?.[0] !== 2)
          await new Promise((r) => setTimeout(r, 10));
        expect(listed()).toEqual([2]);
        const kept = status().poll!.last_at;
        // the abandoned boot pass settles now, with an older list
        releaseBoot([pr(1)]);
        await started;
        expect(listed()).toEqual([2]);
        expect(status().poll!.last_at).toBe(kept);
      } finally {
        releaseBoot([]);
        await daemon.stop();
      }
    },
  );

  it(
    "before the boot's first pass has ended: no time and no verdict, never ok",
    { timeout: HEAVY_TIMEOUT_MS },
    async () => {
      let release: (prs: PrRef[]) => void = () => {};
      const held = new Promise<PrRef[]>((r) => (release = r));
      const daemon = daemonOver(adapter(() => held));
      const started = daemon.start();
      const deadline = Date.now() + 10_000;
      let first: StatusSnapshot | undefined;
      while (Date.now() < deadline) {
        try {
          first = status();
          break;
        } catch {
          await new Promise((r) => setTimeout(r, 10));
        }
      }
      expect(first?.poll).toEqual({
        last_at: null,
        ok: null,
        interval_s: cfg.daemon.poll_interval_s,
      });
      release([]);
      await started;
      try {
        // the pass's outcome reaches status.json when it ends, not a heartbeat later
        expect(status().poll?.ok).toBe(true);
      } finally {
        await daemon.stop();
      }
    },
  );

  // `setInterval` reads a delay of 0, a negative, NaN or one past its 24.8-day
  // ceiling as one millisecond: `[daemon] poll_interval_s = 0` ran a pass
  // about every millisecond, and logged every tick that found one running.
  // The daemon runs the poll on the floored interval and reports that one.
  // MUTATION: arm the reconcile tick on `cfg.daemon.poll_interval_s` again in
  // src/daemon.ts (not `pollIntervalS`) — this fails.
  it(
    "a poll interval the timer cannot run is the default, the rest floored at a second",
    { timeout: HEAVY_TIMEOUT_MS },
    async () => {
      for (const [set, runs] of [
        [0, DEFAULT_POLL_INTERVAL_S],
        [-5, DEFAULT_POLL_INTERVAL_S],
        [Number.NaN, DEFAULT_POLL_INTERVAL_S],
        [undefined, DEFAULT_POLL_INTERVAL_S],
        [0.0001, POLL_INTERVAL_BOUNDS_S.min],
        [1e12, POLL_INTERVAL_BOUNDS_S.max],
      ] as const) {
        let passes = 0;
        const lines: string[] = [];
        const daemon = createDaemon({
          cfg: {
            ...cfg,
            dry_run: true,
            daemon: { ...cfg.daemon, poll_interval_s: set as unknown as number },
          },
          root,
          store,
          adapter: adapter(async () => {
            passes++;
            return [];
          }),
          listen: false,
          log: (m) => lines.push(m),
        });
        await daemon.start();
        try {
          // the boot's own pass, and no tick in the next 100 ms
          await new Promise((r) => setTimeout(r, 100));
          expect(passes, `poll_interval_s = ${set}`).toBe(1);
          expect(lines.filter((l) => l.includes("this tick skipped"))).toEqual([]);
          expect(status().poll!.interval_s, `poll_interval_s = ${set}`).toBe(runs);
        } finally {
          await daemon.stop();
        }
      }
    },
  );
});
