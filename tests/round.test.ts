// The review round (packages/pi-plugin/src/engine/round.ts runRound) on both runtimes: the process
// runtime over a fake `pi` shell script, and the SDK runtime over pi-ai's faux
// provider (the real SDK, no network, no model). The same scenarios run on each:
// the round neither knows nor cares which hosts the session.
//
// What differs by construction is how the follow-up travels: the process
// runtime respawns pi with `--continue`, the SDK runtime sends a second turn on
// the live session. The tests that count sessions say so.
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync } from "node:fs";
import { rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { AuthExpiring } from "@quickchatai/pi-quickreview/src/engine/auth.js";
import {
  LIVE_MAIN_FILE,
  liveRoundDir,
  readLiveEvents,
} from "@quickchatai/pi-quickreview/src/live/events.js";
import { projectRoundProgress } from "@quickchatai/pi-quickreview/src/live/projection.js";
import { PiHost } from "@quickchatai/pi-quickreview/src/engine/pisdk.js";
import type { Runtime, RuntimeSession } from "@quickchatai/pi-quickreview/src/engine/port.js";
import { piCliRuntime } from "./helpers/pi-cli-runtime.js";
import {
  prepareRound,
  runRound,
  type RoundSpec,
} from "@quickchatai/pi-quickreview/src/engine/round.js";
import { roundSdkExtras } from "@quickchatai/pi-quickreview/src/engine/roundsdk.js";
import { sdkRuntime } from "@quickchatai/pi-quickreview/src/engine/sdkruntime.js";
import {
  EventCostMeter,
  eventsCost,
  isUnpricedUsage,
  scanRanUnpriced,
  spendText,
} from "@quickchatai/pi-quickreview/src/pricing.js";
import { pricedFaux } from "./helpers/priced-faux.js";
import {
  FILES,
  FIXTURE_CONFIG,
  OUTCOME,
  RECORD,
  TARGET,
  mkRoot,
  mkTree,
} from "./helpers/round-rig.js";
import { useOfflineGuard } from "./pi-canary/harness.js";

vi.stubEnv("QCR_CONFIG", FIXTURE_CONFIG);
const { benchConfig } = await import("../src/bench/runner.js");
const { ecosystemFor } = await import("@quickchatai/pi-quickreview/src/ecosystem.js");

useOfflineGuard();

const tmp = mkdtempSync(join(tmpdir(), "round-"));
afterAll(() => {
  rmSync(tmp, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

/** What the model does in one turn: the files it writes into the round's out dir
 * (name -> text), the price pi reports for the turn, and whether it then hangs
 * (a tool call that outlasts the test unless something stops it). */
interface Turn {
  write?: Record<string, string>;
  cost?: number;
  hang?: boolean;
  /** A line pi prints to stderr during the turn (a process runtime only). */
  stderr?: string;
  /** The provider fails the turn's message with this text. */
  errorMessage?: string;
}

interface Built {
  runtime: Runtime;
  /** Sessions the round asked the runtime for. */
  created: () => number;
  /** Turns the model was asked for, whatever hosted them. */
  turns: () => number;
  /** Frees what the runtime held. */
  close: () => void;
}

interface Harness {
  name: "proc" | "sdk";
  model: string;
  build(outDir: string, turns: Turn[]): Promise<Built>;
}

// ---- the process runtime over a fake pi ------------------------------------------

function fakePi(outDir: string, turns: Turn[], dir: string): Built {
  const calls = join(dir, "calls");
  const bin = join(dir, "pi");
  const branch = (t: Turn): string[] => [
    ...Object.entries(t.write ?? {}).map(
      ([f, text]) => `printf '%s' ${JSON.stringify(text)} > ${JSON.stringify(join(outDir, f))}`,
    ),
    ...(t.stderr ? [`echo ${JSON.stringify(t.stderr)} >&2`] : []),
    `echo '${JSON.stringify({
      type: "message_end",
      message: {
        role: "assistant",
        ...(t.errorMessage ? { stopReason: "error", errorMessage: t.errorMessage } : {}),
        usage: { input: 100, output: 10, cacheRead: 5, cost: { total: t.cost ?? 0.25 } },
      },
    })}'`,
    ...(t.hang ? ["sleep 60"] : []),
  ];
  writeFileSync(
    bin,
    [
      "#!/bin/sh",
      "cat > /dev/null",
      `echo "$*" >> ${JSON.stringify(calls)}`,
      'sd=""; prev=""; for a in "$@"; do [ "$prev" = "--session-dir" ] && sd="$a"; prev="$a"; done',
      'mkdir -p "$sd"; echo \'{"type":"session"}\' > "$sd/s.jsonl"',
      'case "$*" in',
      `  *--continue*) ${branch(turns[1] ?? turns[0]!).join("; ")} ;;`,
      `  *) ${branch(turns[0]!).join("; ")} ;;`,
      "esac",
      "",
    ].join("\n"),
  );
  chmodSync(bin, 0o755);
  const inner = piCliRuntime({ bin });
  let created = 0;
  return {
    runtime: {
      create: (s) => (created++, inner.create(s)),
      resume: (f, s) => inner.resume(f, s),
    },
    created: () => created,
    turns: () => (existsSync(calls) ? readFileSync(calls, "utf8").trim().split("\n").length : 0),
    close: () => {},
  };
}

const proc: Harness = {
  name: "proc",
  model: "openai-codex/gpt-6.1-sol",
  async build(outDir, turns) {
    const dir = join(tmp, `proc-${Math.random().toString(36).slice(2)}`);
    mkdirSync(dir);
    return fakePi(outDir, turns, dir);
  },
};

// ---- the SDK runtime over the faux provider --------------------------------------

const sdk: Harness = {
  name: "sdk",
  model: "faux/m",
  async build(outDir, turns) {
    let asked = 0;
    // Each message carries the price of the turn it belongs to.
    const faux = pricedFaux(
      () => turns[Math.min(Math.max(asked - 1, 0), turns.length - 1)]!.cost ?? 0.25,
      { provider: "faux", models: [{ id: "m" }] },
    );
    // One response per turn: the model writes its files, then answers (or, on a
    // hanging turn, asks for a tool call that outlasts the test).
    faux.appendResponses(
      turns.map((t) => async () => {
        asked++;
        for (const [f, text] of Object.entries(t.write ?? {})) {
          mkdirSync(dirname(join(outDir, f)), { recursive: true });
          writeFileSync(join(outDir, f), text);
        }
        return t.hang
          ? fauxAssistantMessage([fauxToolCall("bash", { command: "sleep 60" })], {
              stopReason: "toolUse",
            })
          : t.errorMessage
            ? fauxAssistantMessage("", { stopReason: "error", errorMessage: t.errorMessage })
            : fauxAssistantMessage("done");
      }),
    );
    const agentDir = join(tmp, `sdk-agent-${Math.random().toString(36).slice(2)}`);
    const host = await PiHost.create({
      agentDir,
      settings: { compaction: { enabled: false }, retry: { enabled: false } },
      configureModels: (r) => {
        r.registerNativeProvider(faux.provider);
      },
    });
    const inner = sdkRuntime(host, { extras: roundSdkExtras() });
    let created = 0;
    return {
      runtime: {
        create: (s) => (created++, inner.create(s)),
        resume: (f, s) => inner.resume(f, s),
      },
      created: () => created,
      turns: () => asked,
      close: () => host.dispose(),
    };
  },
};

// ---- the scenarios -----------------------------------------------------------------

let n = 0;
const built: Built[] = [];
afterEach(() => {
  for (const b of built.splice(0)) b.close();
});

async function run(
  h: Harness,
  turns: Turn[],
  over: Partial<RoundSpec> = {},
): Promise<{ result: Awaited<ReturnType<typeof runRound>>; outDir: string; b: Built }> {
  const id = `${h.name}-${n++}`;
  const outDir = join(tmp, `out-${id}`);
  const cfg = benchConfig("");
  cfg.models.model = h.model;
  const b = await h.build(outDir, turns);
  built.push(b);
  const result = await runRound(
    {
      root: mkRoot(tmp, `root-${id}`),
      agentDir: join(tmp, "agent"),
      tree: mkTree(tmp, `tree-${id}`),
      files: FILES,
      target: TARGET,
      outDir,
      cfg,
      ecosystem: ecosystemFor("none"),
      timeoutMs: 10 * 60_000,
      ...over,
    },
    b.runtime,
  );
  return { result, outDir, b };
}

const FULL = { "findings-record.json": RECORD, "outcome.json": OUTCOME };

describe.each([proc, sdk])("runRound on the $name runtime", (h) => {
  it("runs one session end to end and returns findings, the rendered review and the cost", async () => {
    const { result: r, outDir, b } = await run(h, [{ write: FULL, cost: 0.25 }]);
    expect(b.created()).toBe(1);
    expect(b.turns()).toBe(1);
    expect(r.continued).toBe(false);
    expect(r.error).toBeUndefined();
    expect(r.outcome).toMatchObject({ verdict: "REQUEST_CHANGES" });
    expect((r.findings as { findings: unknown[] }).findings).toHaveLength(1);
    expect(r.review).toBe(readFileSync(join(outDir, "review.md"), "utf8"));
    expect(r.costUsd).toBeCloseTo(0.25);
    expect(r.plannedLenses.length).toBeGreaterThan(0);
    // The round's own artifacts, and the stream and stages a scorer reads.
    for (const f of [
      "system-prompt.md",
      "round-order.md",
      "files.json",
      "pi-events.jsonl",
      "stages.json",
    ])
      expect(existsSync(join(outDir, f)), f).toBe(true);
  });

  // pi stamps a cost of exactly 0 on a call of a model it has no price for:
  // tokens at a cost of zero. That round's cost is unknown, never $0. (On the
  // process runtime, whose fake pi states the tokens of each message.)
  // MUTATION: take `priced.usd` whatever `priced.unpricedCalls` says in
  // settleRound - costUsd is 0 here and this fails.
  it.runIf(h.name === "proc")(
    "a round whose model pi has no price for has no cost: null, never $0",
    async () => {
      const { result: r, outDir } = await run(h, [{ write: FULL, cost: 0 }]);
      expect(r.error).toBeUndefined();
      expect(r.outcome).toMatchObject({ verdict: "REQUEST_CHANGES" });
      expect(r.costUsd).toBeNull();
      expect(eventsCost(outDir)).toEqual({ usd: 0, unpricedCalls: 1 });
    },
  );

  it("sends ONE follow-up on the same session when the findings record is missing", async () => {
    const { result: r, b } = await run(h, [
      { write: { "outcome.json": OUTCOME } },
      { write: { "findings-record.json": RECORD } },
    ]);
    expect(r.continued).toBe(true);
    expect(b.turns()).toBe(2);
    // One session for both turns on the SDK; a respawn is a second pi process
    // on the process runtime, but still ONE session object.
    expect(b.created()).toBe(1);
    expect((r.findings as { findings: unknown[] }).findings).toHaveLength(1);
    expect(typeof r.review).toBe("string");
  });

  it("never sends a second follow-up", async () => {
    const { result: r, b } = await run(h, [{}, {}, { write: FULL }]);
    expect(r.continued).toBe(true);
    expect(b.turns()).toBe(2);
    expect(r.outcome).toBeUndefined();
    expect(r.review).toBeNull();
  });

  it("stops hard once the session's spend reaches capUsd, with no follow-up", async () => {
    const t0 = Date.now();
    const { result: r, b } = await run(h, [{ cost: 5, hang: true }, { write: FULL }], {
      capUsd: 1,
    });
    expect(Date.now() - t0).toBeLessThan(60_000);
    expect(r.capped).toBe(true);
    expect(r.continued).toBe(false);
    expect(b.turns()).toBe(1);
    expect(r.costUsd).toBeGreaterThanOrEqual(5);
  }, 90_000);

  it("a run under capUsd is not capped", async () => {
    const { result: r } = await run(h, [{ write: FULL }], { capUsd: 1 });
    expect(r.capped).toBe(false);
  });

  it("leaves the main session's JSONL under the out dir for a reader to open", async () => {
    const { outDir } = await run(h, [{ write: FULL }]);
    const sessions = readdirSync(join(outDir, "session")).filter((f) => f.endsWith(".jsonl"));
    expect(sessions).toHaveLength(1);
  });

  it("names a refused login: typed on the result, and as the error when nothing was written", async () => {
    const { result: r } = await run(h, [
      { errorMessage: "401 Unauthorized: invalid_grant (the token is revoked)" },
      {},
    ]);
    expect(r.authError?.code).toBe("rejected");
    expect(r.authError?.message).toMatch(/invalid_grant/);
    expect(r.outcome).toBeUndefined();
    expect(r.error).toMatch(/refused the login/);
  });

  it("reads a refusal pi printed to stderr (the process runtime's other channel)", async () => {
    if (h.name !== "proc") return;
    const { result: r } = await run(h, [{ stderr: "Error: 401 Unauthorized" }, {}]);
    expect(r.authError?.code).toBe("rejected");
  });

  it("does not take an auth-looking tool output for a refusal", async () => {
    const { result: r } = await run(h, [{ write: FULL }]);
    expect(r.authError).toBeUndefined();
  });

  it("writes the round's LiveEvent log when asked, numbered and in order", async () => {
    const live = { root: join(tmp, `live-${h.name}-${n++}`), key: "review-x", round: 3 };
    const { result: r } = await run(h, [{ write: FULL, cost: 0.25 }], { live });
    expect(r.error).toBeUndefined();
    const events = readLiveEvents(
      join(liveRoundDir(live.root, live.key, live.round), LIVE_MAIN_FILE),
    ).events;
    expect(events.map((e) => e.seq)).toEqual(events.map((_, i) => i + 1));
    expect(events[0]).toMatchObject({
      type: "session_start",
      stream: "main",
      key: "review-x",
      round: 3,
      pr: TARGET.number,
      session: `oneshot-${TARGET.number}`,
    });
    const ends = events.filter((e) => e.type === "message_end");
    expect(ends.length).toBeGreaterThan(0);
    expect(ends.at(-1)).toMatchObject({ role: "assistant", usage: { cost_usd: 0.25 } });
    if (h.name === "sdk") {
      // the SDK session streams the whole lifecycle: the projection settles
      const types = events.map((e) => e.type);
      expect(types).toContain("agent_start");
      expect(types.at(-1)).toBe("agent_settled");
      expect(projectRoundProgress(events)?.snapshot).toMatchObject({
        version: 2,
        pr: TARGET.number,
        parent_status: "settled",
      });
    }
  });

  it("writes no live log unless asked", async () => {
    const { outDir } = await run(h, [{ write: FULL }]);
    expect(existsSync(join(outDir, "state"))).toBe(false);
  });

  it("refuses a login that would expire inside the run, before writing anything", async () => {
    const outDir = join(tmp, `out-auth-${h.name}`);
    const cfg = benchConfig("");
    cfg.models.model = h.model;
    const rt: Runtime = {
      create: () => Promise.reject(new Error("no session may start")),
      resume: () => Promise.reject(new Error("no session may start")),
    };
    await expect(
      runRound(
        {
          root: mkRoot(tmp, `root-auth-${h.name}`),
          agentDir: join(tmp, "agent"),
          tree: mkTree(tmp, `tree-auth-${h.name}`),
          files: FILES,
          target: TARGET,
          outDir,
          cfg,
          ecosystem: ecosystemFor("none"),
          timeoutMs: 10 * 60_000,
          auth: { expiresAt: Date.now() + 60_000, provider: "openai-codex" },
        },
        rt,
      ),
    ).rejects.toBeInstanceOf(AuthExpiring);
    expect(existsSync(outDir)).toBe(false);
  });
});

describe("prepareRound", () => {
  it("hands the lens runner the configured per-pass deadline", () => {
    const cfg = benchConfig("");
    cfg.engine.lens_pass_deadline_min = 5;
    const prep = prepareRound(
      {
        root: mkRoot(tmp, "root-deadline"),
        agentDir: join(tmp, "agent"),
        tree: mkTree(tmp, "tree-deadline"),
        files: FILES,
        target: TARGET,
        outDir: join(tmp, "out-deadline"),
        cfg,
        ecosystem: ecosystemFor("none"),
        timeoutMs: 10 * 60_000,
      },
      undefined,
    );
    expect(prep.env.QCR_SUBAGENT_PASS_DEADLINE_MIN).toBe("5");
  });

  // The post-discovery rows (`tasks-post`, the chain's `compose`) are the
  // session's to launch once the wave has returned; the engine's wave is
  // `tasks/` alone.
  // MUTATION: plan the engine wave over tasks/ and tasks-post/ in prepareRound
  // — the compose row joins the wave (or the plan is refused) and this fails.
  it("starts the engine wave from tasks/ alone and sanctions tasks-post for the session", () => {
    const outDir = join(tmp, "out-post");
    const chain = "pass-sec-exploit-chain--deep";
    const task = (dir: string, file: string) => ({
      path: join(outDir, dir, file),
      text: `# ${file}\n`,
    });
    // An earlier attempt's post-discovery task never leaks into this one.
    mkdirSync(join(outDir, "tasks-post"), { recursive: true });
    writeFileSync(join(outDir, "tasks-post", `02-${chain}@compose.md`), "stale");
    const prep = prepareRound(
      {
        root: mkRoot(tmp, "root-post"),
        agentDir: join(tmp, "agent"),
        tree: mkTree(tmp, "tree-post"),
        files: FILES,
        target: TARGET,
        outDir,
        cfg: benchConfig(""),
        ecosystem: ecosystemFor("none"),
        timeoutMs: 10 * 60_000,
        prompts: {
          system: "system",
          order: "order",
          plannedLenses: ["pass-baseline", "pass-sec-exploit-chain"],
          passPlan: [],
          taskFiles: [
            task("tasks", "01-pass-baseline--deep.md"),
            task("tasks", `02-${chain}@delta.md`),
          ],
          extraFiles: [task("tasks-post", `01-${chain}@compose.md`)],
        },
      },
      { plannedWave: true },
    );
    expect(prep.startWarnings).toEqual([]);
    expect(prep.waveUnits.map((u) => [u.phase, u.agent, u.strategy ?? null])).toEqual([
      ["plan", "pass-baseline--deep", null],
      ["plan", chain, "delta"],
    ]);
    expect(prep.env.QCR_LAUNCH_PLAN_DIRS!.split(delimiter)).toContain(join(outDir, "tasks-post"));
    expect(readdirSync(join(outDir, "tasks-post"))).toEqual([`01-${chain}@compose.md`]);
  });
});

describe("prepareRound and an earlier attempt", () => {
  // Every task dir a round sanctions for launch_plan is cleared before the
  // round writes: a stale optional or sweep task of an earlier attempt would
  // launch as this round's.
  // MUTATION: drop "tasks-optional" or "tasks-sweep" from the cleared dirs in
  // prepareRound — the stale task survives and this fails.
  it("clears every sanctioned task dir of an earlier attempt", () => {
    const outDir = join(tmp, "out-stale-dirs");
    for (const dir of ["tasks", "tasks-optional", "tasks-sweep", "tasks-post"]) {
      mkdirSync(join(outDir, dir), { recursive: true });
      writeFileSync(join(outDir, dir, "09-stale.md"), "stale");
    }
    prepareRound(
      {
        root: mkRoot(tmp, "root-stale-dirs"),
        agentDir: join(tmp, "agent"),
        tree: mkTree(tmp, "tree-stale-dirs"),
        files: FILES,
        target: TARGET,
        outDir,
        cfg: benchConfig(""),
        ecosystem: ecosystemFor("none"),
        timeoutMs: 10 * 60_000,
        prompts: {
          system: "system",
          order: "order",
          plannedLenses: [],
          passPlan: [],
          taskFiles: [],
        },
      },
      undefined,
    );
    for (const dir of ["tasks", "tasks-optional", "tasks-sweep", "tasks-post"])
      expect(existsSync(join(outDir, dir, "09-stale.md"))).toBe(false);
  });

  // MUTATION: drop LENS_LEDGER_FILE from the cleared files in prepareRound -
  // the stale ledger stays and this fails.
  it("clears the earlier attempt's lens ledger so its cost is not this attempt's", () => {
    const outDir = join(tmp, "out-ledger");
    mkdirSync(outDir, { recursive: true });
    writeFileSync(join(outDir, "lens-ledger.jsonl"), '{"stale":true}\n');
    prepareRound(
      {
        root: mkRoot(tmp, "root-ledger"),
        agentDir: join(tmp, "agent"),
        tree: mkTree(tmp, "tree-ledger"),
        files: FILES,
        target: TARGET,
        outDir,
        cfg: benchConfig(""),
        ecosystem: ecosystemFor("none"),
        timeoutMs: 10 * 60_000,
        prompts: {
          system: "system",
          order: "order",
          plannedLenses: [],
          passPlan: [],
          taskFiles: [],
          extraFiles: [],
        },
      },
      undefined,
    );
    expect(existsSync(join(outDir, "lens-ledger.jsonl"))).toBe(false);
  });
});

describe("runRound and a stop", () => {
  /** A round spec under `id`, stopped by `signal`. */
  const stopSpec = (id: string, signal: AbortSignal): RoundSpec => {
    const cfg = benchConfig("");
    cfg.models.model = "faux/m";
    return {
      root: mkRoot(tmp, `root-${id}`),
      agentDir: join(tmp, "agent"),
      tree: mkTree(tmp, `tree-${id}`),
      files: FILES,
      target: TARGET,
      outDir: join(tmp, `out-${id}`),
      cfg,
      ecosystem: ecosystemFor("none"),
      timeoutMs: 10 * 60_000,
      signal,
    };
  };
  /** A session that counts what the round asked of it. */
  const countingSession = (): {
    session: RuntimeSession;
    prompted: () => number;
    disposed: () => number;
  } => {
    let prompted = 0;
    let disposed = 0;
    const session = {
      id: "s",
      sessionFile: null,
      prompt: () => {
        prompted++;
        return Promise.resolve({ code: 0, timedOut: false, streamError: null });
      },
      followUp: () => Promise.resolve({ status: "unsupported", reason: "test" }),
      steer: () => Promise.resolve({ status: "unsupported", reason: "test" }),
      abort: () => Promise.resolve(),
      subscribe: () => () => {},
      stats: () => ({ turns: 0, busy: false, spentUsd: 0, last: null }),
      dispose: () => {
        disposed++;
        return Promise.resolve();
      },
    } satisfies RuntimeSession;
    return { session, prompted: () => prompted, disposed: () => disposed };
  };

  it("a stop before the round starts asks for no session", async () => {
    const stop = new AbortController();
    stop.abort();
    let asked = 0;
    const rt: Runtime = {
      create: () => (asked++, Promise.reject(new Error("no session may start"))),
      resume: () => Promise.reject(new Error("no session may start")),
    };
    await expect(runRound(stopSpec("stop-before", stop.signal), rt)).rejects.toMatchObject({
      name: "AbortError",
    });
    expect(asked).toBe(0);
  });

  it("a stop while the session is being created sends no prompt and disposes the session", async () => {
    const stop = new AbortController();
    const { session, prompted, disposed } = countingSession();
    let release: () => void = () => {};
    const created = new Promise<void>((done) => (release = done));
    let asked = 0;
    const rt: Runtime = {
      create: async () => {
        asked++;
        await created;
        return session;
      },
      resume: () => Promise.reject(new Error("no resume")),
    };
    const run = runRound(stopSpec("stop-create", stop.signal), rt);
    await vi.waitFor(() => expect(asked).toBe(1));
    stop.abort();
    release();
    await expect(run).rejects.toMatchObject({ name: "AbortError" });
    expect(prompted()).toBe(0);
    expect(disposed()).toBe(1);
  });
});

// ---- what a stream cost, where pi has no price ---------------------------------
//
// pi stamps a cost of exactly 0 on every call of a model it has no price for.
// The meter a round, a turn's cap and the bot worker all price with counts
// those calls, and a stream with any has no dollar figure.
describe("the cost meter where pi has no price for the model", () => {
  const message = (usage: Record<string, unknown>): string =>
    JSON.stringify({ type: "message_end", message: { role: "assistant", usage } });
  const lensEnd = (id: string, children: Array<Record<string, unknown>>): string =>
    JSON.stringify({
      type: "tool_execution_end",
      toolName: "subagent",
      toolCallId: id,
      result: { details: { results: children.map((usage) => ({ usage })) } },
    });
  const lensUpdate = (id: string, children: Array<Record<string, unknown>>): string =>
    JSON.stringify({
      type: "tool_execution_update",
      toolName: "subagent",
      toolCallId: id,
      partialResult: { details: { results: children.map((usage) => ({ usage })) } },
    });

  it("tells an unpriced call (tokens at exactly 0) from a free one and from an unstated one", () => {
    expect(isUnpricedUsage({ input: 100, output: 10, cost: { total: 0 } })).toBe(true);
    expect(isUnpricedUsage({ input: 0, output: 0, cacheRead: 900, cost: 0 })).toBe(true);
    // No tokens: the call never reached the model.
    expect(isUnpricedUsage({ input: 0, output: 0, cost: { total: 0 } })).toBe(false);
    // A price, however small.
    expect(isUnpricedUsage({ input: 100, output: 10, cost: { total: 0.0001 } })).toBe(false);
    // No cost recorded says nothing either way.
    expect(isUnpricedUsage({ input: 100, output: 10 })).toBe(false);
    expect(isUnpricedUsage(null)).toBe(false);
  });

  // MUTATION: return `this.total` from costUsd whatever `this.unpriced` is -
  // this fails.
  it("a stream with an unpriced call has no cost, and still sums what pi did price", () => {
    const m = new EventCostMeter();
    m.add(message({ input: 100, output: 10, cost: { total: 0.25 } }));
    expect(m.costUsd).toBeCloseTo(0.25);
    expect(m.unpricedCalls).toBe(0);
    m.add(message({ input: 4000, output: 400, cost: { total: 0 } }));
    expect(m.unpricedCalls).toBe(1);
    expect(m.costUsd).toBeNull();
    // The priced part is what a dollar cap can still be held against.
    expect(m.totalUsd).toBeCloseTo(0.25);
  });

  it("counts an unpriced lens child once across its updates and its end", () => {
    const m = new EventCostMeter();
    const unpriced = { input: 900, output: 90, cacheRead: 0, cost: 0 };
    const priced = { input: 900, output: 90, cacheRead: 0, cost: 0.5 };
    m.add(lensUpdate("t1", [unpriced]));
    m.add(lensUpdate("t1", [unpriced, priced]));
    expect(m.unpricedCalls).toBe(1);
    m.add(lensEnd("t1", [unpriced, priced]));
    expect(m.unpricedCalls).toBe(1);
    expect(m.totalUsd).toBeCloseTo(0.5);
    expect(m.costUsd).toBeNull();
  });

  it("a priced stream's cost is its sum", () => {
    const m = new EventCostMeter();
    m.add(message({ input: 100, output: 10, cost: { total: 0.25 } }));
    m.add(lensEnd("t1", [{ input: 900, output: 90, cacheRead: 0, cost: 0.5 }]));
    expect(m.costUsd).toBeCloseTo(0.75);
  });
});

describe("how a spend sum is said", () => {
  // MUTATION: return the sum alone from spendText when the count is above
  // zero - this fails.
  it("says the sum, the rounds it could not count, or unknown when nothing was priced", () => {
    expect(spendText(1.5, 0)).toBe("$1.50");
    expect(spendText(1.5, 2)).toBe("$1.50 + 2 rounds unknown");
    expect(spendText(1.5, 1)).toBe("$1.50 + 1 round unknown");
    expect(spendText(0, 3)).toBe("unknown (3 rounds)");
    expect(spendText(0, 0)).toBe("$0.00");
    expect(spendText(1.5, 2, "at list prices")).toBe("$1.50 at list prices + 2 rounds unknown");
    expect(spendText(1.5, 0, "at list prices")).toBe("$1.50 at list prices");
  });

  it("claims nothing about a count it was not given: the sum is said as it is", () => {
    expect(spendText(1.5)).toBe("$1.50");
    expect(spendText(1.5, null)).toBe("$1.50");
    expect(spendText(0, undefined)).toBe("$0.00");
  });
});

describe("a scan run on a model pi has no price for", () => {
  const done = (cost_usd: number | null) => ({ status: "done", cost_usd });
  it("is one that finished cases at exactly 0, or was held to a stop of 0, and counted no dollars", () => {
    expect(scanRanUnpriced({ cap_usd: 15, spent_usd: 0, cases: [done(0), done(0)] })).toBe(true);
    expect(
      scanRanUnpriced({ cap_usd: 0, spent_usd: 0, cases: [{ status: "pending", cost_usd: null }] }),
    ).toBe(true);
    // Dollars were counted: priced.
    expect(scanRanUnpriced({ cap_usd: 15, spent_usd: 0.4, cases: [done(0.4)] })).toBe(false);
    // Nothing finished yet under a real stop: nothing is known, nothing is claimed.
    expect(
      scanRanUnpriced({
        cap_usd: 15,
        spent_usd: 0,
        cases: [{ status: "running", cost_usd: null }],
      }),
    ).toBe(false);
    // A case with no price at all (null) is the scan's own "unpriced case", not this.
    expect(scanRanUnpriced({ cap_usd: 15, spent_usd: 0, cases: [done(null)] })).toBe(false);
    expect(scanRanUnpriced({ cap_usd: 0, spent_usd: 0, cases: [] })).toBe(false);
  });
});
