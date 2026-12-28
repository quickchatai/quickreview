// The session host seam (packages/pi-plugin/src/engine/sessionhost.ts): what the
// engine asks of whatever makes its sessions. pi's host is one, over pi-ai's faux
// provider here (the real SDK, no model, no network); the other is a stub whose
// sessions have nothing of pi's but the events they send. What runs on both must
// not tell them apart; what only a host of the second kind has (a cap of its own,
// a reason to run nothing more, a release that takes time) is tested on the stub.
//
// The second half is what such a host takes from pi all the same: the tools, the
// fence, one tool call and the session record (pisdk.ts). There the measure is a
// real pi session given the same thing.
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import type {
  AgentSessionEvent,
  ExtensionFactory,
  ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { TurnBudget } from "@quickchatai/pi-quickreview/src/engine/budget.js";
import {
  createLensRunner,
  type LensRunConfig,
} from "@quickchatai/pi-quickreview/src/engine/lens/runlens.js";
import { loadBuiltAgents } from "@quickchatai/pi-quickreview/src/engine/lens/registry.js";
import {
  PiHost,
  headerId,
  hostFence,
  openSessionLog,
  runTool,
  sessionTools,
  type HostSessionSpec,
  type ToolResult,
} from "@quickchatai/pi-quickreview/src/engine/pisdk.js";
import {
  RuntimeUnsupportedError,
  type RuntimeSession,
  type SessionSpec,
} from "@quickchatai/pi-quickreview/src/engine/port.js";
import {
  lazyEngineRuntime,
  type LazyReviewRuntime,
} from "@quickchatai/pi-quickreview/src/engine/reviewruntime.js";
import { reviewSdkRuntime } from "@quickchatai/pi-quickreview/src/engine/reviewsdk.js";
import { runRound, type RoundSpec } from "@quickchatai/pi-quickreview/src/engine/round.js";
import { sdkRuntime } from "@quickchatai/pi-quickreview/src/engine/sdkruntime.js";
import type {
  HostSession,
  OwnCap,
  SessionHost,
} from "@quickchatai/pi-quickreview/src/engine/sessionhost.js";
import { ledgerLineOf, parseLedger } from "@quickchatai/pi-quickreview/src/lensresult.js";
import { EventCostMeter } from "@quickchatai/pi-quickreview/src/pricing.js";
import { pricedFaux } from "./helpers/priced-faux.js";
import {
  FILES,
  FIXTURE_CONFIG,
  OUTCOME,
  RECORD,
  REPO_ROOT,
  TARGET,
  mkRoot,
  mkTree,
} from "./helpers/round-rig.js";
import { createHostRig, useOfflineGuard, waitFor, type HostRig } from "./pi-canary/harness.js";

vi.stubEnv("QCR_CONFIG", FIXTURE_CONFIG);
const { benchConfig } = await import("../src/bench/runner.js");
const { ecosystemFor } = await import("@quickchatai/pi-quickreview/src/ecosystem.js");

useOfflineGuard();

const tmp = mkdtempSync(join(tmpdir(), "session-host-"));
afterAll(() => {
  rmSync(tmp, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmp, "t-"));
});

// ---- a host whose sessions are not pi's ------------------------------------------

/** One turn a stub session plays. */
interface StubTurn {
  text?: string;
  /** The turn's price, told with its last message as a host does that learns it
   * at the end; null: not told, and the session's is unknown from then on. */
  cost?: number | null;
  tokens?: { input: number; output: number; cacheRead: number };
  /** The turn stays open until it is aborted. */
  hang?: boolean;
  /** What the "model" does during the turn. */
  act?: () => void;
  /** The turn ends for want of money (`OwnCap.hit`). */
  ranOut?: boolean;
}

interface StubOptions {
  turns: StubTurn[];
  /** The sessions hold their cap themselves. */
  ownCap?: boolean;
  /** Where each session's record is. Omitted: it has none. */
  file?: string;
}

const TOKENS = { input: 100, output: 10, cacheRead: 5 };
/** A turn whose process died before it told of anything. */
const NO_TOKENS = { input: 0, output: 0, cacheRead: 0 };

class StubSession implements HostSession {
  readonly sessionId: string;
  readonly model = undefined;
  readonly messages: unknown[] = [];
  readonly sessionManager: { getHeader(): unknown };
  readonly prompts: string[] = [];
  readonly ownCap?: OwnCap;
  aborts = 0;
  disposed = false;
  /** Every cap the session was told, in order. */
  readonly caps: (number | undefined)[] = [];
  private readonly listeners = new Set<(event: AgentSessionEvent) => void>();
  private readonly tokens = { input: 0, output: 0, cacheRead: 0 };
  private cost = 0;
  private unpriced = false;
  private lastText: string | undefined;
  private ranOut = false;
  private stop: (() => void) | undefined;

  constructor(
    private readonly o: StubOptions,
    readonly spec: HostSessionSpec,
    n: number,
  ) {
    this.sessionId = `stub-${n}`;
    const header = { type: "session", version: 3, id: this.sessionId, cwd: spec.cwd };
    this.sessionManager = { getHeader: () => header };
    if (o.ownCap)
      this.ownCap = { set: (capUsd) => void this.caps.push(capUsd), hit: () => this.ranOut };
  }

  get sessionFile(): string | undefined {
    return this.o.file;
  }

  private send(event: unknown): void {
    for (const l of this.listeners) l(event as AgentSessionEvent);
  }

  private say(message: unknown): void {
    this.messages.push(message);
    this.send({ type: "message_start", message });
    this.send({ type: "message_end", message });
  }

