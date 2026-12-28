// `qcr review start | status | stop` (src/reviewdetach.ts): detached runs for
// plugins. Time, pids, the launcher and the review itself are injected; one
// test really spawns a detached node stub to show the run outlives its starter.
import { afterAll, describe, expect, it, vi } from "vitest";
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sdkStubArgs, writeSdkDriverStub, type SdkStubMode } from "./helpers/sdk-driver-stub.js";
import { claimHolders, seedClaim } from "./helpers/detached-claims.js";
import { waitFor } from "./helpers/wait-for.js";
import { validate } from "./helpers/json-schema-lite.js";
import type { LensActivity } from "@quickchatai/pi-quickreview/src/engine/lens/activity.js";
import type { LensRequest, LensRun } from "@quickchatai/pi-quickreview/src/engine/lens/runlens.js";
import { lensToolDefinitions } from "@quickchatai/pi-quickreview/src/engine/lens/tool.js";
import { LensWave, type WaveRunner } from "@quickchatai/pi-quickreview/src/engine/lens/wave.js";
import { liveRoundDir } from "@quickchatai/pi-quickreview/src/live/events.js";
import { createLiveWriter } from "@quickchatai/pi-quickreview/src/live/writer.js";
import {
  CONTAINER_START_GRACE_MS,
  DETACHED_USAGE,
  identifyTarget,
  confirmLocked,
  launchDetached,
  processAlive,
  processStart,
  runIsAlive,
  startFields,
  startFromProcStat,
  startedAs,
  targetKey,
  driverSignals,
  runDetachedChild,
  runContract,
  runDetachedVerb,
  type DetachDeps,
} from "../src/reviewdetach.js";