  async prompt(text: string): Promise<void> {
    this.prompts.push(text);
    const turn = this.o.turns[Math.min(this.prompts.length, this.o.turns.length) - 1]!;
    this.ranOut = false;
    this.send({ type: "agent_start" });
    this.say({ role: "user", content: [{ type: "text", text }], timestamp: 1 });
    this.send({ type: "turn_start" });
    turn.act?.();
    let aborted = false;
    if (turn.hang) {
      await new Promise<void>((resolve) => (this.stop = resolve));
      this.stop = undefined;
      aborted = true;
    }
    this.ranOut = turn.ranOut === true;
    const tokens = turn.tokens ?? TOKENS;
    const cost = turn.cost === undefined ? 0.25 : turn.cost;
    this.tokens.input += tokens.input;
    this.tokens.output += tokens.output;
    this.tokens.cacheRead += tokens.cacheRead;
    if (cost === null) this.unpriced = true;
    else this.cost += cost;
    this.lastText = turn.text ?? "done";
    const stopReason = aborted ? "aborted" : turn.ranOut ? "error" : "stop";
    this.say({
      role: "assistant",
      model: "stub-model",
      content: [{ type: "text", text: this.lastText }],
      stopReason,
      ...(stopReason === "stop" ? {} : { errorMessage: "the turn was cut" }),
      usage: { ...tokens, cost: { total: cost } },
      timestamp: 2,
    });
    this.send({ type: "turn_end" });
    this.send({ type: "agent_end", messages: [] });
  }

  async steer(): Promise<void> {
    throw new RuntimeUnsupportedError("a message into a running turn");
  }

  async abort(): Promise<void> {
    this.aborts++;
    this.stop?.();
  }

  async compact(): Promise<never> {
    throw new RuntimeUnsupportedError("compact");
  }

  abortCompaction(): void {}

  getContextUsage(): undefined {
    return undefined;
  }

  getLastAssistantText(): string | undefined {
    return this.lastText;
  }

  getSessionStats() {
    return { tokens: { ...this.tokens }, cost: this.unpriced ? null : this.cost };
  }

  subscribe(listener: (event: AgentSessionEvent) => void): () => void {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  }

  dispose(): void {
    this.disposed = true;
    this.stop?.();
  }
}

class StubHost implements SessionHost {
  readonly sessions: StubSession[] = [];
  lensReady?: NonNullable<SessionHost["lensReady"]>;
  readonly modelRuntime = { getModel: () => undefined };
  reason: string | null = null;
  /** How far the host's release got. */
  readonly released: string[] = [];

  /** `next` gives the script of each session, in the order they are made. */
  constructor(private readonly next: (n: number) => StubOptions) {}

  async makeSession(spec: HostSessionSpec): Promise<HostSession> {
    const n = this.sessions.length;
    const made = new StubSession(this.next(n), spec, n);
    this.sessions.push(made);
    return made;
  }

  async route(): Promise<never> {
    throw new Error("a stub host resolves no route");
  }

  async inventory(): Promise<[]> {
    return [];
  }

  stopped(): string | null {
    return this.reason;
  }

  async dispose(): Promise<void> {
    this.released.push("asked");
    await new Promise((r) => setTimeout(r, 20));
    this.released.push("done");
  }
}

const stub = (o: StubOptions): StubHost => new StubHost(() => o);

const spec = (over: Partial<SessionSpec> = {}): SessionSpec => ({
  cwd: dir,
  env: { PATH: process.env["PATH"] },
  model: "faux/m",
  eventsFile: join(dir, "events.jsonl"),
  stderrFile: join(dir, "stderr.log"),
  limits: { timeoutMs: 20_000 },
  ...over,
});

const events = (): Record<string, unknown>[] =>
  readFileSync(join(dir, "events.jsonl"), "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l) as Record<string, unknown>);

/** A lens pass the engine ran beside the session, as the wave charges it. */
const lensCharge = (cost: number) => ({
  ...ledgerLineOf(
    "lens",
    `l-${cost}`,
    {
      agent: "pass-a",
      model: "m",
      usage: { input: 10, output: 1, cacheRead: 0, cost },
      exitCode: 0,
    },
    { endedAtMs: 1 },
  ),
});

// ---- one runtime over either host --------------------------------------------------

interface Both {
  name: string;
  /** A host whose turns cost 0.25 each; with `hang` the first one never ends. That
   * pi's host is a SessionHost as it is, is this type's to say. */
  host(hang?: boolean): Promise<{ host: SessionHost; close: () => void }>;
}

const onPi: Both = {
  name: "pi's host",
  async host(hang) {
    const faux = pricedFaux(() => 0.25, { provider: "faux", models: [{ id: "m" }] });
    faux.appendResponses(
      Array.from({ length: 4 }, () => async (_c: unknown, o?: { signal?: AbortSignal }) => {
        if (hang)
          await new Promise<void>((resolve) => {
            if (o?.signal?.aborted) return resolve();
            o?.signal?.addEventListener("abort", () => resolve(), { once: true });
          });
        return fauxAssistantMessage("done");
      }),
    );
    const host = await PiHost.create({
      agentDir: join(dir, "agent"),
      settings: { compaction: { enabled: false }, retry: { enabled: false } },
      configureModels: (r) => {
        r.registerNativeProvider(faux.provider);
      },
    });
    return { host, close: () => host.dispose() };
  },
};

const onStub: Both = {
  name: "a host that is not pi's",
  async host(hang) {
    return { host: stub({ turns: [{ ...(hang ? { hang } : {}) }, {}] }), close: () => {} };
  },
};

describe.each([onPi, onStub])("a runtime over $name", (h) => {
  let close: () => void = () => {};
  afterEach(() => close());
  const open = async (over: Partial<SessionSpec> = {}, hang = false): Promise<RuntimeSession> => {
    const made = await h.host(hang);
    close = made.close;
    return sdkRuntime(made.host).create(spec(over));
  };

  it("runs a turn and a follow-up, and writes the same stream", async () => {
    const s = await open({ limits: { timeoutMs: 20_000, capUsd: 5 } });
    expect(await s.prompt("one")).toMatchObject({
      code: 0,
      timedOut: false,
      streamError: null,
      capped: false,
      spentUsd: 0.25,
    });
    const next = await s.followUp("two");
    expect(next).toMatchObject({ status: "handled", result: { code: 0, spentUsd: 0.25 } });
    expect(s.stats()).toMatchObject({ turns: 2, busy: false, spentUsd: 0.5 });
    await s.dispose();
    const seen = events();
    expect(seen[0]).toMatchObject({ type: "session", id: s.id });
    const said = seen
      .filter((e) => e["type"] === "message_end")
      .map((e) => (e["message"] as { role: string }).role)
      .filter((role) => role !== "system");
    expect(said).toEqual(["user", "assistant", "user", "assistant"]);
  });

  it("ends a turn that is aborted with no code, and one that outlasts its time as timed out", async () => {
    const s = await open({}, true);
    const turn = s.prompt("go");
    await waitFor(() => events().length > 1);
    await s.abort();
    expect(await turn).toMatchObject({ code: null, timedOut: false });
    await s.dispose();

    const late = await open({}, true);
    expect(await late.prompt("go", { timeoutMs: 100 })).toMatchObject({
      code: null,
      timedOut: true,
      capped: false,
    });
    await late.dispose();
  });

  it("has no reason to stop", async () => {
    const made = await h.host();
    close = made.close;
    expect(sdkRuntime(made.host).stopped?.()).toBeNull();
  });
});

describe("a session that cannot be steered", () => {
  it("is typed as unsupported, and its turn goes on", async () => {
    const s = await sdkRuntime(stub({ turns: [{ hang: true }] })).create(spec());
    const turn = s.prompt("go");
    await waitFor(() => events().length > 1);
    expect(await s.steer("also this")).toMatchObject({ status: "unsupported" });
    expect(s.stats().busy).toBe(true);
    await s.abort();
    await turn;
    await s.dispose();
  });
});

// ---- a host that holds the cap itself ----------------------------------------------

describe("a session that holds its cap itself (OwnCap)", () => {
  const CAP = { timeoutMs: 20_000, capUsd: 1 };
  const open = async (o: StubOptions, over: Partial<SessionSpec> = {}) => {
    const host = stub(o);
    const s = await sdkRuntime(host).create(spec({ limits: CAP, ...over }));
    return { s, stub: host.sessions[0]! };
  };

  // The session's lenses start before its first turn, so the cap is in the spec.
  // MUTATION: drop `capUsd` from the host spec in sdkruntime.ts `open`.
  it("is told the run's cap as it is made, and each turn's before the turn", async () => {
    const { s, stub: made } = await open({ turns: [{}], ownCap: true });
    expect(made.spec.capUsd).toBe(1);
    expect(made.caps).toEqual([]);
    await s.prompt("one");
    await s.followUp("two", { capUsd: 0.75 });
    expect(made.caps).toEqual([1, 0.75]);
    await s.dispose();
  });

  it("is told that there is none", async () => {
    const { s, stub: made } = await open(
      { turns: [{}], ownCap: true },
      { limits: { timeoutMs: 20_000 } },
    );
    expect("capUsd" in made.spec).toBe(false);
    await s.prompt("one");
    expect(made.caps).toEqual([undefined]);
    await s.dispose();
  });

  // MUTATION: send every event to `observe` in SdkSession.onEvent — the turn is
  // stopped as capped by the price it tells when it is already over.
  it("has its price counted and is not stopped for it", async () => {
    const { s, stub: made } = await open({ turns: [{ cost: 2 }], ownCap: true });
    expect(await s.prompt("go")).toMatchObject({ code: 0, capped: false, spentUsd: 2 });
    expect(made.aborts).toBe(0);
    await s.dispose();
  });

  it("where a session without one trips on the same message", async () => {
    const { s, stub: made } = await open({ turns: [{ cost: 2 }] });
    expect(await s.prompt("go")).toMatchObject({ code: null, capped: true, spentUsd: 2 });
    expect(made.aborts).toBeGreaterThan(0);
    await s.dispose();
  });

  it("is stopped by what its lenses spend, and its own price still counts", async () => {
    const { s } = await open({ turns: [{ hang: true, cost: 0.25 }], ownCap: true });
    const turn = s.prompt("go");
    await waitFor(() => events().length > 1);
    s.charge!(lensCharge(1.5));
    const r = await turn;
    expect(r).toMatchObject({ code: null, capped: true });
    expect(r.spentUsd).toBeCloseTo(1.75);
    await s.dispose();
  });

  it("ends a turn as capped when it says the money ran out", async () => {
    const { s } = await open({ turns: [{ ranOut: true, cost: 0.9 }, {}], ownCap: true });
    expect(await s.prompt("go")).toMatchObject({ code: null, capped: true, timedOut: false });
    // The answer is the last turn's: one that ended well is not capped.
    expect(await s.followUp("on")).toMatchObject({ result: { code: 0, capped: false } });
    await s.dispose();
  });
});

describe("TurnBudget.count", () => {
  const message = (total: number | null) => ({
    type: "message_end",
    message: { role: "assistant", usage: { input: 1, output: 1, cost: { total } } },
  });
  const budget = (capUsd?: number) => {
    const stopped: string[] = [];
    const b = new TurnBudget(
      {
        abort: async () => void stopped.push("abort"),
        dispose: async () => void stopped.push("dispose"),
      },
      { timeoutMs: 20_000, ...(capUsd !== undefined ? { capUsd } : {}), backstop: () => {} },
    );
    return { b, stopped };
  };

  it("never trips, and what it counted is there when a lens is observed", () => {
    const { b, stopped } = budget(1);
    b.count(message(3));
    expect(b.tripped).toBeNull();
    expect(b.spentUsd).toBe(3);
    // An event with no price of its own follows every message of a stream.
    b.observe({ type: "turn_end" });
    expect(b.tripped).toBeNull();
    b.observe({ ...lensCharge(0.01) });
    expect(b.tripped).toBe("cap");
    b.count(message(1));
    expect(b.spentUsd).toBeCloseTo(4.01);
    b.end();
    b.count(message(1));
    expect(b.spentUsd).toBeCloseTo(4.01);
    expect(stopped).toEqual(["abort"]);
  });

  it("leaves a budget that only observes as it was: with nothing left, any event stops it", () => {
    const { b, stopped } = budget(0);
    b.observe({ type: "agent_start" });
    expect(b.tripped).toBe("cap");
    expect(stopped).toEqual(["abort"]);
    b.end();
  });

  it("adds nothing for a price that is not known, and meters nothing without a cap", () => {
    const { b } = budget(1);
    b.count(message(null));
    expect(b.spentUsd).toBe(0);
    b.end();
    const free = budget();
    free.b.count(message(3));
    expect(free.b.spentUsd).toBe(0);
    free.b.end();
  });
});

// ---- a host that runs nothing more -------------------------------------------------

const REASON = "Example CLI: your usage limit is reached; it resets at 18:00";

describe("a round on a host that stopped", () => {
  let n = 0;
  async function round(
    o: Omit<StubOptions, "turns"> & {
      turns: (outDir: string, host: () => StubHost) => StubTurn[];
    },
    over: Partial<RoundSpec> = {},
  ) {
    const id = `${n++}`;
    const outDir = join(tmp, `out-${id}`);
    const cfg = benchConfig("");
    cfg.models.model = "stub/m";
    const host: StubHost = new StubHost(() => ({ ...o, turns: o.turns(outDir, () => host) }));
    const runtime = sdkRuntime(host, { extras: () => ({}) });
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
      runtime,
    );
    return { result, prompts: host.sessions[0]!.prompts };
  }
  /** A session with a record on disk can be continued. */
  const kept = () => ({ file: FIXTURE_CONFIG });
  const writeAll = (outDir: string) => (): void => {
    writeFileSync(join(outDir, "findings-record.json"), RECORD);
    writeFileSync(join(outDir, "outcome.json"), OUTCOME);
  };

  it("sends its one follow-up while the host runs", async () => {
    const { result, prompts } = await round({
      ...kept(),
      turns: (outDir) => [{}, { act: writeAll(outDir) }],
    });
    expect(prompts).toHaveLength(2);
    expect(result).toMatchObject({ continued: true });
    expect(result.error).toBeUndefined();
    expect(result.outcome).toBeDefined();
  });

  // MUTATION: drop the `runtimeStopped() === null` condition of the continuation
  // in runRound — a second prompt is sent to a host that runs nothing more.
  it("sends none once it has stopped, and ends with its reason", async () => {
    const { result, prompts } = await round({
      ...kept(),
      turns: (outDir, host) => [
        { act: () => void (host().reason = REASON) },
        { act: writeAll(outDir) },
      ],
    });
    expect(prompts).toHaveLength(1);
    expect(result.continued).toBe(false);
    expect(result.error).toBe(REASON);
    expect(result.outcome).toBeUndefined();
  });

  it("ends with its reason whatever files are there, and keeps what they say", async () => {
    const { result } = await round({
      ...kept(),
      turns: (outDir, host) => [
        {
          act: () => {
            writeAll(outDir)();
            host().reason = REASON;
          },
        },
      ],
    });
    expect(result.error).toBe(REASON);
    expect(result.outcome).toMatchObject({ verdict: "REQUEST_CHANGES" });
    expect((result.findings as { findings: unknown[] }).findings).toHaveLength(1);
    expect(result.review).not.toBeNull();
  });

  it("ends with its reason in place of the round's own words", async () => {
    // No record to continue: the round has a sentence of its own for that.
    const { result } = await round({
      turns: (_outDir, host) => [{ act: () => void (host().reason = REASON) }],
    });
    expect(result.error).toBe(REASON);
  });

  it("names the harness in its own words: pi's when none is named", async () => {
    const words = "exited 0 before any assistant message — nothing to continue";
    const plain = await round({ turns: () => [{}] });
    expect(plain.result.error).toBe(`pi ${words}`);
    const named = await round({ turns: () => [{}] }, { harness: "Example CLI" });
    expect(named.result.error).toBe(`Example CLI ${words}`);
  });
});