const tmp = mkdtempSync(join(tmpdir(), "review-detached-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

interface Harness {
  deps: DetachDeps;
  lines: string[];
  launched: Array<{ runId: string; argv: string[] }>;
  killed: Array<{ pid: number; sig: string }>;
  clock: { t: number };
  live: Set<number>;
}

let n = 0;
function harness(over: Partial<DetachDeps> = {}): Harness {
  const home = join(tmp, `home${n++}`);
  const lines: string[] = [];
  const launched: Harness["launched"] = [];
  const killed: Harness["killed"] = [];
  const clock = { t: 1_000_000 };
  const live = new Set<number>();
  let pid = 4000;
  let ids = 0;
  const deps: DetachDeps = {
    home,
    out: (l) => lines.push(l),
    now: () => clock.t,
    sleep: async (ms) => {
      clock.t += ms;
    },
    newId: () => {
      clock.t += 1000;
      return `run${++ids}`;
    },
    alive: (p) => live.has(p),
    kill: (p, sig) => {
      killed.push({ pid: p, sig });
      live.delete(p);
    },
    identify: (rest) =>
      rest.includes("bad")
        ? { ok: false, error: "not a git repository" }
        : {
            ok: true,
            key: `branch:o/r@${rest.includes("other") ? "other" : "feature"}`,
            label: "feature",
          },
    launch: (l) => {
      launched.push({ runId: l.runId, argv: l.argv });
      pid += 1;
      live.add(pid);
      return { ok: true, pid };
    },
    ...over,
  };
  return { deps, lines, launched, killed, clock, live };
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const json = (h: Harness): Record<string, any> => JSON.parse(h.lines[h.lines.length - 1]!);

/** Pretend the child printed its result, and has not ended yet. */
function prints(h: Harness, result: unknown, runId = "run1"): void {
  const output = join(h.deps.home, "runs", runId, "output.jsonl");
  writeFileSync(output, `${JSON.stringify(result)}\n`);
}

/** Pretend the child ran to its end. */
function finish(h: Harness, runId: string, code: number, result: unknown): void {
  prints(h, result, runId);
  writeFileSync(join(h.deps.home, "runs", runId, "exit.json"), JSON.stringify({ code }));
  h.live.clear();
}

describe("start", () => {
  it("returns at once with a run id and launches the review as json", async () => {
    const h = harness();
    expect(await runDetachedVerb("start", ["--base", "main"], true, h.deps)).toBe(0);
    expect(json(h)).toMatchObject({ ok: true, run_id: "run1", state: "running" });
    expect(h.launched).toHaveLength(1);
    expect(h.launched[0]!.argv).toEqual(["--base", "main"]);
  });

  // An unknown profile is refused by the start itself, before it claims or
  // launches anything, in the foreground run's words and exit code.
  // MUTATION: drop the `unknownProfile` check in reviewdetach.ts `start` —
  // the run launches, the start exits 0, and this fails.
  it("refuses an unknown --profile before it claims the target or launches", async () => {
    const root = join(tmp, "profile-root");
    mkdirSync(join(root, "profiles", "state-machines"), { recursive: true });
    const homes = [{ dir: join(tmp, "profile-home"), source: "home" as const }];
    mkdirSync(join(homes[0]!.dir, "mine"), { recursive: true });
    const h = harness({ profiles: { root, homes } });
    expect(await runDetachedVerb("start", ["--profile", "typo"], true, h.deps)).toBe(2);
    const j = json(h);
    expect(j.ok).toBe(false);
    expect(j.errors).toHaveLength(1);
    expect(j.errors[0]).toMatch(
      /^no profile named "typo": shipped [^;]*state-machines[^;]*; local mine$/,
    );
    expect(h.launched).toHaveLength(0);
    expect(existsSync(h.deps.home)).toBe(false);
    // a known one (shipped or local) starts as any review does
    expect(await runDetachedVerb("start", ["--profile", "mine"], true, h.deps)).toBe(0);
    expect(h.launched[0]!.argv).toEqual(["--profile", "mine"]);
  });

  // MUTATION: check `engineRefused` after the claim in reviewdetach.ts `start`: the
  // target stays claimed by a run that never was, and this fails.
  it("refuses an engine that cannot run here before it claims the target or launches", async () => {
    const h = harness({ engineRefused: "--engine acme: there is no such engine" });
    expect(await runDetachedVerb("start", ["--engine", "acme"], true, h.deps)).toBe(2);
    expect(json(h)).toMatchObject({
      ok: false,
      errors: ["--engine acme: there is no such engine"],
    });
    expect(h.launched).toHaveLength(0);
    expect(existsSync(h.deps.home)).toBe(false);
  });

  it("refuses a second concurrent review of the same target, clearly", async () => {
    const h = harness();
    await runDetachedVerb("start", [], true, h.deps);
    h.lines.length = 0;
    expect(await runDetachedVerb("start", [], true, h.deps)).toBe(1);
    const j = json(h);
    expect(j.ok).toBe(false);
    expect(j.errors[0]).toMatch(/already running.*run1/);
    expect(h.launched).toHaveLength(1);
  });

  it("allows a different target, and the same target once the first has finished", async () => {
    const h = harness();
    await runDetachedVerb("start", [], true, h.deps);
    expect(await runDetachedVerb("start", ["--base", "other"], true, h.deps)).toBe(0);
    finish(h, "run1", 0, { ok: true });
    expect(await runDetachedVerb("start", [], true, h.deps)).toBe(0);
  });

  it("replaces a lock whose run died", async () => {
    const h = harness();
    await runDetachedVerb("start", [], true, h.deps);
    h.live.clear();
    expect(await runDetachedVerb("start", [], true, h.deps)).toBe(0);
  });

  it("does not reclaim a lock whose starter has not yet published its run", async () => {
    const h = harness();
    await runDetachedVerb("start", [], true, h.deps);
    // the starter claimed a moment ago and has no run.json yet
    seedClaim(h.deps.home, "branch:o/r@feature", "unpublished", h.clock.t);
    expect(await runDetachedVerb("start", [], true, h.deps)).toBe(1);
    expect(h.launched).toHaveLength(1);
    // once the claim is old, it is a dead starter's and is replaced
    h.clock.t += CONTAINER_START_GRACE_MS + 1;
    expect(await runDetachedVerb("start", [], true, h.deps)).toBe(0);
  });

  it("exits 2 on bad review arguments and on --preview, 1 when the target cannot be resolved", async () => {
    const h = harness();
    expect(await runDetachedVerb("start", ["--nonsense"], true, h.deps)).toBe(2);
    expect(await runDetachedVerb("start", ["--preview"], true, h.deps)).toBe(2);
    // a debug round needs the terminal pi takes over: never a detached run
    expect(await runDetachedVerb("start", ["--debug-pi"], true, h.deps)).toBe(2);
    expect(await runDetachedVerb("start", ["--base", "bad"], true, h.deps)).toBe(1);
    expect(h.launched).toHaveLength(0);
  });

  it("starts the watchdog with the child's pid, and a watchdog that throws does not refuse the run", async () => {
    const watched: Array<{ key: string; pid: number }> = [];
    const h = harness({
      watch: (w) => {
        watched.push({ key: w.key, pid: w.pid });
        throw new Error("no watchdog");
      },
    });
    expect(await runDetachedVerb("start", [], true, h.deps)).toBe(0);
    expect(watched).toEqual([{ key: "branch:o/r@feature", pid: 4001 }]);
  });

  it("is refused (1) when the launch fails, and leaves no lock", async () => {
    const h = harness({ launch: () => ({ ok: false, error: "spawn ENOENT" }) });
    expect(await runDetachedVerb("start", [], true, h.deps)).toBe(1);
    const ok = harness();
    expect(await runDetachedVerb("start", [], true, ok.deps)).toBe(0);
  });
});

describe("status", () => {
  it("reports a running review without waiting (exit 0)", async () => {
    const h = harness();
    await runDetachedVerb("start", [], true, h.deps);
    expect(await runDetachedVerb("status", [], true, h.deps)).toBe(0);
    expect(json(h)).toMatchObject({ ok: true, run_id: "run1", state: "running" });
  });

  it("returns the findings JSON of a done run (exit 0)", async () => {
    const h = harness();
    await runDetachedVerb("start", [], true, h.deps);
    finish(h, "run1", 0, { ok: true, findings: { high: [{ title: "x" }] } });
    expect(await runDetachedVerb("status", ["--wait"], true, h.deps)).toBe(0);
    expect(json(h)).toMatchObject({
      state: "done",
      exit_code: 0,
      result: { ok: true, findings: { high: [{ title: "x" }] } },
    });
  });

  it("--wait polls until the run finishes", async () => {
    const h = harness();
    await runDetachedVerb("start", [], true, h.deps);
    let polls = 0;
    h.deps.sleep = async (ms) => {
      h.clock.t += ms;
      if (++polls === 3) finish(h, "run1", 0, { ok: true });
    };
    expect(await runDetachedVerb("status", ["--wait"], true, h.deps)).toBe(0);
    expect(polls).toBe(3);
  });

  it("exits 1 for a run the review refused or failed, still carrying its json", async () => {
    const h = harness();
    await runDetachedVerb("start", [], true, h.deps);
    finish(h, "run1", 1, { ok: false, errors: ["declined"] });
    expect(await runDetachedVerb("status", [], true, h.deps)).toBe(1);
    expect(json(h)).toMatchObject({
      state: "failed",
      exit_code: 1,
      result: { errors: ["declined"] },
    });
  });

  it("exits 1 for a run that died without a result", async () => {
    const h = harness();
    await runDetachedVerb("start", [], true, h.deps);
    h.live.clear();
    expect(await runDetachedVerb("status", ["--wait"], true, h.deps)).toBe(1);
    expect(json(h).state).toBe("failed");
    expect(json(h).errors[0]).toMatch(/ended without a result/);
    // One that failed, and died while it cleared up after it, has one, and a person who
    // reads no JSON is told so.
    // MUTATION: say the line above whatever `o.result` is in reviewdetach.ts `endUnrecorded`,
    // or say nothing where there is a result: this fails.
    prints(h, { ok: false, errors: ["no findings record"] });
    const why =
      "the review had ended and printed its result; its process was killed while it cleared up";
    expect(await runDetachedVerb("status", [], true, h.deps)).toBe(1);
    expect(json(h)).toMatchObject({
      state: "failed",
      errors: [why],
      result: { errors: ["no findings record"] },
    });
    expect(await runDetachedVerb("status", [], false, h.deps)).toBe(1);
    expect(h.lines.at(-1)).toBe(`Review run1 (feature): failed\n${why}`);
  });

  // The result is told before the clean-up, and its target counts as reviewed from then on.
  // MUTATION: leave `finished` out of `observe` in reviewdetach.ts: what was paid for is
  // shown as failed or stopped, with nothing to report or to post, and this fails.
  // MUTATION: leave `printedAt` out of it: the killed one took three days, and this fails.
  it("a review that has printed its result is done, however its clean-up ends", async () => {
    const h = harness();
    await runDetachedVerb("start", [], true, h.deps);
    prints(h, { ok: true, verdict: "APPROVE" });
    await runDetachedVerb("status", [], true, h.deps);
    expect(json(h).state).toBe("running");
    h.live.clear();
    // Killed, it recorded no end: it ended when it printed its result, however late one asks.
    const told = json(h).started_at / 1000 + 60;
    utimesSync(join(h.deps.home, "runs", "run1", "output.jsonl"), told, told);
    h.clock.t += 3 * 24 * 3_600_000;
    expect(await runDetachedVerb("status", [], true, h.deps)).toBe(0);
    const killed = json(h);
    expect(killed).toMatchObject({ ok: true, state: "done", result: { verdict: "APPROVE" } });
    expect(killed).toMatchObject({ ended_at: told * 1000, elapsed_s: 60 });
    expect(killed).not.toHaveProperty("errors");

    await runDetachedVerb("start", [], true, h.deps);
    prints(h, { ok: true, verdict: "APPROVE" }, "run2");
    expect(await runDetachedVerb("stop", ["run2"], false, h.deps)).toBe(0);
    expect(h.lines.at(-1)).toBe(
      "Stopped review run2. It had finished: `qcr review status run2` shows it.",
    );
    expect(h.killed).toHaveLength(1);
    expect(await runDetachedVerb("status", ["run2"], true, h.deps)).toBe(0);
    expect(json(h)).toMatchObject({ ok: true, state: "done", ended_at: h.clock.t });
    // One that was stopped at its work has printed that it was, and is not done.
    await runDetachedVerb("start", [], true, h.deps);
    await runDetachedVerb("stop", ["run3"], true, h.deps);
    expect(json(h).state).toBe("stopped");
    prints(h, { ok: false, stopped: true, errors: ["stopped"] }, "run3");
    expect(await runDetachedVerb("status", ["run3"], true, h.deps)).toBe(1);
    expect(json(h).state).toBe("stopped");
  });

  // What a killed review left is not the shown run's alone: one that ran in a terminal is
  // on no list here. MUTATION: sweep only for a run that has ended in runDetachedVerb
  // (src/reviewdetach.ts), or only after the "no review run" refusal: this fails.
  it("asks each time what a killed run left behind, says what is to be cleared by hand, and never fails on it", async () => {
    let asked = 0;
    let sweep: () => Promise<readonly string[]> = async () => ["Acme still keeps a session."];
    const h = harness({ sweep: () => (asked++, sweep()) });
    expect(await runDetachedVerb("status", [], true, h.deps)).toBe(1);
    expect(json(h)).toMatchObject({
      ok: false,
      errors: ["no review run to report on"],
      warnings: ["Acme still keeps a session."],
    });
    expect(await runDetachedVerb("status", [], false, h.deps)).toBe(1);
    expect(h.lines.at(-1)).toBe("✗ no review run to report on\nAcme still keeps a session.");
    sweep = async () => [];
    await runDetachedVerb("start", [], true, h.deps);
    expect(await runDetachedVerb("status", [], true, h.deps)).toBe(0);
    expect(asked).toBe(3);
    expect(json(h)).not.toHaveProperty("warnings");
    // Only a look clears: a stop has its own run to end.
    await runDetachedVerb("stop", [], true, h.deps);
    expect(asked).toBe(3);
    finish(h, "run1", 0, { ok: true });
    expect(await runDetachedVerb("status", [], true, h.deps)).toBe(0);
    expect(asked).toBe(4);
    // Nothing to say: the answer is the one it always was.
    expect(json(h)).not.toHaveProperty("warnings");
    sweep = async () => ["Acme still keeps a session. To delete it: acme forget"];
    expect(await runDetachedVerb("status", [], true, h.deps)).toBe(0);
    expect(json(h)).toMatchObject({
      ok: true,
      state: "done",
      warnings: ["Acme still keeps a session. To delete it: acme forget"],
    });
    expect(await runDetachedVerb("status", [], false, h.deps)).toBe(0);
    expect(h.lines.at(-1)!.split("\n").at(-1)).toMatch(/To delete it: acme forget$/);
    sweep = () => Promise.reject(new Error("no such folder"));
    expect(await runDetachedVerb("status", [], true, h.deps)).toBe(0);
    expect(json(h).warnings).toEqual([
      "what an earlier run left could not be cleared: no such folder",
    ]);
  });

  // An engine may take a minute for each session it is asked to clear.
  // MUTATION: await `clearing` whatever the deadline is in runDetachedVerb: this never ends.
  it("--wait gives up at its --timeout, also while what a killed run left is still being cleared", async () => {
    const h = harness({ sweep: () => new Promise(() => {}) });
    await runDetachedVerb("start", [], true, h.deps);
    const wait = ["--wait", "--timeout", "1"];
    expect(await runDetachedVerb("status", wait, true, h.deps)).toBe(3);
    expect(json(h)).toMatchObject({ timed_out: true, state: "running" });
    // The run is over, and only the clearing is not.
    finish(h, "run1", 0, { ok: true });
    expect(await runDetachedVerb("status", wait, true, h.deps)).toBe(0);
    expect(json(h)).toMatchObject({ state: "done" });
  });

  // MUTATION: wait for `swept` alone where there is no run: this never ends.
  it("gives up on that at its --timeout too where there is no run", async () => {
    const h = harness({ sweep: () => new Promise(() => {}) });
    expect(await runDetachedVerb("status", ["--wait", "--timeout", "1"], true, h.deps)).toBe(1);
    expect(json(h).errors).toEqual(["no review run to report on"]);
  });

  // MUTATION: drop the second `clear` in runDetachedVerb: what the run left, which was
  // still going at the first look, stays until somebody asks again.
  it("a run that is killed during the wait is cleared up after too", async () => {
    let asked = 0;
    const h = harness({
      sweep: async () => (++asked === 1 ? [] : ["Acme still keeps a session."]),
    });
    await runDetachedVerb("start", [], true, h.deps);
    h.deps.sleep = async (ms) => {
      h.clock.t += ms;
      h.live.clear();
    };
    expect(await runDetachedVerb("status", ["--wait"], true, h.deps)).toBe(1);
    expect(asked).toBe(2);
    expect(json(h)).toMatchObject({
      state: "failed",
      warnings: ["Acme still keeps a session."],
    });
  });

  // MUTATION: drop the last `observe` in runDetachedVerb: a run that ended meanwhile is
  // said to be running.
  it("tells how the run is after the clearing, not before it", async () => {
    const h = harness({
      sweep: async () => {
        await Promise.resolve();
        finish(h, "run1", 0, { ok: true });
        return [];
      },
    });
    await runDetachedVerb("start", [], true, h.deps);
    expect(await runDetachedVerb("status", [], true, h.deps)).toBe(0);
    expect(json(h)).toMatchObject({ state: "done", exit_code: 0 });
  });

  it("exits 3 when --wait times out", async () => {
    const h = harness();
    await runDetachedVerb("start", [], true, h.deps);
    expect(await runDetachedVerb("status", ["--wait", "--timeout", "5"], true, h.deps)).toBe(3);
    expect(json(h)).toMatchObject({ timed_out: true, state: "running" });
  });

  // MUTATION: sleep the whole POLL_MS in runDetachedVerb's wait loop — the
  // wait ends up to a whole poll past its --timeout, and this fails.
  it("--wait gives up at its --timeout, never a poll past it", async () => {
    const h = harness();
    await runDetachedVerb("start", [], true, h.deps);
    for (const [timeout, waited] of [
      ["5", 5_000],
      ["0.5", 500],
    ] as const) {
      const t0 = h.clock.t;
      h.lines.length = 0;
      expect(await runDetachedVerb("status", ["--wait", "--timeout", timeout], true, h.deps)).toBe(
        3,
      );
      expect(h.clock.t - t0, `--timeout ${timeout}`).toBe(waited);
      expect(json(h)).toMatchObject({ timed_out: true, state: "running" });
    }
  });

  it("exits 2 on usage errors and 1 when there is no such run", async () => {
    const h = harness();
    expect(await runDetachedVerb("status", ["--timeout", "5"], true, h.deps)).toBe(2);
    expect(await runDetachedVerb("status", ["--wait", "--timeout", "x"], true, h.deps)).toBe(2);
    expect(await runDetachedVerb("status", ["--what"], true, h.deps)).toBe(2);
    expect(await runDetachedVerb("status", [], true, h.deps)).toBe(1);
    expect(await runDetachedVerb("status", ["nope"], true, h.deps)).toBe(1);
  });

  it("a registry whose runs can't be read says so, never that there is no run", async () => {
    const h = harness();
    mkdirSync(h.deps.home, { recursive: true });
    writeFileSync(join(h.deps.home, "runs"), "not a directory");
    expect(await runDetachedVerb("status", [], true, h.deps)).toBe(1);
    expect(json(h).errors.join(" ")).toMatch(/^can't read the review runs in .*ENOTDIR/);
    expect(json(h).errors.join(" ")).not.toMatch(/no review run/);
  });

  it("selects a run by id", async () => {
    const h = harness();
    await runDetachedVerb("start", [], true, h.deps);
    await runDetachedVerb("start", ["--base", "other"], true, h.deps);
    await runDetachedVerb("status", ["run1"], true, h.deps);
    expect(json(h).run_id).toBe("run1");
    await runDetachedVerb("status", [], true, h.deps);
    expect(json(h).run_id).toBe("run2");
  });
});

describe("the contract a caller names", () => {
  // What a review printed is kept as it printed it (version 2); each verb
  // prints for the contract its own caller named (`DetachDeps.contract`).
  /** What version 2 added to a preview, as a review of this build prints it. */
  const V2_FIELDS = {
    alternatives: [],
    tiers: { light: ":low", standard: ":medium", deep: ":high" },
  };
  const MEASURED_RESULT = {
    schema_version: 2,
    ok: true,
    preview: {
      price_basis: "measured",
      estimate_usd: 1.5,
      cap_usd: 3,
      model: { spec: "a/m" },
      ...V2_FIELDS,
    },
    findings: {},
  };
  const UNMEASURED_RESULT = {
    schema_version: 2,
    ok: true,
    preview: {
      price_basis: "unmeasured",
      estimate_usd: null,
      cap_usd: 15,
      model: { spec: "b/o" },
      ...V2_FIELDS,
    },
    findings: {},
  };

  it("with no contract named every verb prints version 2, a null estimate included", async () => {
    const h = harness();
    expect(await runDetachedVerb("start", [], true, h.deps)).toBe(0);
    expect(json(h).schema_version).toBe(2);
    expect(runContract(join(h.deps.home, "runs", "run1"))).toBeUndefined();
    finish(h, "run1", 0, UNMEASURED_RESULT);
    expect(await runDetachedVerb("status", [], true, h.deps)).toBe(0);
    expect(json(h)).toMatchObject({ schema_version: 2, state: "done", result: UNMEASURED_RESULT });
  });

  // MUTATION: drop the `contract` spread from the run record in `start`
  // (src/reviewdetach.ts) — the run's driver does not know its caller reads
  // contract 1 and spends on a review that caller cannot be told, and this fails.
  it("a start keeps the contract it was named in the run's record, for the run's driver", async () => {
    const h = harness({ contract: 1 });
    expect(await runDetachedVerb("start", [], true, h.deps)).toBe(0);
    expect(json(h)).toMatchObject({ schema_version: 1, ok: true, run_id: "run1" });
    expect(runContract(join(h.deps.home, "runs", "run1"))).toBe(1);
    expect(runContract(join(h.deps.home, "runs", "no-such-run"))).toBeUndefined();
  });

  it("status restamps a stored result for a reader on contract 1 while its estimate is a number", async () => {
    const h = harness();
    await runDetachedVerb("start", [], true, h.deps);
    finish(h, "run1", 0, MEASURED_RESULT);
    expect(await runDetachedVerb("status", [], true, { ...h.deps, contract: 1 })).toBe(0);
    const j = json(h);
    expect(Object.keys(j)[0]).toBe("schema_version");
    expect(j).toMatchObject({
      schema_version: 1,
      state: "done",
      result: { ...MEASURED_RESULT, schema_version: 1 },
    });
    // and a result stored under version 1 by a run on contract 1 (a projection
    // of version 2) reads as version 2 for a reader on 2
    const old = harness();
    await runDetachedVerb("start", [], true, old.deps);
    finish(old, "run1", 0, { ...MEASURED_RESULT, schema_version: 1 });
    expect(await runDetachedVerb("status", [], true, { ...old.deps, contract: 2 })).toBe(0);
    expect(json(old)).toMatchObject({ schema_version: 2, result: { schema_version: 2 } });
  });

  // MUTATION: restamp every stored result in toReviewNative
  // (packages/pi-plugin/src/contract.ts) — an older qcr's result goes out as
  // version 2 with no model, tiers or price basis in its preview, and this fails.
  it("a result an older qcr stored under version 1 is refused for a version-2 reader, and read under contract 1", async () => {
    const h = harness();
    await runDetachedVerb("start", [], true, h.deps);
    const older = {
      schema_version: 1,
      ok: true,
      preview: { lenses: ["pass-a"], estimate_usd: 1.5, cap_usd: 3, key: "0123456789abcdef" },
      findings: { P1: [{ title: "x" }] },
    };
    finish(h, "run1", 0, older);
    for (const contract of [undefined, 2]) {
      h.lines.length = 0;
      const deps = contract === undefined ? h.deps : { ...h.deps, contract };
      expect(await runDetachedVerb("status", [], true, deps)).toBe(1);
      const j = json(h);
      expect(j).toMatchObject({ schema_version: 2, ok: false, run_id: "run1", state: "done" });
      expect(j.errors[0]).toMatch(/older qcr in review schema 1.*`qcr --schema 1`/);
      expect(j).not.toHaveProperty("result");
    }
    h.lines.length = 0;
    expect(await runDetachedVerb("status", [], true, { ...h.deps, contract: 1 })).toBe(0);
    expect(json(h)).toMatchObject({ schema_version: 1, state: "done", result: older });
  });

  // MUTATION: return the v1 projection for an unmeasured preview (print
  // `withSchemaVersion(1, data)` from runDetachedVerb's emit) — a null
  // estimate reaches a contract-1 reader, and this fails.
  it("a result with no estimate is never printed for contract 1: the status says why, and fails", async () => {
    const h = harness();
    await runDetachedVerb("start", [], true, h.deps);
    finish(h, "run1", 0, UNMEASURED_RESULT);
    expect(await runDetachedVerb("status", [], true, { ...h.deps, contract: 1 })).toBe(1);
    const j = json(h);
    expect(j).toMatchObject({ schema_version: 1, ok: false, run_id: "run1", state: "done" });
    expect(j.errors).toEqual([
      "this review would run on b/o, which has no measured price, and contract 1 cannot say so. " +
        "Update the QuickReview skills (qcr plugin install).",
    ]);
    expect(j).not.toHaveProperty("result");
    expect(JSON.stringify(j)).not.toMatch(/estimate_usd/);
  });
});

describe("status: live lens activity", () => {
  /** A finished pass, as the runner returns it. */
  const ran = (id: string, agent: string, exitCode: number, activity: LensActivity): LensRun => ({
    text: exitCode === 0 ? "No findings." : "",
    activity,
    result: {
      id,
      agent,
      model: "faux/m",
      usage: { input: 0, output: 0, cacheRead: 0, cost: 0 },
      messages: [],
      exitCode,
      ...(exitCode === 0 ? {} : { stopReason: "error", errorMessage: "provider failed" }),
    },
  });

  it("carries each running lens's tool, its file and a growing count; a finished lens keeps its count, a failed one reads failed", async () => {
    const h = harness();
    await runDetachedVerb("start", [], true, h.deps);
    // The run's round log, written as the core writes it: the main session's
    // events, the real lens tool's progress updates among them.
    const root = join(h.deps.home, "runs", "run1", "work", "review");
    const sink = createLiveWriter({
      dir: liveRoundDir(root, "review-feature", 1),
      now: () => h.clock.t,
      coalesceMs: 60_000,
    }).main({ key: "review-feature", round: 1, pr: 0, session: "review-feature" });
    const passes: Array<{ request: LensRequest; finish: (run: LensRun) => void }> = [];
    const runner: WaveRunner = {
      run: (request) => new Promise((finish) => passes.push({ request, finish })),
    };
    // Every change told at once (the tool's own pace is ACTIVITY_UPDATE_MS).
    const [lens] = lensToolDefinitions({
      runner,
      wave: new LensWave(),
      env: {},
      activityUpdateMs: 0,
    });
    const args = {
      tasks: [
        { agent: "pass-security--deep", task: "a" },
        { agent: "pass-tests--deep", task: "b" },
      ],
    };
    const call = { toolCallId: "c1", toolName: "lens", args };
    sink.feed({ type: "agent_start" });
    sink.feed({ type: "tool_execution_start", ...call });
    const done = lens!.execute("c1", args, undefined, (partialResult: unknown) =>
      sink.feed({ type: "tool_execution_update", ...call, partialResult }),
    );
    await waitFor(() => passes.length === 2, "both passes to start");
    const schema = JSON.parse(
      readFileSync(join(import.meta.dirname, "..", "schemas", "review-result.v2.json"), "utf8"),
    ) as Record<string, unknown>;
    const lenses = async (): Promise<Array<Record<string, unknown>>> => {
      sink.flush();
      h.lines.length = 0;
      expect(await runDetachedVerb("status", [], true, h.deps)).toBe(0);
      // the payload a plugin reads, as its schema describes it
      expect(validate(schema, json(h))).toEqual([]);
      return json(h).progress.live.agents;
    };
    const [security, tests] = passes as [(typeof passes)[0], (typeof passes)[0]];

    // The security lens is reading a file; the tests lens has done nothing yet.
    security.request.onActivity!({
      durationMs: 5_000,
      toolCount: 3,
      tool: "read",
      args: "src/x.ts",
      target: "src/x.ts",
      toolRunning: true,
    });
    expect(await lenses()).toEqual([
      {
        agent: "pass-security--deep",
        status: "running",
        duration_ms: 5_000,
        tool_count: 3,
        current_tool: "read: src/x.ts",
        current_target: "src/x.ts",
        line: "security · read src/x.ts · 3 tools · 0:05",
      },
      {
        agent: "pass-tests--deep",
        status: "running",
        duration_ms: 0,
        tool_count: 0,
        line: "tests · starting · 0:00",
      },
    ]);

    // Seven seconds on: the count grows, the tool and its path move on, and a
    // running lens's time counts from its start between its own updates.
    h.clock.t += 7_000;
    security.request.onActivity!({
      durationMs: 6_000,
      toolCount: 4,
      tool: "grep",
      args: "TODO",
      target: "src",
      toolRunning: true,
    });
    tests.request.onActivity!({
      durationMs: 6_500,
      toolCount: 1,
      tool: "bash",
      args: "git diff",
      toolRunning: true,
    });
    const later = await lenses();
    expect(later[0]).toMatchObject({
      status: "running",
      tool_count: 4,
      current_tool: "grep: TODO",
      current_target: "src",
      duration_ms: 7_000,
    });
    // a tool with no path names none
    expect(later[1]).toMatchObject({
      status: "running",
      tool_count: 1,
      current_tool: "bash: git diff",
    });
    expect(later[1]).not.toHaveProperty("current_target");
    // the human status names each running lens and what it is doing
    h.lines.length = 0;
    await runDetachedVerb("status", [], false, h.deps);
    expect(h.lines.join("\n")).toMatch(/^ {2}security · grep src · 4 tools · 0:07$/m);
    expect(h.lines.join("\n")).toMatch(/^ {2}tests · bash · 1 tool · 0:07$/m);

    // One lens finishes, the other fails: their final counts and outcomes stay.
    security.finish(
      ran("r-sec", "pass-security--deep", 0, {
        durationMs: 9_000,
        toolCount: 5,
        toolRunning: false,
      }),
    );
    tests.finish(
      ran("r-tst", "pass-tests--deep", 1, {
        durationMs: 8_000,
        toolCount: 2,
        toolRunning: false,
      }),
    );
    const result = await done;
    sink.feed({ type: "tool_execution_end", ...call, result, isError: false });
    const ended = await lenses();
    expect(ended[0]).toMatchObject({ status: "completed", tool_count: 5, duration_ms: 9_000 });
    expect(ended[0]).not.toHaveProperty("current_target");
    expect(ended[0]!["line"]).toBe("security · done · 5 tools · 0:09");
    expect(ended[1]).toMatchObject({ status: "failed", tool_count: 2, duration_ms: 8_000 });
    expect(ended[1]!["line"]).toBe("tests · failed · 2 tools · 0:08");
  });
});

describe("stop", () => {
  it("cancels a running review: kills its group, frees the target (exit 0)", async () => {
    const h = harness();
    await runDetachedVerb("start", [], true, h.deps);
    expect(await runDetachedVerb("stop", [], true, h.deps)).toBe(0);
    expect(h.killed).toEqual([{ pid: 4001, sig: "SIGTERM" }]);
    await runDetachedVerb("status", [], true, h.deps);
    expect(json(h).state).toBe("stopped");
    expect(await runDetachedVerb("start", [], true, h.deps)).toBe(0);
  });

  it("is refused (1) when nothing is running, and usage (2) on a stray flag", async () => {
    const h = harness();
    expect(await runDetachedVerb("stop", [], true, h.deps)).toBe(1);
    await runDetachedVerb("start", [], true, h.deps);
    finish(h, "run1", 0, { ok: true });
    expect(await runDetachedVerb("stop", [], true, h.deps)).toBe(1);
    expect(await runDetachedVerb("stop", ["--wait"], true, h.deps)).toBe(2);
  });
});

describe("a pid the system reused", () => {
  /** A `ps` first on PATH that prints `text`, as the shell reads it. */
  function fakePs(text: string): void {
    const bin = mkdtempSync(join(tmp, "ps-bin-"));
    writeFileSync(join(bin, "ps"), `#!/bin/sh\necho ${text}\n`, { mode: 0o755 });
    vi.stubEnv("PATH", `${bin}:${process.env["PATH"]}`);
  }

  // Two releases can look at one home: a terminal still has the older one open.
  // MUTATION: record the new text as `pid_start`: a released qcr, which compares the two
  // texts letter for letter, calls every living review of this one dead.
  it("is recorded as a released qcr reads it, and beside that as this one does", () => {
    // MUTATION: ask for `ps` in releasedStart as processStart does.
    fakePs('"$LC_ALL $TZ"');
    vi.stubEnv("LC_ALL", "pl_PL.UTF-8");
    vi.stubEnv("TZ", "Asia/Tokyo");
    try {
      const start = processStart(process.pid, "darwin")!;
      expect(start).toBe("C UTC UTC");
      const fields = startFields(process.pid, start);
      expect(fields).toEqual({ pid_start: "pl_PL.UTF-8 Asia/Tokyo", pid_start_utc: start });
      expect(startedAs(fields)).toBe(start);
      expect(startFields(process.pid, start, () => null)).toEqual({
        pid_start: start,
        pid_start_utc: start,
      });
    } finally {
      vi.unstubAllEnvs();
    }
    // Linux tells it as a number, which is the same for everybody.
    expect(startFields(1, "12345")).toEqual({ pid_start: "12345" });
    expect(startedAs({ pid_start: "12345" })).toBe("12345");
    const asked: (string | undefined)[] = [];
    const alive = (_pid: number, start?: string): boolean => asked.push(start) > 0;
    runIsAlive({ pid: 1, pid_start: "theirs", pid_start_utc: "ours" }, { alive });
    expect(asked).toEqual(["ours"]);
  });

  // MUTATION: drop `run.pid_start` from runIsAlive's alive call — the process
  // now holding the dead driver's pid reads as the driver, status says
  // running, stop signals that process's group, and this fails.
  it("is not the run's driver: status reads the run failed, stop refuses and signals nothing", async () => {
    // pid → when that process started, as the system would say
    const procs = new Map<number, string>();
    const signalled: number[] = [];
    const h = harness({
      alive: (p, start) => procs.has(p) && (start === undefined || procs.get(p) === start),
      kill: (p) => void signalled.push(p),
      launch: () => {
        procs.set(4100, "started-then");
        return { ok: true, pid: 4100, start: "started-then" };
      },
    });
    expect(await runDetachedVerb("start", [], true, h.deps)).toBe(0);
    expect(await runDetachedVerb("status", [], true, h.deps)).toBe(0);
    expect(json(h).state).toBe("running");
    // the driver dies without a word, and its pid goes to a later process
    procs.set(4100, "started-later");
    expect(await runDetachedVerb("status", [], true, h.deps)).toBe(1);
    expect(json(h).state).toBe("failed");
    expect(await runDetachedVerb("stop", [], true, h.deps)).toBe(1);
    expect(json(h).errors[0]).toMatch(/not running \(failed\)/);
    expect(signalled).toEqual([]);
    // and the target is free for a new review
    expect(await runDetachedVerb("start", [], true, h.deps)).toBe(0);
  });

  it("a run with no recorded start (an older record) stands on its pid alone", async () => {
    const h = harness();
    await runDetachedVerb("start", [], true, h.deps);
    expect(await runDetachedVerb("status", [], true, h.deps)).toBe(0);
    expect(json(h).state).toBe("running");
  });

  // MUTATION: return null from processStart, or drop the `start` comparison in
  // processAlive — this process with another start reads as alive, and this fails.
  it("processAlive tells this process from one with its pid that started at another time", () => {
    const start = processStart(process.pid);
    expect(start).not.toBeNull();
    expect(processStart(process.pid)).toBe(start);
    expect(processAlive(process.pid)).toBe(true);
    expect(processAlive(process.pid, start!)).toBe(true);
    expect(processAlive(process.pid, `${start}-other`)).toBe(false);
    expect(processStart(2 ** 22 + 7)).toBeNull();
    expect(processAlive(2 ** 22 + 7)).toBe(false);
  });

  // Elsewhere than on Linux `ps` tells it, in the language and time zone of whoever asks:
  // a terminal and an app started without either must read one text of one process, or
  // the second takes the first one's review for dead and clears it away.
  // MUTATION: leave LC_ALL or TZ out of the `env` of `ps` in processStart: this fails.
  it("asks `ps` in one language and one time zone, whatever the caller's are", () => {
    expect(processStart(process.pid, "darwin")).toMatch(/\d\d:\d\d:\d\d/);
    fakePs('"$LC_ALL $TZ"');
    vi.stubEnv("LC_ALL", "pl_PL.UTF-8");
    vi.stubEnv("TZ", "Asia/Tokyo");
    try {
      // as `ps` printed it, and that it is in UTC
      expect(processStart(process.pid, "darwin")).toBe("C UTC UTC");
    } finally {
      vi.unstubAllEnvs();
    }
  });

  // A review may be going while qcr is updated, and its record then has the text `ps` gave
  // the older release, in the language and zone of the terminal it was started from.
  // MUTATION: compare the two texts alone in processAlive: status calls the living review
  // failed, stop refuses it, a second one is paid for beside it, and this fails.
  it("knows a living process by the start an older release recorded on macOS", () => {
    fakePs('"Thu Dec 24 14:25:16 2026"');
    try {
      const alive = (start: string): boolean => processAlive(process.pid, start, "darwin");
      expect(alive(processStart(process.pid, "darwin")!)).toBe(true);
      for (const older of [
        "Thu Dec 24 14:25:16 2026",
        "Do. 24 Dez. 15:25:16 2026",
        "czw. 24 gru 15.25.16 2026",
        "Thu 24 Dec 19:55:16 2026",
        "Fri Dec 25 03:10:16 2026",
        // its time cannot be read, which proves nothing
        "2026年12月24日 15時25分16秒",
      ])
        expect(alive(older), older).toBe(true);
      // A later process with the same pid is told from it by the minute within the quarter
      // hour and the second: nearly always, and in a record of this release always.
      for (const other of [
        "Thu Dec 24 14:25:17 2026",
        "Thu Dec 24 14:26:16 2026",
        "Thu Dec 24 14:40:16 2026 UTC",
      ])
        expect(alive(other), other).toBe(false);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("reads the start time of a /proc stat line, whatever its command name holds", () => {
    const rest = "S 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 987654 19 20";
    expect(startFromProcStat(`42 (node) ${rest}`)).toBe("987654");
    expect(startFromProcStat(`42 (a) b (c) ) ${rest}\n`)).toBe("987654");
    expect(startFromProcStat("42 (node S 1")).toBeNull();
    expect(startFromProcStat("garbage")).toBeNull();
  });
});

describe("the real child", () => {
  it("a launched node process outlives the call that started it, and status --wait returns its findings", async () => {
    const home = join(tmp, "real");
    const stub = join(tmp, "stub.mjs");
    const release = join(tmp, "real-release"); // the child works until the test lets it finish
    const dist = join(process.cwd(), "dist", "src", "reviewdetach.js");
    writeFileSync(
      stub,
      `import { runDetachedChild } from ${JSON.stringify(dist)};
await runDetachedChild({ dir: process.argv[2], key: process.argv[3], run: async (out) => {
  while (!(await import("node:fs")).existsSync(${JSON.stringify(release)})) await new Promise((r) => setTimeout(r, 20));
  out(JSON.stringify({ ok: true, findings: { high: [{ title: "from the child" }] } }));
  return 0;
} });
`,
    );
    const lines: string[] = [];
    const deps: DetachDeps = {
      home,
      out: (l) => lines.push(l),
      now: Date.now,
      sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
      newId: () => "real1",
      alive: (p) => {
        try {
          process.kill(p, 0);
          return true;
        } catch {
          return false;
        }
      },
      kill: (p, s) => process.kill(-p, s),
      identify: () => ({ ok: true, key: "branch:o/r@x", label: "x" }),
      launch: (l) =>
        launchDetached({
          command: process.execPath,
          args: [stub, l.dir, l.key],
          dir: l.dir,
          env: process.env,
        }),
    };
    // start returns while the child is still working: it did not wait for it
    expect(await runDetachedVerb("start", [], true, deps)).toBe(0);
    // the run knows its driver by pid and by when that process started
    const run = JSON.parse(readFileSync(join(home, "runs", "real1", "run.json"), "utf8"));
    expect(startedAs(run)).toBe(processStart(run.pid));
    expect(await runDetachedVerb("status", [], true, deps)).toBe(0);
    expect(JSON.parse(lines[lines.length - 1]!).state).toBe("running");
    writeFileSync(release, "");
    expect(await runDetachedVerb("status", ["--wait", "--timeout", "20"], true, deps)).toBe(0);
    const j = JSON.parse(lines[lines.length - 1]!);
    expect(j.state).toBe("done");
    expect(j.result.findings.high[0].title).toBe("from the child");
  });
});

describe("identifyTarget", () => {
  it("keys a branch and the uncommitted tree apart, and a PR by repo and number", () => {
    const repo = join(tmp, "repo");
    mkdirSync(repo);
    const g = (...a: string[]): void => {
      execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@e.x", ...a], { cwd: repo });
    };
    g("init", "-q", "-b", "main");
    writeFileSync(join(repo, "a"), "1\n");
    g("add", "-A");
    g("commit", "-q", "-m", "base");
    g("checkout", "-q", "-b", "feature");
    writeFileSync(join(repo, "a"), "2\n");
    g("commit", "-q", "-am", "change");
    writeFileSync(join(repo, "a"), "3\n");
    const b = identifyTarget([], repo);
    const u = identifyTarget(["--uncommitted"], repo);
    const p = identifyTarget(["12", "--repo", "o/r"], repo);
    expect(b.ok && u.ok && p.ok).toBe(true);
    if (b.ok && u.ok && p.ok) {
      expect(new Set([b.key, u.key, p.key]).size).toBe(3);
      expect(p.key).toBe("pr:o/r#12");
      expect(identifyTarget([], repo)).toEqual(b);
    }
    expect(identifyTarget([], tmp).ok).toBe(false);
    // MUTATION: drop `--model` from the flags whose value identifyTarget
    // skips — a model named `5` is read as pull request 5 and this fails.
    expect(identifyTarget(["--model", "5"], repo)).toEqual(b);
    expect(identifyTarget(["12", "--repo", "o/r", "--model", "7"], repo)).toEqual(p);
    expect(DETACHED_USAGE).toContain("[--model PROVIDER/MODEL]");
    // MUTATION: drop `--profile` from the same list — a profile named `5` is
    // read as pull request 5 and this fails.
    expect(identifyTarget(["--profile", "5"], repo)).toEqual(b);
    // MUTATION: drop `[--profile NAME]` from DETACHED_USAGE — this fails.
    expect(DETACHED_USAGE).toContain("[--state-machines] [--profile NAME]");
  });

  // The key is the review's own resolution (`confirmLocked`), so a target the start
  // reads another way than the run does is refused as one that moved.
  // MUTATION: leave `head` out of the resolveBranch call in identifyTarget: the named
  // branch is claimed as the one checked out, and this fails.
  it("a named branch is claimed as itself, and a branch with its uncommitted changes as that branch", () => {
    const repo = join(tmp, "repo-named");
    mkdirSync(repo);
    const g = (...a: string[]): void => {
      execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@e.x", ...a], { cwd: repo });
    };
    g("init", "-q", "-b", "main");
    writeFileSync(join(repo, "a"), "1\n");
    g("add", "-A");
    g("commit", "-q", "-m", "base");
    for (const branch of ["feature", "other"]) {
      g("checkout", "-q", "-b", branch, "main");
      writeFileSync(join(repo, "a"), `${branch}\n`);
      g("commit", "-q", "-am", branch);
    }
    const here = identifyTarget([], repo);
    const named = identifyTarget(["--branch", "feature"], repo);
    expect(here.ok && named.ok).toBe(true);
    if (!here.ok || !named.ok) return;
    expect(here.label).toMatch(/^other against /);
    expect(named.label).toMatch(/^feature against /);
    expect(named.key).not.toBe(here.key);
    expect(identifyTarget(["--branch", "other"], repo)).toEqual(here);
    writeFileSync(join(repo, "a"), "not committed\n");
    const both = identifyTarget(["--with-uncommitted"], repo);
    // The same branch under review twice at once would be two reviews of one thing.
    expect(both).toEqual({
      ok: true,
      key: here.key,
      label: `${here.label}, with its uncommitted changes`,
    });
    const none = identifyTarget(["--branch", "nobodys"], repo);
    expect(none.ok).toBe(false);
  });
});

describe("identifyTarget for a PR", () => {
  // GitHub names one repository in any case, and the PR target's own check
  // (packages/pi-plugin/src/prtarget.ts parsePrTarget) compares the spellings
  // so. MUTATION: key a PR by its repository as spelled (drop the
  // toLowerCase from the PR key in reviewdetach.ts) — two spellings of one PR
  // are two claims, a second review of it starts, and this fails.
  it("keys a PR by its repository in any case, so a second spelling of a running PR is refused", async () => {
    const dir = join(tmp, "prcase");
    mkdirSync(dir);
    const a = identifyTarget(["5", "--repo", "Owner/Repo"], dir);
    const b = identifyTarget(["https://github.com/owner/repo/pull/5", "--repo", "OWNER/REPO"], dir);
    expect(a.ok && b.ok).toBe(true);
    if (a.ok && b.ok) {
      expect(a.key).toBe(b.key);
      // the label keeps the spelling the person gave
      expect(a.label).toBe("PR Owner/Repo#5");
    }
    const h = harness({ identify: (rest) => identifyTarget(rest, dir) });
    expect(await runDetachedVerb("start", ["5", "--repo", "Owner/Repo"], true, h.deps)).toBe(0);
    expect(
      await runDetachedVerb(
        "start",
        ["https://github.com/owner/repo/pull/5", "--repo", "owner/repo"],
        true,
        h.deps,
      ),
    ).toBe(1);
    expect(json(h).errors[0]).toMatch(/already running.*run1/);
    expect(h.launched).toHaveLength(1);
  });
});

describe("the driver's check of its target", () => {
  // The start locks the target its arguments name; the driver reads them again
  // later, and the review hands its own resolution to `confirmLocked`. The two
  // keys must be one function of one resolution, or a target that never moved
  // is refused. MUTATION: hash the diff file's raw bytes in identifyTarget
  // again, or key a branch there by hand — a diff or branch that did not move
  // reads as moved, and this fails.
  it("the start's key is the key of the target as the review resolves it", () => {
    const dir = join(tmp, "keyed");
    mkdirSync(dir);
    const text = "one\n\u00e9\n";
    writeFileSync(join(dir, "a.patch"), text);
    const d = identifyTarget(["--diff", "a.patch"], dir);
    expect(d.ok && d.key).toBe(targetKey({ kind: "diff", text }));
    const p = identifyTarget(["12", "--repo", "Owner/R"], dir);
    expect(p.ok && p.key).toBe(targetKey({ kind: "pr", repo: "owner/r", number: 12 }));
    expect(targetKey({ kind: "branch", repo: "o/r", branch: "feature" })).toBe(
      "branch:o/r@feature",
    );
    expect(targetKey({ kind: "uncommitted", repo: "o/r", branch: "main" })).toBe(
      "uncommitted:o/r@main",
    );
  });

  // MUTATION: make confirmLocked accept any target — a driver whose branch was
  // switched after the start reviews the other branch under this claim, and
  // this fails.
  it("refuses a target that moved after the start, and lets the locked one run", () => {
    const confirm = confirmLocked("branch:o/r@feature");
    expect(confirm({ kind: "branch", repo: "o/r", branch: "feature" })).toBeNull();
    expect(confirm({ kind: "branch", repo: "o/r", branch: "other" })).toBe(
      "the target changed after this review was started: it was branch:o/r@feature, " +
        "its arguments now name branch:o/r@other; start it again to review that",
    );
    expect(confirm({ kind: "uncommitted", repo: "o/r", branch: "feature" })).not.toBeNull();
    const diff = confirmLocked(targetKey({ kind: "diff", text: "one\n" }));
    expect(diff({ kind: "diff", text: "one\n" })).toBeNull();
    expect(diff({ kind: "diff", text: "two\n" })).toMatch(/^the diff changed after/);
    // a PR in another spelling is the same PR
    expect(
      confirmLocked("pr:owner/repo#5")({ kind: "pr", repo: "Owner/Repo", number: 5 }),
    ).toBeNull();
  });
});

describe("identifyTarget for a diff", () => {
  it("keys a diff file by its content, needs no repository, and refuses a piped one", () => {
    const dir = join(tmp, "difftarget");
    mkdirSync(dir);
    writeFileSync(join(dir, "a.patch"), "one\n");
    writeFileSync(join(dir, "b.patch"), "two\n");
    const a = identifyTarget(["--diff", "a.patch"], dir);
    const b = identifyTarget(["--diff", "b.patch"], dir);
    expect(a.ok && b.ok).toBe(true);
    if (a.ok && b.ok) {
      expect(a.key).toMatch(/^diff:[0-9a-f]{40}$/);
      expect(a.key).not.toBe(b.key);
    }
    const piped = identifyTarget(["--diff", "-"], dir);
    expect(piped.ok).toBe(false);
    expect(!piped.ok && piped.error).toMatch(/foreground/);
    expect(identifyTarget(["--diff", "missing.patch"], dir).ok).toBe(false);
  });
});

describe("runIsAlive", () => {
  it("calls a run with neither pid nor container dead once its start grace has passed", () => {
    const deps = { alive: () => false, liveContainers: () => null, now: () => 100_000 };
    const run = { pid: null, started_at: 100_000 - CONTAINER_START_GRACE_MS + 1 };
    expect(runIsAlive(run, deps)).toBe(true);
    expect(runIsAlive({ ...run, started_at: 100_000 - CONTAINER_START_GRACE_MS }, deps)).toBe(
      false,
    );
  });
});

describe("runDetachedChild", () => {
  it("leaves a target lock that a newer run now holds", async () => {
    const home = join(tmp, "child2");
    const dir = join(home, "runs", "old");
    mkdirSync(dir, { recursive: true });
    const key = "k2";
    seedClaim(home, key, "new");
    await runDetachedChild({ dir, key, run: async () => 0 });
    expect(claimHolders(home, key)).toEqual(["new"]);
    seedClaim(home, key, "old");
    await runDetachedChild({ dir, key, run: async () => 0 });
    expect(claimHolders(home, key)).toEqual([]);
    expect(readdirSync(join(home, "locks"))).toEqual([]);
  });

  it("records exit code 1 and the error when the run throws", async () => {
    const dir = join(tmp, "child", "runs", "c1");
    mkdirSync(dir, { recursive: true });
    await runDetachedChild({
      dir,
      key: "k",
      run: async () => {
        throw new Error("boom");
      },
    });
    expect(JSON.parse(readFileSync(join(dir, "exit.json"), "utf8")).code).toBe(1);
    expect(readFileSync(join(dir, "output.jsonl"), "utf8")).toContain("boom");
  });

  // With `--to terminal` the review's text comes before its JSON, and the text quotes code.
  // MUTATION: look for a line with `ok: true` anywhere in the output in reviewdetach.ts
  // `lastPrinted`: a review that failed is done by the word of the code it read.
  it("a line the reviewed code wrote is never the result", async () => {
    const h = harness();
    await runDetachedVerb("start", [], true, h.deps);
    const dir = join(h.deps.home, "runs", "run1");
    await runDetachedChild({
      dir,
      key: "k",
      run: async (out) => {
        out('The review is partial. The code prints:\n{"ok":true}');
        out(JSON.stringify({ ok: false, partial: true }));
        throw new Error("boom");
      },
    });
    expect(await runDetachedVerb("status", [], true, h.deps)).toBe(1);
    expect(json(h)).toMatchObject({ state: "failed", exit_code: 1 });
    expect(json(h).result.errors[0]).toMatch(/boom/);
  });

  it("keeps a heartbeat file while the run lasts, for the watchdog to read", async () => {
    const dir = join(tmp, "child", "runs", "c2");
    mkdirSync(dir, { recursive: true });
    let during: unknown = null;
    await runDetachedChild({
      dir,
      key: "k",
      run: async () => {
        during = JSON.parse(readFileSync(join(dir, "heartbeat.json"), "utf8"));
        return 0;
      },
    });
    expect(during).toMatchObject({ seq: 1, pid: process.pid, deadline_at: null, pgids: [] });
  });

  it("writes a beat the moment a turn's deadline is tracked, so a loop that freezes at once still leaves it", async () => {
    const { trackDeadline } = await import("@quickchatai/pi-quickreview/src/heartbeat.js");
    const dir = join(tmp, "child", "runs", "c3");
    mkdirSync(dir, { recursive: true });
    let during: { seq: number; deadline_at: number | null } | null = null;
    await runDetachedChild({
      dir,
      key: "k",
      run: async () => {
        const read = () => JSON.parse(readFileSync(join(dir, "heartbeat.json"), "utf8"));
        const release = trackDeadline(4_242_424);
        during = read();
        release();
        return 0;
      },
    });
    expect(during).toMatchObject({ seq: 2, deadline_at: 4_242_424 });
  });

  it("rewrites the beat when a deadline is released, so a shorter turn's deadline shows at once", async () => {
    const { trackDeadline } = await import("@quickchatai/pi-quickreview/src/heartbeat.js");
    const dir = join(tmp, "child", "runs", "c4");
    mkdirSync(dir, { recursive: true });
    let after: { deadline_at: number | null } | null = null;
    await runDetachedChild({
      dir,
      key: "k",
      run: async () => {
        const read = () => JSON.parse(readFileSync(join(dir, "heartbeat.json"), "utf8"));
        const releaseLong = trackDeadline(9_000_000);
        trackDeadline(1_000_000);
        releaseLong();
        after = read();
        return 0;
      },
    });
    expect(after).toMatchObject({ deadline_at: 1_000_000 });
  });
});

describe("driverSignals", () => {
  it("the first signal stops the sessions then exits 130; a second exits at once", async () => {
    const calls: string[] = [];
    const onSignal = driverSignals({
      exit: (code) => calls.push(`exit ${code}`),
      stopSessions: async () => void calls.push("stop"),
    });
    onSignal();
    expect(calls).toEqual(["stop"]);
    await new Promise((r) => setTimeout(r, 10));
    expect(calls).toEqual(["stop", "exit 130"]);
    onSignal();
    expect(calls).toEqual(["stop", "exit 130", "exit 130"]);
  });

  it("runDetachedChild listens for SIGINT and SIGTERM while the run lasts, then lets go", async () => {
    const dir = join(tmp, "sig", "runs", "s1");
    mkdirSync(dir, { recursive: true });
    const on: string[] = [];
    const off: string[] = [];
    await runDetachedChild({
      dir,
      key: "k",
      run: async () => {
        expect(on).toEqual(["SIGINT", "SIGTERM"]);
        return 0;
      },
      proc: {
        on: ((sig: string) => on.push(sig)) as never,
        off: ((sig: string) => off.push(sig)) as never,
        exit: (() => undefined) as never,
      },
    });
    expect(off).toEqual(["SIGINT", "SIGTERM"]);
  });
});

describe("driverSignals on the SDK runtime", () => {
  const flush = (): Promise<void> => new Promise((r) => setTimeout(r, 0));

  it("the first signal aborts, then disposes, then exits 130", async () => {
    const calls: string[] = [];
    const onSignal = driverSignals({
      exit: (code) => calls.push(`exit ${code}`),
      stopSessions: async () => {
        calls.push("abort");
        await flush();
        calls.push("dispose");
      },
    });
    onSignal();
    expect(calls).toEqual(["abort"]);
    await new Promise((r) => setTimeout(r, 20));
    expect(calls).toEqual(["abort", "dispose", "exit 130"]);
  });

  it("exits 130 even when the stop throws, and a second signal exits at once, mid-stop", async () => {
    const calls: string[] = [];
    const never = new Promise<void>(() => {});
    const wedged = driverSignals({
      exit: (code) => calls.push(`exit ${code}`),
      stopSessions: () => never,
    });
    wedged();
    await flush();
    expect(calls).toEqual([]);
    wedged();
    expect(calls).toEqual(["exit 130"]);

    const calls2: string[] = [];
    const throwing = driverSignals({
      exit: (code) => calls2.push(`exit ${code}`),
      stopSessions: () => Promise.reject(new Error("boom")),
    });
    throwing();
    await new Promise((r) => setTimeout(r, 10));
    expect(calls2).toEqual(["exit 130"]);
  });
});

describe("a detached review on the SDK runtime", () => {
  const alive = (p: number): boolean => {
    try {
      process.kill(p, 0);
      return true;
    } catch {
      return false;
    }
  };
  const until = async (cond: () => boolean, ms = 10_000): Promise<boolean> => {
    for (let i = 0; i < ms / 50 && !cond(); i++) await new Promise((r) => setTimeout(r, 50));
    return cond();
  };
  const readNum = (file: string): number | null => {
    try {
      const n = Number(readFileSync(file, "utf8").trim());
      return Number.isFinite(n) && n > 0 ? n : null;
    } catch {
      return null;
    }
  };
  /** Real deps over a stub driver in `mode`; the registry is `name`'s. */
  async function rig(name: string, mode: SdkStubMode) {
    const home = join(tmp, name);
    mkdirSync(home, { recursive: true });
    const stub = writeSdkDriverStub(home);
    const lines: string[] = [];
    let pid = 0;
    const deps: DetachDeps = {
      home,
      out: (l) => lines.push(l),
      now: Date.now,
      sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
      newId: () => name,
      alive,
      kill: (p, s) => process.kill(-p, s),
      identify: () => ({ ok: true, key: `branch:o/r@${name}`, label: name }),
      launch: (l) => {
        const r = launchDetached({
          command: process.execPath,
          args: [stub, ...sdkStubArgs(l, mode, process.cwd())],
          dir: l.dir,
          env: process.env,
        });
        if (r.ok) pid = r.pid;
        return r;
      },
    };
    const dir = join(home, "runs", name);
    return { deps, dir, pid: () => pid, lines };
  }

  it("stop aborts the session mid-turn, disposes it and exits 130: no driver, no bash child, no lock left; status says stopped", async () => {
    const r = await rig("sdk-stop", "hang");
    expect(await runDetachedVerb("start", [], true, r.deps)).toBe(0);
    const driver = r.pid();
    expect(await until(() => readNum(join(r.dir, "bash-pid")) !== null)).toBe(true);
    const bash = readNum(join(r.dir, "bash-pid"))!;
    expect(alive(driver) && alive(bash)).toBe(true);

    expect(await runDetachedVerb("stop", [], true, r.deps)).toBe(0);
    expect(await until(() => !alive(driver) && !alive(bash))).toBe(true);
    expect(readFileSync(join(r.dir, "exit-code"), "utf8")).toBe("130");

    // the run is stopped, its target is free again
    r.lines.length = 0;
    expect(await runDetachedVerb("status", [], true, r.deps)).toBe(1);
    expect(JSON.parse(r.lines[0]!)).toMatchObject({ state: "stopped", run_id: "sdk-stop" });
    expect(readdirSync(join(r.deps.home, "locks"))).toEqual([]);
  }, 30_000);

  it("a run that ends on its own leaves no handle: the process exits by itself, with its result recorded", async () => {
    const r = await rig("sdk-ok", "ok");
    expect(await runDetachedVerb("start", [], true, r.deps)).toBe(0);
    const driver = r.pid();
    expect(await until(() => !alive(driver), 20_000)).toBe(true);
    expect(readFileSync(join(r.dir, "exit-code"), "utf8")).toBe("0");
    expect(JSON.parse(readFileSync(join(r.dir, "exit.json"), "utf8"))).toEqual({
      code: 0,
      at: expect.any(Number),
    });
    expect(readdirSync(join(r.deps.home, "locks"))).toEqual([]);
  }, 30_000);
});