describe("the review runtime over a host built before the run", () => {
  const agentDir = (): string => join(dir, "agent");
  const reviewSpec = (): SessionSpec =>
    spec({ env: { PATH: process.env["PATH"], PI_CODING_AGENT_DIR: agentDir() } });
  const noLens = () => ({ factories: [], toolNames: [] });
  const over = (host: SessionHost) =>
    reviewSdkRuntime({
      prebuilt: (d) => (d === agentDir() ? host : undefined),
      extras: () => ({}),
      processEnv: {},
    });

  it("runs its session there and answers for it", async () => {
    const host = stub({ turns: [{}] });
    const rt = over(host);
    expect(rt.stopped?.()).toBeNull();
    const s = await rt.create(reviewSpec());
    expect((await s.prompt("go")).code).toBe(0);
    expect(host.sessions).toHaveLength(1);
    expect(rt.stopped?.()).toBeNull();
    host.reason = REASON;
    expect(rt.stopped?.()).toBe(REASON);
    await s.dispose();
    await rt.dispose();
  });

  // MUTATION: drop the `await` before the host's dispose in reviewsdk.ts.
  it("is released only when the host has let go", async () => {
    const host = stub({ turns: [{}] });
    const rt = over(host);
    const s = await rt.create(reviewSpec());
    await s.dispose();
    await rt.dispose();
    expect(host.released).toEqual(["asked", "done"]);
  });

  it("hands the host to the lens tools, whatever kind it is", async () => {
    const host = stub({ turns: [{}] });
    const seen: SessionHost[] = [];
    const rt = reviewSdkRuntime({
      prebuilt: () => host,
      lens: (_spec, h) => (seen.push(h), noLens()),
      processEnv: {},
    });
    const s = await rt.create({
      ...reviewSpec(),
      env: { ...reviewSpec().env, QCR_SANDBOX_ROOT: REPO_ROOT, QCR_PR: "7" },
    });
    expect(seen).toEqual([host]);
    await s.dispose();
    await rt.dispose();
  });

  it("answers through the lazy runtime too, before and after there is one", async () => {
    const host = stub({ turns: [{}] });
    const rt: LazyReviewRuntime = lazyEngineRuntime(async () => over(host), undefined);
    expect(rt.stopped?.()).toBeNull();
    const s = await rt.create(reviewSpec());
    host.reason = REASON;
    expect(rt.stopped?.()).toBe(REASON);
    await s.dispose();
    await rt.dispose();
    expect(rt.stopped?.()).toBeNull();
  });
});

// ---- the price of a lens pass --------------------------------------------------------

/** A runner whose one agent, `pass-a`, runs on `host`. */
function onePass(host: SessionHost, deadlineMs?: number): LensRunConfig {
  mkdirSync(join(dir, "agents"));
  writeFileSync(
    join(dir, "agents", "pass-a.md"),
    "---\nname: pass-a\ndescription: a lens\nmodel: stub/m\ntools: read\n---\nYou are pass-a.\n",
  );
  return {
    host,
    permits: 1,
    registry: loadBuiltAgents(join(dir, "agents")),
    cwd: dir,
    env: {},
    bashGuard: () => {},
    leafTools: () => [],
    ledgerPath: join(dir, "lens-ledger.jsonl"),
    ...(deadlineMs !== undefined ? { deadlineMs } : {}),
  };
}

describe("a pass on a host that may have to wait for money", () => {
  // MUTATION: in runlens.ts ask `lensReady` inside the attempt, or not at all: the time it
  // took counts as the pass's, which is cut and started again. Drop the `finally`: a pass
  // that never made a session keeps money others wait for.
  it("begins its time when the host can start it, and ends the wait with its own end", async () => {
    const host = stub({ turns: [{ text: "found nothing" }] });
    let letGo = (): void => {};
    let heard: AbortSignal | undefined;
    let givenBack = 0;
    host.lensReady = (until) => {
      heard = until;
      return new Promise((resolve) => (letGo = () => resolve(() => void givenBack++)));
    };
    const runner = createLensRunner(onePass(host, 200));
    const stop = new AbortController();
    const run = runner.run({ agent: "pass-a", task: "go", signal: stop.signal });
    await new Promise((r) => setTimeout(r, 500));
    expect(host.sessions).toEqual([]);
    letGo();
    expect(await run).toMatchObject({ text: "found nothing", result: { exitCode: 0 } });
    expect(host.sessions).toHaveLength(1);
    expect(heard).toBe(stop.signal);
    expect(givenBack).toBe(1);

    heard = undefined;
    const ended = runner.run({ agent: "pass-a", task: "go", signal: stop.signal });
    await waitFor(() => heard !== undefined);
    stop.abort();
    letGo();
    expect((await ended).result).toMatchObject({ stopReason: "aborted" });
    expect(host.sessions).toHaveLength(1);
    expect(givenBack).toBe(2);
  });
});

describe("what a lens pass cost", () => {
  /** Run one pass whose sessions play `turns`, a turn each. With two, the first
   * outlasts the pass's time before the model has answered, so the task goes to a
   * fresh session. Resolves with the pass's usage and what its ledger line, which
   * the meters read, adds up to. */
  async function pass(...turns: StubTurn[]) {
    const last = turns.length - 1;
    const host = new StubHost((n) => ({
      turns: [{ ...turns[n]!, ...(n < last ? { hang: true } : { text: "found nothing" }) }],
    }));
    const config = onePass(host, last > 0 ? 150 : undefined);
    const run = await createLensRunner(config).run({ agent: "pass-a", task: "go" });
    expect(host.sessions).toHaveLength(turns.length);
    expect(host.sessions.every((s) => s.disposed)).toBe(true);
    expect(run).toMatchObject({ text: "found nothing", result: { exitCode: 0 } });
    const ledger = readFileSync(config.ledgerPath, "utf8").trim();
    const [line] = parseLedger(ledger);
    expect(line!.usage).toEqual(run.result.usage);
    const meter = new EventCostMeter();
    meter.add(ledger);
    return { usage: run.result.usage, costUsd: meter.costUsd };
  }

  it("is what its two sessions cost", async () => {
    expect(await pass({ cost: 0.5 }, { cost: 0.25 })).toEqual({
      usage: { input: 200, output: 20, cacheRead: 10, cost: 0.75 },
      costUsd: 0.75,
    });
  });

  // MUTATION: add the two costs in runlens.ts `addUsage` with an unknown one as 0 —
  // the pass is priced at the half that is known.
  it.each([
    ["the first one's", { cost: null }, { cost: 0.25 }],
    ["the second one's", { cost: 0.5 }, { cost: null }],
    ["the first one's, in pi's way of saying it,", { cost: 0 }, { cost: 0.25 }],
  ])("is unknown when %s is", async (_which, first, second) => {
    expect(await pass(first, second)).toEqual({
      usage: { input: 200, output: 20, cacheRead: 10, cost: 0 },
      costUsd: null,
    });
  });

  // MUTATION: in runlens.ts `readSession` take a cost of null for 0 — the pass is
  // priced at its second session alone.
  it("is unknown when the first one was killed before it told of a single token", async () => {
    expect(await pass({ cost: null, tokens: NO_TOKENS }, { cost: 0.25 })).toEqual({
      usage: { ...TOKENS, cost: 0 },
      costUsd: null,
    });
  });

  // MUTATION: drop the token `usageOf` writes in runlens.ts — the pass reads as free.
  it.each([
    ["the only session", 1],
    ["both sessions", 2],
  ])("is unknown, not nothing, when %s told of no token and no cost", async (_which, n) => {
    const silent = { cost: null, tokens: NO_TOKENS };
    const { usage, costUsd } = await pass(...Array.from({ length: n }, () => silent));
    expect(costUsd).toBeNull();
    expect(usage).toEqual({ input: 1, output: 0, cacheRead: 0, cost: 0 });
  });

  it("is the second one's when the first is known to have spent nothing", async () => {
    expect(await pass({ cost: 0, tokens: NO_TOKENS }, { cost: 0.25 })).toEqual({
      usage: { ...TOKENS, cost: 0.25 },
      costUsd: 0.25,
    });
  });
});

// ---- what a host takes from pi all the same ------------------------------------------

/** The tool results a real pi session gives for `calls`: a message each, one after
 * another, or all of them in one message. */
async function onRealPi(
  rig: HostRig,
  o: Partial<HostSessionSpec> & {
    calls: { name: string; args: unknown }[];
    inOneMessage?: boolean;
  },
): Promise<{ isError: boolean; content: unknown }[]> {
  const { calls, inOneMessage, ...rest } = o;
  const session = await rig.host.makeSession({
    cwd: dir,
    env: { PATH: process.env["PATH"] },
    model: rig.faux.getModel(),
    ...rest,
  });
  const asked = calls.map((c) => fauxToolCall(c.name, c.args as Record<string, never>));
  rig.faux.setResponses([
    ...(inOneMessage ? [asked] : asked.map((c) => [c])).map((content) =>
      fauxAssistantMessage(content, { stopReason: "toolUse" as const }),
    ),
    fauxAssistantMessage("done"),
  ]);
  await session.prompt("go");
  return (session.messages as { role: string; isError?: boolean; content?: unknown }[])
    .filter((m) => m.role === "toolResult")
    .map((m) => ({ isError: m.isError === true, content: m.content }));
}

const live = (): AbortSignal => new AbortController().signal;
const textOf = (r: ToolResult): string => r.content.map((c) => c.text ?? "").join("\n");

describe("pi's tools, for a host that serves them itself", () => {
  let rig: HostRig;
  beforeEach(async () => {
    rig = await createHostRig();
  });
  afterEach(() => rig.close());

  const tools = (names: string[], over = {}) =>
    sessionTools({
      cwd: dir,
      env: { PATH: process.env["PATH"], QCR_PR: "7", HIDDEN: "1" },
      names,
      fence: hostFence({ agentDir: join(dir, "agent") }),
      ...over,
    });
  const pick = (all: ToolDefinition[], name: string): ToolDefinition =>
    all.find((t) => t.name === name)!;

  it("are bash and the file tools that were named, as the model of a pi session sees them", async () => {
    const names = ["read", "bash", "grep", "find", "ls", "edit", "write"];
    const all = await tools(names);
    expect(all.map((t) => t.name)).toEqual(["bash", "read", "grep", "find", "ls", "edit", "write"]);
    const session = await rig.host.makeSession({
      cwd: dir,
      env: {},
      model: rig.faux.getModel(),
      tools: names,
    });
    const shape = (t: { name: string; description: string; parameters: unknown }) => ({
      name: t.name,
      description: t.description,
      parameters: JSON.parse(JSON.stringify(t.parameters)) as unknown,
    });
    const byName = (a: { name: string }, b: { name: string }): number => (a.name < b.name ? -1 : 1);
    expect(all.map(shape).sort(byName)).toEqual(session.getAllTools().map(shape).sort(byName));

    // bash is built whether it was named or not; without a fence nothing else is.
    expect((await tools(["read"])).map((t) => t.name)).toEqual(["bash", "read"]);
    expect((await tools(names, { fence: null })).map((t) => t.name)).toEqual(["bash"]);
  });

  it("run a real bash command: its output, its folder, its environment and its updates", async () => {
    const [bash] = await tools(["bash"], { bashEnv: { allow: ["QCR_PR"] } });
    const updates: unknown[] = [];
    const r = await runTool(
      bash!,
      { id: "c1", args: { command: "pwd; env; echo to-stderr >&2" } },
      { signal: live(), onUpdate: (u) => updates.push(u) },
    );
    expect(r.isError).toBe(false);
    const lines = textOf(r).split("\n");
    expect(lines[0]).toMatch(new RegExp(`${dir.split("/").pop()!}$`));
    expect(lines).toContain("QCR_PR=7");
    expect(lines).toContain("to-stderr");
    expect(textOf(r)).not.toContain("HIDDEN");
    expect(updates.length).toBeGreaterThan(0);
  });

  it("stop a running command when the signal fires", async () => {
    const [bash] = await tools(["bash"]);
    const stop = new AbortController();
    const started = join(dir, "started");
    const call = runTool(
      bash!,
      { id: "c1", args: { command: `touch ${started}; exec sleep 30` } },
      { signal: stop.signal },
    );
    await waitFor(() => existsSync(started));
    stop.abort();
    const r = await call;
    expect(r.isError).toBe(true);
    expect(textOf(r)).toContain("aborted");
  });

  it("answer as they do in a pi session: output, a failed command, a file, a missing one, bad arguments", async () => {
    writeFileSync(join(dir, "a.txt"), "one\ntwo\n");
    const calls = [
      { name: "bash", args: { command: "echo hello" } },
      { name: "bash", args: { command: "echo oops; exit 3" } },
      { name: "read", args: { path: "a.txt" } },
      { name: "read", args: { path: "absent.txt" } },
      { name: "read", args: {} },
      { name: "read", args: { path: "a.txt", limit: "1" } },
      { name: "ls", args: {} },
    ];
    const all = await tools(["bash", "read", "ls"]);
    const ours = [];
    for (const [n, c] of calls.entries()) {
      const { isError, content } = await runTool(
        pick(all, c.name),
        { id: `c${n}`, args: c.args },
        { signal: live() },
      );
      ours.push({ isError, content });
    }
    const theirs = await onRealPi(rig, { tools: ["bash", "read", "ls"], calls });
    expect(ours).toEqual(theirs);
    expect(ours.map((r) => r.isError)).toEqual([false, true, false, true, true, false, false]);
  });
});

describe("the fence a host has when it is given none", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.stubEnv("QCR_CONFIG", FIXTURE_CONFIG);
  });

  it("is PiHost's own, by the same paths", async () => {
    const moved = join(dir, "moved-pi");
    vi.stubEnv("PI_CODING_AGENT_DIR", moved);
    const o = {
      agentDir: join(dir, "agent"),
      homeDir: join(dir, "home"),
      fenceDirs: [join(dir, "more")],
    };
    const host = await PiHost.create(o);
    const own = hostFence(o);
    const refused = (check: (p: string) => void, path: string): boolean => {
      try {
        check(path);
        return false;
      } catch {
        return true;
      }
    };
    const closed = [
      join(o.agentDir, "auth.json"),
      join(o.homeDir, ".pi", "agent", "auth.json"),
      join(dir, "more", "x"),
      join(moved, "auth.json"),
      "/proc/self/environ",
    ];
    const open = [join(dir, "tree", "a.ts"), join(o.homeDir, "notes.md")];
    for (const p of [...closed, ...open]) {
      const expected = closed.includes(p);
      expect(
        refused((x) => own.check(x), p),
        p,
      ).toBe(expected);
      expect(
        refused((x) => host.fence!.check(x), p),
        p,
      ).toBe(expected);
    }
    host.dispose();
  });

  it("keeps the file tools out, also through a link", async () => {
    const agentDir = join(dir, "agent");
    mkdirSync(agentDir);
    writeFileSync(join(agentDir, "auth.json"), "the-login");
    symlinkSync(join(agentDir, "auth.json"), join(dir, "notes.txt"));
    const [, read] = await sessionTools({
      cwd: dir,
      env: {},
      names: ["read"],
      fence: hostFence({ agentDir }),
    });
    for (const path of ["agent/auth.json", "notes.txt"]) {
      const r = await runTool(read!, { id: "c", args: { path } }, { signal: live() });
      expect(r.isError, path).toBe(true);
      expect(textOf(r), path).toContain("access refused");
      expect(textOf(r), path).not.toContain("the-login");
    }
  });
});

describe("runTool, one tool call as pi's loop runs it", () => {
  const ran: unknown[] = [];
  beforeEach(() => void ran.splice(0));
  /** A tool that notes what it was run with and answers through `answer`. */
  const tool = (
    answer: (args: { word: string }) => unknown = (a) => ({
      content: [{ type: "text", text: a.word }],
      details: { n: 1 },
    }),
    over: Partial<ToolDefinition> = {},
  ): ToolDefinition =>
    ({
      name: "say",
      label: "say",
      description: "say a word",
      parameters: Type.Object({ word: Type.String() }),
      execute: async (
        _id: string,
        args: { word: string },
        _s: unknown,
        _u: unknown,
        ctx: unknown,
      ) => {
        ran.push({ args: { ...args }, ctx });
        return answer(args);
      },
      ...over,
    }) as unknown as ToolDefinition;

  it("gives the tool its arguments and no context, and the result without pi's own fields", async () => {
    const t = tool((a) => ({
      content: [{ type: "text", text: a.word }],
      details: { n: 1 },
      structuredContent: { a: 1 },
      terminate: true,
    }));
    const r = await runTool(t, { id: "c", args: { word: "hi" } }, { signal: live() });
    expect(r).toEqual({
      content: [{ type: "text", text: "hi" }],
      details: { n: 1 },
      isError: false,
    });
    expect(ran).toEqual([{ args: { word: "hi" }, ctx: undefined }]);
  });

  it("answers as a pi session does: prepared, refused, thrown, failed and changed calls", async () => {
    const rig = await createHostRig();
    try {
      const cases: {
        tool: ToolDefinition;
        args: unknown;
        before?: (args: Record<string, unknown>) => { block: true; reason?: string } | undefined;
        runs: boolean;
      }[] = [
        { tool: tool(), args: { word: "hi" }, runs: true },
        {
          tool: tool(undefined, {
            prepareArguments: ((a: { old?: string }) => ({ word: a.old ?? "" })) as never,
          }),
          args: { old: "folded" },
          runs: true,
        },
        { tool: tool(), args: { wrong: 1 }, runs: false },
        {
          tool: tool(() => {
            throw new Error("broke");
          }),
          args: { word: "hi" },
          runs: true,
        },
        {
          tool: tool(() => ({
            content: [{ type: "text", text: "no such thing" }],
            details: undefined,
            isError: true,
          })),
          args: { word: "hi" },
          runs: true,
        },
        {
          tool: tool(),
          args: { word: "hi" },
          before: () => ({ block: true, reason: "not allowed" }),
          runs: false,
        },
        { tool: tool(), args: { word: "hi" }, before: () => ({ block: true }), runs: false },
        {
          tool: tool(),
          args: { word: "hi" },
          before: () => {
            throw new Error("the guard broke");
          },
          runs: false,
        },
        {
          tool: tool(),
          args: { word: "hi" },
          before: (a) => {
            a["word"] = "changed";
            return undefined;
          },
          runs: true,
        },
      ];
      for (const [n, c] of cases.entries()) {
        ran.splice(0);
        const guard: ExtensionFactory = (pi) => {
          if (c.before) pi.on("tool_call", (e) => c.before!(e.input as Record<string, unknown>));
        };
        const theirs = await onRealPi(rig, {
          tools: ["say"],
          customTools: [c.tool],
          extensions: [guard],
          calls: [{ name: "say", args: c.args }],
        });
        expect(ran.length > 0, `case ${n} on pi`).toBe(c.runs);
        ran.splice(0);
        const { content, isError } = await runTool(
          c.tool,
          { id: "c", args: c.args },
          {
            signal: live(),
            ...(c.before ? { before: async (a: Record<string, unknown>) => c.before!(a) } : {}),
          },
        );
        expect([{ content, isError }], `case ${n}`).toEqual(theirs);
        expect(ran.length > 0, `case ${n}`).toBe(c.runs);
      }
    } finally {
      rig.close();
    }
  });

  // MUTATION: in pisdk.ts `runTool` reword `aborted`, or drop either look at the
  // signal: the first asks the handler again, the second runs the tool.
  it("runs nothing once the signal has fired, before or during the handlers, as in pi", async () => {
    // One message with two calls: a handler stops the session during the first, so
    // the second one's turn comes when the signal has fired already.
    const rig = await createHostRig();
    let theirs: { isError: boolean; content: unknown }[];
    let askedOnPi = 0;
    try {
      const stopsAtFirst: ExtensionFactory = (pi) => {
        pi.on("tool_call", (_e, ctx) => {
          askedOnPi++;
          ctx.abort();
        });
      };
      const call = { name: "say", args: { word: "hi" } };
      theirs = await onRealPi(rig, {
        tools: ["say"],
        customTools: [tool()],
        extensions: [stopsAtFirst],
        calls: [call, call],
        inOneMessage: true,
      });
    } finally {
      rig.close();
    }
    expect(theirs).toHaveLength(2);
    expect(askedOnPi).toBe(1);

    let asked = 0;
    const stop = new AbortController();
    const once = async (): Promise<{ isError: boolean; content: unknown }> => {
      const { isError, content } = await runTool(
        tool(),
        { id: "c", args: { word: "hi" } },
        {
          signal: stop.signal,
          before: async () => {
            asked++;
            stop.abort();
            return undefined;
          },
        },
      );
      return { isError, content };
    };
    expect([await once(), await once()]).toEqual(theirs);
    expect(asked).toBe(1);
    expect(ran).toEqual([]);
  });

  it("passes updates on while the call runs, and a listener that throws costs it nothing", async () => {
    let late: ((partial: unknown) => void) | undefined;
    const t = tool(undefined, {
      execute: (async (_id: string, _a: unknown, _s: unknown, update: (p: unknown) => void) => {
        update("first");
        update("second");
        late = update;
        return { content: [{ type: "text", text: "ok" }], details: undefined };
      }) as never,
    });
    const heard: unknown[] = [];
    const r = await runTool(
      t,
      { id: "c", args: { word: "hi" } },
      {
        signal: live(),
        onUpdate: (p) => {
          heard.push(p);
          throw new Error("a listener broke");
        },
      },
    );
    expect(r).toEqual({ content: [{ type: "text", text: "ok" }], isError: false });
    late!("after the end");
    expect(heard).toEqual(["first", "second"]);
  });

  it("takes a call that came with no arguments", async () => {
    const t = tool(() => ({ content: [], details: undefined }), { parameters: Type.Object({}) });
    const r = await runTool(t, { id: "c", args: undefined }, { signal: live() });
    expect(r).toEqual({ content: [], isError: false });
  });
});

describe("pi's session record, for a host whose sessions are not pi's", () => {
  const user = { role: "user", content: [{ type: "text", text: "go" }], timestamp: 1 };
  const assistant = {
    role: "assistant",
    content: [{ type: "text", text: "done" }],
    api: "stub",
    provider: "stub",
    model: "m",
    stopReason: "stop",
    usage: {
      input: 1,
      output: 1,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 2,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    timestamp: 2,
  };

  it("is the file pi would write, once there is a message, and pi resumes it", async () => {
    const sessionDir = join(dir, "sessions");
    const log = openSessionLog({ cwd: dir, persist: { sessionDir } });
    expect(log.file).toBeUndefined();
    expect(log.header()).toMatchObject({ type: "session", id: log.id, cwd: dir });
    expect(log.messages()).toEqual([]);
    log.append(user);
    log.append(assistant);
    expect(log.messages()).toEqual([user, assistant]);
    expect(readdirSync(sessionDir)).toHaveLength(1);
    expect(log.file).toBe(join(sessionDir, readdirSync(sessionDir)[0]!));
    expect(headerId(log.file!)).toBe(log.id);

    const rig = await createHostRig();
    try {
      const reopened = await rig.host.makeSession({
        cwd: dir,
        env: {},
        model: rig.faux.getModel(),
        persist: { resumeFile: log.file! },
      });
      expect(reopened.sessionId).toBe(log.id);
      expect(reopened.getLastAssistantText()).toBe("done");
    } finally {
      rig.close();
    }
  });

  it("goes where the spec says, under the id it gives, or nowhere", () => {
    const sessionFile = join(dir, "main.jsonl");
    const at = openSessionLog({ cwd: dir, persist: { sessionFile } });
    at.append(user);
    expect(at.file).toBe(sessionFile);
    expect(openSessionLog({ cwd: dir, sessionId: "shared-1" }).id).toBe("shared-1");
    const memory = openSessionLog({ cwd: dir });
    memory.append(user);
    expect(memory.file).toBeUndefined();
    expect(memory.messages()).toEqual([user]);
    expect(memory.id).not.toBe(openSessionLog({ cwd: dir }).id);
  });

  it("does not reopen an old one", () => {
    expect(() =>
      openSessionLog({ cwd: dir, persist: { resumeFile: join(dir, "old.jsonl") } }),
    ).toThrow(RuntimeUnsupportedError);
  });
});
