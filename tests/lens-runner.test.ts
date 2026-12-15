// RunLens, the lens pass as an in-process SDK session. Everything here runs
// the real pi SDK on pi-ai's faux provider (no model, no network): the cap, the
// abort, the deadline and its second attempt, a dispose that leaves a sibling
// alone, the leaf guarantee and the containment of a throwing extension.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
  type SimpleStreamOptions,
  type TranscriptContext,
} from "@earendil-works/pi-ai";
import type { AgentSession, ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { createBashGuard } from "@quickchatai/pi-quickreview/extensions/bash-guard.js";
import { stateLeafTools } from "@quickchatai/pi-quickreview/extensions/lens.js";
import {
  createLensRunner,
  lensSemaphoreFor,
  type LensRunConfig,
} from "@quickchatai/pi-quickreview/src/engine/lens/runlens.js";
import { PASS_REPORT_MESSAGE } from "@quickchatai/pi-quickreview/src/engine/lens/deadline.js";
import { loadBuiltAgents } from "@quickchatai/pi-quickreview/src/engine/lens/registry.js";
import {
  LENS_LEAVES_LOAD_MEMORY,
  PASS_TIERS,
  buildAgents,
} from "@quickchatai/pi-quickreview/src/include.js";
import type { PassTier } from "@quickchatai/pi-quickreview/src/types.js";
import { HEAVY_TIMEOUT_MS } from "./helpers/suite-timeouts.js";
import { lensLogName, readLiveEvents } from "@quickchatai/pi-quickreview/src/live/events.js";
import { createLiveWriter } from "@quickchatai/pi-quickreview/src/live/writer.js";
import { parseLedger } from "@quickchatai/pi-quickreview/src/lensresult.js";
import { PiHost } from "@quickchatai/pi-quickreview/src/engine/pisdk.js";
import { ROUTABLE_FAUX_MODEL, routableFaux } from "./helpers/priced-faux.js";
import {
  FakeTransport,
  createHostRig,
  useOfflineGuard,
  waitFor,
  type HostRig,
} from "./pi-canary/harness.js";

useOfflineGuard();

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

let rig: HostRig;
let dir: string;
let sessions: AgentSession[];
let unhandled: unknown[];
const onUnhandled = (reason: unknown): void => {
  unhandled.push(reason);
};

const agentFile = (name: string, tools: string): string =>
  `---\nname: ${name}\ndescription: ${name} lens\nmodel: faux/faux-1\ntools: ${tools}\n---\nYou are ${name}. Report findings.\n`;

beforeEach(async () => {
  rig = await createHostRig();
  dir = mkdtempSync(join(tmpdir(), "lens-runner-"));
  mkdirSync(join(dir, "agents"));
  writeFileSync(join(dir, "agents", "pass-a.md"), agentFile("pass-a", "read, bash"));
  writeFileSync(join(dir, "agents", "pass-b.md"), agentFile("pass-b", "read, bash, grep"));
  writeFileSync(join(dir, "agents", "pass-nester.md"), agentFile("pass-nester", "read, lens_wave"));
  sessions = [];
  unhandled = [];
  process.on("unhandledRejection", onUnhandled);
  // Keep every session the host makes, to read what it carried after the run.
  const real = rig.host.makeSession.bind(rig.host);
  vi.spyOn(rig.host, "makeSession").mockImplementation(async (spec) => {
    const s = await real(spec);
    sessions.push(s);
    return s;
  });
});

afterEach(async () => {
  await sleep(20);
  process.off("unhandledRejection", onUnhandled);
  vi.restoreAllMocks();
  rig.close();
  rmSync(dir, { recursive: true, force: true });
  expect(unhandled, "no unhandled rejection escaped a lens").toEqual([]);
});

const guard = (): ExtensionFactory =>
  createBashGuard({ sandboxRoot: dir, replay: false, secretDirs: [] });

function config(over: Partial<LensRunConfig> = {}): LensRunConfig {
  return {
    host: rig.host,
    permits: 4,
    registry: loadBuiltAgents(join(dir, "agents")),
    cwd: dir,
    env: { PATH: process.env["PATH"], HOME: dir },
    bashGuard: guard(),
    // The production gate (lensRunConfigFromEnv's): a state-machine family
    // variant whose line names state_explore holds it, no other lens does.
    leafTools: stateLeafTools(dir, process.env["PATH"] ?? ""),
    ledgerPath: join(dir, "round", "lens-ledger.jsonl"),
    ...over,
  };
}

const ledger = () => parseLedger(readFileSync(join(dir, "round", "lens-ledger.jsonl"), "utf8"));

/** A faux reply that waits for the abort signal (a pass that never answers). */
const hang =
  (seen?: (o: SimpleStreamOptions | undefined) => void) =>
  async (_c: TranscriptContext, options: SimpleStreamOptions | undefined) => {
    seen?.(options);
    await new Promise<void>((resolve) => {
      const s = options?.signal;
      if (!s || s.aborted) return resolve();
      s.addEventListener("abort", () => resolve(), { once: true });
    });
    return fauxAssistantMessage("late");
  };

/** A first attempt that reads a file, then never answers again: the model has
 * answered once when the deadline ends it. */
const readsThenHangs = (seen?: (o: SimpleStreamOptions | undefined) => void) => [
  () =>
    fauxAssistantMessage([fauxToolCall("read", { path: join(dir, "absent.txt") })], {
      stopReason: "toolUse",
    }),
  hang(seen),
];

/** The text of the last user message of a request: what the session was just
 * sent. */
const lastUserText = (c: TranscriptContext): string => {
  const users = c.messages.filter((m) => m.role === "user");
  const content = (users[users.length - 1]?.content ?? []) as unknown;
  return Array.isArray(content)
    ? content.map((part: { text?: string }) => part.text ?? "").join("")
    : String(content);
};

describe("[runLens] the cap", () => {
  it("never has more passes in flight than the host's permits, and frees every permit", async () => {
    let inFlight = 0;
    let peak = 0;
    rig.faux.setResponses(
      Array.from({ length: 6 }, () => async () => {
        peak = Math.max(peak, ++inFlight);
        await sleep(25);
        inFlight--;
        return fauxAssistantMessage("found nothing");
      }),
    );
    const runner = createLensRunner(config({ permits: 2 }));
    const runs = await Promise.all(
      Array.from({ length: 6 }, (_, i) => runner.run({ agent: "pass-a", task: `row ${i}` })),
    );
    expect(peak).toBe(2);
    expect(runs.every((r) => r.result.exitCode === 0 && r.text === "found nothing")).toBe(true);
    expect(lensSemaphoreFor(rig.host, 2).held).toBe(0);
    expect(runner.liveSessions()).toBe(0);
  });

  it("is one cap per host: a second runner shares it, and a different number is refused", async () => {
    let inFlight = 0;
    let peak = 0;
    rig.faux.setResponses(
      Array.from({ length: 4 }, () => async () => {
        peak = Math.max(peak, ++inFlight);
        await sleep(25);
        inFlight--;
        return fauxAssistantMessage("ok");
      }),
    );
    const one = createLensRunner(config({ permits: 1 }));
    const two = createLensRunner(
      config({ permits: 1, ledgerPath: join(dir, "round", "other.jsonl") }),
    );
    expect(() => createLensRunner(config({ permits: 3 }))).toThrow(/one cap per host/);
    await Promise.all([
      one.run({ agent: "pass-a", task: "1" }),
      two.run({ agent: "pass-a", task: "2" }),
      one.run({ agent: "pass-b", task: "3" }),
      two.run({ agent: "pass-b", task: "4" }),
    ]);
    expect(peak).toBe(1);
  });
});

describe("[runLens] a pass", () => {
  it("is built the native way: the body appended, context files as data, unique ids", async () => {
    rig.faux.setResponses([() => fauxAssistantMessage("a"), () => fauxAssistantMessage("b")]);
    const runner = createLensRunner(
      config({ agentsFiles: [{ path: join(dir, "AGENTS.md"), content: "REVIEWER-STUB-TEXT" }] }),
    );
    const [a, b] = await Promise.all([
      runner.run({ agent: "pass-a", task: "t1" }),
      runner.run({ agent: "pass-a", task: "t2" }),
    ]);
    expect(sessions).toHaveLength(2);
    expect(new Set(sessions.map((s) => s.sessionId)).size).toBe(2);
    for (const s of sessions) {
      expect(s.systemPrompt).toContain("You are pass-a. Report findings.");
      expect(s.systemPrompt).toContain("REVIEWER-STUB-TEXT");
      expect(s.sessionFile).toBeUndefined();
    }
    expect(existsSync(join(dir, "AGENTS.md")), "nothing is written into the cwd").toBe(false);
    const asked = (r: typeof a): string =>
      JSON.stringify(r.result.messages.find((m) => m.role === "user")?.content);
    expect(asked(a)).toContain("Task: t1");
    expect(asked(b)).toContain("Task: t2");
  });

  // pi 1.5's default goes on warming a settled session's cache for up to 30
  // minutes: requests no round asked for, on a cost nothing here counts.
  // MUTATION: drop `cacheWarming: "streaming"` from PiHost.settings
  // (pisdk.ts) — a session takes pi's default, "idle"; this fails.
  it("warms its cache while it streams and no longer", async () => {
    rig.faux.setResponses([fauxAssistantMessage("done")]);
    const runner = createLensRunner(config());
    await runner.run({ agent: "pass-a", task: "go" });
    expect(sessions).toHaveLength(1);
    expect(sessions[0]!.settingsManager.getCacheWarmingMode()).toBe("streaming");
  });

  it("is read: text, usage, stop reason and timestamped messages, with one ledger line", async () => {
    rig.faux.setResponses([() => fauxAssistantMessage("the answer")]);
    const runner = createLensRunner(config());
    const { result, text } = await runner.run({ agent: "pass-a", task: "go" });
    expect(text).toBe("the answer");
    expect(result).toMatchObject({ agent: "pass-a", exitCode: 0, stopReason: "stop" });
    expect(result.id).toBeTruthy();
    expect(result.messages.map((m) => m.role)).toEqual(["user", "assistant"]);
    expect(result.messages.every((m) => typeof m.timestamp === "number")).toBe(true);
    expect(result.usage.output).toBeGreaterThan(0);
    const lines = ledger();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ kind: "lens", id: result.id, agent: "pass-a", exitCode: 0 });
    expect(lines[0]?.usage).toEqual(result.usage);
  });

  it("writes its lifecycle to the round-progress log through the shared writer", async () => {
    rig.faux.setResponses([() => fauxAssistantMessage("ok"), () => fauxAssistantMessage("ok")]);
    const logPath = join(dir, "state", "round-progress", "pr-7.jsonl");
    const runner = createLensRunner(
      config({
        progress: {
          logPath,
          pr: 7,
          session: "pr-7",
          runStartedAt: "2026-10-19T00:00:00.000Z",
          commandId: "c1",
        },
      }),
    );
    const { result } = await runner.run({ agent: "pass-a", task: "go" });
    const bad = await runner.run({ agent: "pass-zzz", task: "go" });
    const lines = readFileSync(logPath, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(lines.map((l) => l["event"])).toEqual(["pass_start", "pass_end"]);
    expect(lines[0]).toMatchObject({
      pr: 7,
      session: "pr-7",
      command_id: "c1",
      execution_id: result.id,
      agent: "pass-a",
    });
    expect(lines[1]).toMatchObject({ execution_id: result.id, status: "completed" });
    expect(bad.result.exitCode, "an unknown agent never started").toBe(1);
  });

  it("logs the pass's own session to lens-<id>.jsonl when given a live sink", async () => {
    rig.faux.setResponses([() => fauxAssistantMessage("found nothing")]);
    const writer = createLiveWriter({ dir: join(dir, "live") });
    const runner = createLensRunner(
      config({
        live: (id, agent) =>
          writer.lens(id, { key: "pr-7", round: 1, pr: 7, session: "pr-7", agent }),
      }),
    );
    const { result } = await runner.run({ agent: "pass-a", task: "go" });
    const events = readLiveEvents(join(dir, "live", lensLogName(result.id!))).events;
    expect(events[0]).toMatchObject({
      type: "session_start",
      stream: "lens",
      lens_id: result.id,
      agent: "pass-a",
    });
    expect(events.map((e) => e.type)).toEqual(
      expect.arrayContaining(["agent_start", "message_end", "agent_settled"]),
    );
    expect(events.map((e) => e.seq)).toEqual(events.map((_, i) => i + 1));
  });

  it("a live sink that cannot be made costs the pass nothing", async () => {
    rig.faux.setResponses([() => fauxAssistantMessage("ok")]);
    const runner = createLensRunner(
      config({
        live: () => {
          throw new Error("no disk");
        },
        warn: () => {},
      }),
    );
    expect((await runner.run({ agent: "pass-a", task: "go" })).result.exitCode).toBe(0);
  });

  it("a failed provider turn is a failed lens, with its ledger line", async () => {
    rig.faux.setResponses([
      () => fauxAssistantMessage("", { stopReason: "error", errorMessage: "529 overloaded" }),
    ]);
    const runner = createLensRunner(config());
    const { result } = await runner.run({ agent: "pass-a", task: "go" });
    expect(result).toMatchObject({
      exitCode: 1,
      stopReason: "error",
      errorMessage: "529 overloaded",
    });
    expect(ledger()[0]).toMatchObject({ exitCode: 1, stopReason: "error" });
  });
});

// An unpinned tier's agent file carries no `model:` line. Such a pass runs on
// the model the host resolved for the run, and says which.
describe("[runLens] a lens that names no model runs on the host's route", () => {
  const ROUTE_SPEC = `faux/${ROUTABLE_FAUX_MODEL.id}`;
  /** An agent file as an unpinned tier is built: no `model:`, a `thinking:`. */
  const unpinned = (name: string, extra = ""): string =>
    `---\nname: ${name}\ndescription: ${name} lens\ntools: read\nthinking: low\n${extra}---\nYou are ${name}.\n`;
  const hosts: PiHost[] = [];
  /** What each session the host made was asked for. */
  let asked: Array<{ model: unknown; thinkingLevel: unknown; sessionId: unknown }>;

  /** A host whose only provider is a faux one. `routable`: its first model
   * is one the pick rule accepts, so the host has a route. Its environment
   * holds no key: the developer's own never count. */
  async function routedHost(routable: boolean) {
    const faux = routable ? routableFaux() : fauxProvider();
    const host = await PiHost.create({
      agentDir: join(dir, `agent-${hosts.length}`),
      authEnv: {},
      settings: { compaction: { enabled: false }, retry: { enabled: false } },
      configureModels: (runtime) => runtime.registerNativeProvider(faux.provider),
    });
    hosts.push(host);
    const real = host.makeSession.bind(host);
    vi.spyOn(host, "makeSession").mockImplementation(async (spec) => {
      asked.push({
        model: spec.model,
        thinkingLevel: spec.thinkingLevel,
        sessionId: spec.sessionId,
      });
      return real(spec);
    });
    return { host, faux };
  }

  beforeEach(() => {
    asked = [];
    writeFileSync(join(dir, "agents", "pass-free.md"), unpinned("pass-free"));
    writeFileSync(join(dir, "agents", "pass-free-b.md"), unpinned("pass-free-b"));
    // A file an older build left: `model:` holds a level and no model.
    writeFileSync(
      join(dir, "agents", "pass-level.md"),
      `---\nname: pass-level\ndescription: level lens\nmodel: :high\ntools: read\n---\nYou are pass-level.\n`,
    );
  });
  afterEach(() => {
    for (const h of hosts.splice(0)) h.dispose();
  });

  // MUTATION: restore the refusal of an agent with no model in attemptsOf
  // (`names no model and the run has no default`) — this fails.
  // MUTATION: pass `model: on.spec` to the session for a routed pass — the
  // "asked for no model" assertion fails.
  it("the session is asked for no model, runs on the route's, and the pass reports the route's spec", async () => {
    const { host, faux } = await routedHost(true);
    faux.setResponses([() => fauxAssistantMessage("routed answer")]);
    const runner = createLensRunner(config({ host }));
    const { result, text } = await runner.run({ agent: "pass-free", task: "go" });
    expect(result.errorMessage).toBeUndefined();
    expect(text).toBe("routed answer");
    expect(result).toMatchObject({ agent: "pass-free", exitCode: 0 });
    // The model the provider answered as is the route's.
    expect(result.model).toContain(ROUTABLE_FAUX_MODEL.id);
    expect(asked).toHaveLength(1);
    expect(asked[0]!.model, "the session spec names no model").toBeUndefined();
    expect(asked[0]!.thinkingLevel).toBe("low");
    // What the provider was asked is the route's model.
    expect(faux.state.callCount).toBe(1);
    const routed = await host.route();
    expect(routed.ok && routed.route.spec).toBe(ROUTE_SPEC);
    expect(ledger()).toHaveLength(1);
    expect(ledger()[0]).toMatchObject({ kind: "lens", agent: "pass-free", exitCode: 0 });
  });

  it("a failed routed pass reports the route's spec, never 'unknown'", async () => {
    const { host, faux } = await routedHost(true);
    faux.setResponses([
      () => fauxAssistantMessage("", { stopReason: "error", errorMessage: "529 overloaded" }),
    ]);
    const runner = createLensRunner(config({ host }));
    // A pass whose session cannot be built never reaches the provider: its
    // envelope's model is what the runner says, which is the route's spec.
    vi.mocked(host.makeSession).mockImplementationOnce(async () => {
      throw new Error("no session today");
    });
    const broken = await runner.run({ agent: "pass-free", task: "go" });
    expect(broken.result).toMatchObject({ exitCode: 1, model: ROUTE_SPEC });
    expect(broken.result.errorMessage).toMatch(/no session today/);
    const failed = await runner.run({ agent: "pass-free", task: "go" });
    expect(failed.result).toMatchObject({ exitCode: 1, errorMessage: "529 overloaded" });
  });

  // MUTATION: call config.host.route() in every pass instead of once per
  // runner — the call count fails.
  it("asks the host for its route once, however many passes need it", async () => {
    const { host, faux } = await routedHost(true);
    faux.setResponses([
      () => fauxAssistantMessage("1"),
      () => fauxAssistantMessage("2"),
      () => fauxAssistantMessage("3"),
    ]);
    // The runner's own asks, apart from the host's: the host reads its route
    // again (memoised) for every session it makes.
    let runnerAsks = 0;
    const seen = new Proxy(host, {
      get(target, key) {
        if (key === "route")
          return () => {
            runnerAsks++;
            return target.route();
          };
        const value: unknown = Reflect.get(target, key, target);
        return typeof value === "function"
          ? (value as (...a: unknown[]) => unknown).bind(target)
          : value;
      },
    });
    const runner = createLensRunner(config({ host: seen }));
    const runs = await Promise.all([
      runner.run({ agent: "pass-free", task: "a" }),
      runner.run({ agent: "pass-free-b", task: "b" }),
      runner.run({ agent: "pass-free", task: "c" }),
    ]);
    expect(runs.map((r) => r.result.exitCode)).toEqual([0, 0, 0]);
    expect(runnerAsks).toBe(1);
    expect(asked.map((a) => a.model)).toEqual([undefined, undefined, undefined]);
  });

  // The cache group is per model: routed passes share the route's group, and
  // so one session id.
  // MUTATION: join no group for a pass with no model of its own (the old
  // `modelSpec !== undefined` guard) — each pass gets an id of its own and
  // this fails.
  it("routed passes share one cache group, keyed by the route's spec", async () => {
    const { host, faux } = await routedHost(true);
    faux.setResponses([() => fauxAssistantMessage("1"), () => fauxAssistantMessage("2")]);
    const runner = createLensRunner(config({ host, cache: { size: 4, staggerMs: 0 } }));
    const [a, b] = await Promise.all([
      runner.run({ agent: "pass-free", task: "a" }),
      runner.run({ agent: "pass-free-b", task: "b" }),
    ]);
    expect([a.result.exitCode, b.result.exitCode]).toEqual([0, 0]);
    expect(asked).toHaveLength(2);
    expect(typeof asked[0]!.sessionId).toBe("string");
    expect(asked[1]!.sessionId).toBe(asked[0]!.sessionId);
  });

  it("an agent whose model field holds only a level is routed too, at that level", async () => {
    const { host, faux } = await routedHost(true);
    faux.setResponses([() => fauxAssistantMessage("ok")]);
    const runner = createLensRunner(config({ host }));
    const { result } = await runner.run({ agent: "pass-level", task: "go" });
    expect(result.errorMessage).toBeUndefined();
    expect(result.exitCode).toBe(0);
    expect(asked[0]).toMatchObject({ model: undefined, thinkingLevel: "high" });
  });

  it("a pinned agent beside a routed one keeps its own model", async () => {
    const { host, faux } = await routedHost(true);
    writeFileSync(
      join(dir, "agents", "pass-pinned.md"),
      `---\nname: pass-pinned\ndescription: pinned lens\nmodel: ${ROUTE_SPEC}:medium\ntools: read\n---\nYou are pass-pinned.\n`,
    );
    faux.setResponses([() => fauxAssistantMessage("ok")]);
    const runner = createLensRunner(config({ host }));
    const { result } = await runner.run({ agent: "pass-pinned", task: "go" });
    expect(result.exitCode).toBe(0);
    expect(asked[0]).toMatchObject({ model: ROUTE_SPEC, thinkingLevel: "medium" });
  });

  // MUTATION: swallow a refused route and make the session anyway — the
  // "no session" assertion fails, and the error is pi's, not the refusal's.
  it("a host with no route fails the pass with the refusal's words, and makes no session", async () => {
    // The plain faux model does not reason: the pick rule accepts none of the
    // host's models, so it has a credential and no route.
    const { host } = await routedHost(false);
    const routed = await host.route();
    expect(routed.ok).toBe(false);
    const runner = createLensRunner(config({ host }));
    const first = await runner.run({ agent: "pass-free", task: "go" });
    const second = await runner.run({ agent: "pass-free-b", task: "go" });
    for (const { result } of [first, second]) {
      expect(result.exitCode).toBe(1);
      expect(result.stopReason).toBe("error");
      expect(result.errorMessage).toMatch(/none of (its|their) models|no model/i);
      expect(result.errorMessage).not.toMatch(/names no model and the run has no default/);
    }
    expect(asked, "no session is made for a pass with no route").toEqual([]);
    expect(runner.liveSessions()).toBe(0);
    // Each failed pass still has its ledger line, and its permit came back.
    expect(ledger().map((l) => l.exitCode)).toEqual([1, 1]);
    expect(lensSemaphoreFor(host, 4).held).toBe(0);
  });
});

describe("[runLens] abort and deadline", () => {
  it("a caller's abort reaches the child: the turn is cut, the result says aborted, the permit returns", async () => {
    let started: () => void;
    const running = new Promise<void>((r) => (started = r));
    let signalSeen: AbortSignal | undefined;
    rig.faux.setResponses([
      hang((o) => {
        signalSeen = o?.signal;
        started();
      }),
    ]);
    const runner = createLensRunner(config({ permits: 1 }));
    const ac = new AbortController();
    const run = runner.run({ agent: "pass-a", task: "go", signal: ac.signal });
    await running;
    ac.abort();
    const { result } = await run;
    expect(signalSeen?.aborted).toBe(true);
    expect(result).toMatchObject({ exitCode: 1, stopReason: "aborted" });
    expect(lensSemaphoreFor(rig.host, 1).held).toBe(0);
    expect(runner.liveSessions()).toBe(0);
    expect(ledger()).toHaveLength(1);
  });

  it("an abort before the pass starts never builds a session", async () => {
    const runner = createLensRunner(config());
    const ac = new AbortController();
    ac.abort();
    const { result } = await runner.run({ agent: "pass-a", task: "go", signal: ac.signal });
    expect(result).toMatchObject({ exitCode: 1, stopReason: "aborted" });
    expect(sessions).toHaveLength(0);
  });

  // A session the model never answered in has read nothing: asked to report,
  // it would answer for a review it never did.
  // MUTATION: drop `hasAnswer(reading.messages)` from the condition that keeps
  // the session in runlens.ts — the session that read nothing is asked to
  // report, one session is made and both requests carry its id; this fails.
  it("a first attempt the model never answered is retried ONCE on a fresh session, and the retry's answer stands", async () => {
    const asked: { id: string | undefined; text: string }[] = [];
    rig.faux.setResponses([
      async (c, o) => {
        asked.push({ id: o?.sessionId, text: lastUserText(c) });
        return hang()(c, o);
      },
      async (c, o) => {
        asked.push({ id: o?.sessionId, text: lastUserText(c) });
        return fauxAssistantMessage("second time lucky");
      },
    ]);
    const runner = createLensRunner(config({ deadlineMs: 60 }));
    const { result, text } = await runner.run({ agent: "pass-a", task: "go" });
    expect(text).toBe("second time lucky");
    expect(result.exitCode).toBe(0);
    expect(result.timedOut).toBeUndefined();
    expect(asked.map((a) => a.text)).toEqual(["Task: go", "Task: go"]);
    expect(asked[0]!.id).not.toBe(asked[1]!.id);
    expect(sessions).toHaveLength(2);
    expect(ledger()).toHaveLength(1);
  });

  // MUTATION: make a fresh session on the second attempt (never assign
  // `kept.session` in runlens.ts's attempt) — two sessions are made and the
  // second is sent the task again, not the report message; this fails.
  // MUTATION: add a session's spend at the end of each attempt as well as in
  // `close` — the pass reports more than its one session spent; this fails.
  it(
    "a pass out of time is asked to report on the session it has, and that answer stands",
    { timeout: HEAVY_TIMEOUT_MS },
    async () => {
      const transport = new FakeTransport();
      transport.attach();
      try {
        const asked: { id: string | undefined; text: string }[] = [];
        rig.faux.setResponses([
          ...readsThenHangs(),
          async (c, o) => {
            asked.push({ id: o?.sessionId, text: lastUserText(c) });
            return fauxAssistantMessage("what I have so far");
          },
        ]);
        const runner = createLensRunner(config({ deadlineMs: 250 }));
        const { result, text } = await runner.run({ agent: "pass-a", task: "go" });
        expect(text).toBe("what I have so far");
        expect(result.exitCode).toBe(0);
        expect(result.timedOut).toBeUndefined();
        expect(rig.host.makeSession).toHaveBeenCalledTimes(1);
        const [only] = sessions as [AgentSession];
        expect(asked).toEqual([{ id: only.sessionId, text: PASS_REPORT_MESSAGE }]);
        // One session served both attempts: its spend is the pass's, once,
        // and it was disposed once.
        expect(result.usage.output).toBeGreaterThan(0);
        expect(result.usage.output).toBe(only.getSessionStats().tokens.output);
        expect(transport.cleanups).toEqual([only.sessionId]);
        expect(runner.liveSessions()).toBe(0);
        expect(ledger()).toHaveLength(1);
      } finally {
        transport.detach();
      }
    },
  );

  // MUTATION: close the kept session at the end of the first attempt too
  // (drop `o = undefined` after `kept.session = o` in runlens.ts) — the
  // session is disposed twice; this fails.
  it(
    "a pass asked to report that runs out of time again has timed out, and its one session is disposed once",
    { timeout: HEAVY_TIMEOUT_MS },
    async () => {
      const transport = new FakeTransport();
      transport.attach();
      try {
        const asked: string[] = [];
        rig.faux.setResponses([
          ...readsThenHangs(),
          async (c, o) => {
            asked.push(lastUserText(c));
            return hang()(c, o);
          },
          fauxAssistantMessage("never asked for"),
        ]);
        const runner = createLensRunner(config({ permits: 1, deadlineMs: 250 }));
        const { result } = await runner.run({ agent: "pass-a", task: "go" });
        expect(result).toMatchObject({ exitCode: 1, timedOut: true });
        expect(result.errorMessage).toMatch(
          /^pass pass-a timed out after .* min \(retried once\)$/,
        );
        expect(asked).toEqual([PASS_REPORT_MESSAGE]);
        expect(rig.host.makeSession).toHaveBeenCalledTimes(1);
        const [only] = sessions as [AgentSession];
        expect(transport.cleanups).toEqual([only.sessionId]);
        expect(lensSemaphoreFor(rig.host, 1).held).toBe(0);
        expect(runner.liveSessions()).toBe(0);
        expect(ledger()[0]).toMatchObject({ timedOut: true, exitCode: 1 });
      } finally {
        transport.detach();
      }
    },
  );

  // MUTATION: return the refused prompt's failure as the pass's (drop the
  // `close(o); o = undefined` fallback in runlens.ts's attempt) — the pass
  // fails with "the session is gone" and no second session is made; this fails.
  it(
    "a session that refuses the report prompt is closed, and ONE fresh session's answer stands",
    { timeout: HEAVY_TIMEOUT_MS },
    async () => {
      const transport = new FakeTransport();
      transport.attach();
      try {
        const asked: string[] = [];
        const refused: unknown[][] = [];
        rig.faux.setResponses([
          // From its second request on, the first session takes no new prompt.
          ...readsThenHangs(() => {
            vi.spyOn(sessions[0]!, "prompt").mockImplementation(async (...args) => {
              refused.push(args);
              throw new Error("the session is gone");
            });
          }),
          async (c) => {
            asked.push(lastUserText(c));
            return fauxAssistantMessage("fresh answer");
          },
        ]);
        const runner = createLensRunner(config({ deadlineMs: 250 }));
        const { result, text } = await runner.run({ agent: "pass-a", task: "go" });
        expect(text).toBe("fresh answer");
        expect(result.exitCode).toBe(0);
        expect(result.timedOut).toBeUndefined();
        expect(refused).toEqual([[PASS_REPORT_MESSAGE]]);
        expect(asked).toEqual(["Task: go"]);
        expect(rig.host.makeSession).toHaveBeenCalledTimes(2);
        const [first, second] = sessions as [AgentSession, AgentSession];
        expect(transport.cleanups).toEqual([first.sessionId, second.sessionId]);
        expect(result.usage.output).toBe(
          first.getSessionStats().tokens.output + second.getSessionStats().tokens.output,
        );
        expect(runner.liveSessions()).toBe(0);
      } finally {
        transport.detach();
      }
    },
  );

  // MUTATION: retry an attempt that threw before the timer fired (drop
  // `|| !timer.signal.aborted` from the rethrow in runUnderDeadline's catch) —
  // a second session is made and answers; this fails.
  it("a host that cannot make the first attempt's session fails the pass: no second attempt", async () => {
    vi.mocked(rig.host.makeSession).mockRejectedValueOnce(new Error("extension factory exploded"));
    rig.faux.setResponses([fauxAssistantMessage("never asked for")]);
    const runner = createLensRunner(config({ deadlineMs: 60_000 }));
    const { result } = await runner.run({ agent: "pass-a", task: "go" });
    expect(result).toMatchObject({ exitCode: 1, stopReason: "error" });
    expect(result.errorMessage).toBe("lens session failed: extension factory exploded");
    expect(result.timedOut).toBeUndefined();
    expect(rig.host.makeSession).toHaveBeenCalledTimes(1);
    expect(runner.liveSessions()).toBe(0);
  });

  // MUTATION: in runUnderDeadline, drop both checks of the caller's signal (the
  // `callerSignal?.throwIfAborted()` at the top of the loop and
  // `callerSignal?.aborted ||` in the catch) — the pass its caller ended gets a
  // second attempt and answers as timed out; this fails.
  it("a caller's abort under a deadline ends the pass: no report is asked for, no second attempt", async () => {
    const transport = new FakeTransport();
    transport.attach();
    try {
      let started!: () => void;
      const running = new Promise<void>((r) => (started = r));
      const asked: string[] = [];
      rig.faux.setResponses([
        ...readsThenHangs(() => started()),
        async (c) => {
          asked.push(lastUserText(c));
          return fauxAssistantMessage("never asked for");
        },
      ]);
      const runner = createLensRunner(config({ permits: 1, deadlineMs: 60_000 }));
      const ac = new AbortController();
      const run = runner.run({ agent: "pass-a", task: "go", signal: ac.signal });
      await running;
      ac.abort();
      const { result } = await run;
      expect(result).toMatchObject({ exitCode: 1, stopReason: "aborted" });
      expect(result.timedOut).toBeUndefined();
      expect(asked).toEqual([]);
      expect(rig.host.makeSession).toHaveBeenCalledTimes(1);
      const [only] = sessions as [AgentSession];
      expect(transport.cleanups).toEqual([only.sessionId]);
      expect(lensSemaphoreFor(rig.host, 1).held).toBe(0);
      expect(runner.liveSessions()).toBe(0);
    } finally {
      transport.detach();
    }
  });

  // A pass's first turn is its first request's. The attempt the deadline cut
  // has none to report, and the retry's is no stand-in: it may read what the
  // first attempt left in the cache.
  // MUTATION: take the first turn of any attempt while none is known
  // (`seen.turn1 === undefined` for `attemptsRead === 1` in runlens.ts) — the
  // retry's usage is recorded as the pass's first turn; this fails.
  it("a pass whose first attempt the deadline cut has no first turn: the retry's is not taken for it", async () => {
    rig.faux.setResponses([hang(() => {}), async () => fauxAssistantMessage("second time lucky")]);
    const runner = createLensRunner(config({ deadlineMs: 60 }));
    const { result } = await runner.run({ agent: "pass-a", task: "go" });
    expect(result.exitCode).toBe(0);
    const [line] = ledger();
    expect(line!.usage.input + line!.usage.output).toBeGreaterThan(0);
    expect(line!.turn1).toBeUndefined();
  });

  it("times out after the second attempt, once, with the timeout named and the permit back", async () => {
    let calls = 0;
    rig.faux.setResponses(
      Array.from({ length: 4 }, () =>
        hang(() => {
          calls++;
        }),
      ),
    );
    const runner = createLensRunner(config({ permits: 1, deadlineMs: 60 }));
    const { result } = await runner.run({ agent: "pass-a", task: "go" });
    expect(calls).toBe(2);
    expect(result).toMatchObject({ exitCode: 1, timedOut: true });
    expect(result.errorMessage).toMatch(/^pass pass-a timed out after .* min \(retried once\)$/);
    expect(lensSemaphoreFor(rig.host, 1).held).toBe(0);
    expect(ledger()[0]).toMatchObject({ timedOut: true, exitCode: 1 });
  });

  // MUTATION: stop feeding the session's events to the ProviderRetryWatch in
  // runlens.ts — a pass the deadline ended while pi retried a 429 records a
  // bare timeout, losing the provider's evidence; this fails.
  it("a pass the deadline ends while pi retries the provider names the provider's error", async () => {
    const retrying = await createHostRig({
      settings: {
        compaction: { enabled: false },
        retry: { enabled: true, maxRetries: 10, baseDelayMs: 2_000 },
      },
    });
    try {
      retrying.faux.setResponses(
        Array.from({ length: 4 }, () =>
          fauxAssistantMessage("", {
            stopReason: "error",
            errorMessage: "429 Too Many Requests: rate limit reached",
          }),
        ),
      );
      const runner = createLensRunner(config({ host: retrying.host, deadlineMs: 60 }));
      const { result } = await runner.run({ agent: "pass-a", task: "go" });
      expect(result).toMatchObject({ exitCode: 1, timedOut: true });
      expect(result.errorMessage).toMatch(
        /^pass pass-a timed out after .* min \(retried once\) while the provider was failing: 429 Too Many Requests/,
      );
    } finally {
      retrying.close();
    }
  });

  // MUTATION: drop the message_end branch from ProviderRetryWatch.feed — the
  // replacement attempt answered the provider, then timed out on its own, and
  // its timeout still names the first attempt's 429; this fails.
  it("a replacement attempt the provider answered times out bare, not on the first attempt's error", async () => {
    const retrying = await createHostRig({
      settings: {
        compaction: { enabled: false },
        retry: { enabled: true, maxRetries: 10, baseDelayMs: 2_000 },
      },
    });
    try {
      retrying.faux.setResponses([
        // The first attempt: a 429 pi is still retrying when the deadline ends it.
        () =>
          fauxAssistantMessage("", {
            stopReason: "error",
            errorMessage: "429 Too Many Requests: rate limit reached",
          }),
        // The replacement: the provider answers with a tool call, then the pass hangs.
        () =>
          fauxAssistantMessage([fauxToolCall("read", { path: join(dir, "absent.txt") })], {
            stopReason: "toolUse",
          }),
        ...Array.from({ length: 3 }, () => hang()),
      ]);
      const runner = createLensRunner(config({ host: retrying.host, deadlineMs: 300 }));
      const { result } = await runner.run({ agent: "pass-a", task: "go" });
      expect(result).toMatchObject({ exitCode: 1, timedOut: true });
      expect(result.errorMessage).toMatch(/^pass pass-a timed out after .* min \(retried once\)$/);
    } finally {
      retrying.close();
    }
  });
});

describe("[runLens] isolation", () => {
  it("disposing a finished pass A leaves sibling B streaming on its own session id", async () => {
    const transport = new FakeTransport();
    transport.attach();
    try {
      let releaseB!: () => void;
      const gate = new Promise<void>((r) => (releaseB = r));
      const order: string[] = [];
      rig.faux.setResponses([
        async (_c, o) => {
          transport.open(o?.sessionId);
          order.push("A");
          return fauxAssistantMessage("a done");
        },
        async (_c, o) => {
          transport.open(o?.sessionId);
          order.push("B");
          await gate;
          return fauxAssistantMessage("b done");
        },
      ]);
      const runner = createLensRunner(config());
      const a = runner.run({ agent: "pass-a", task: "a" });
      await waitFor(() => order.includes("A"));
      const b = runner.run({ agent: "pass-b", task: "b" });
      await waitFor(() => order.includes("B"));
      expect((await a).text).toBe("a done");
      const [sa, sb] = sessions as [AgentSession, AgentSession];
      expect(transport.cleanups).toEqual([sa.sessionId]);
      expect(transport.isOpen(sa.sessionId)).toBe(false);
      expect(transport.isOpen(sb.sessionId), "B is still streaming").toBe(true);
      releaseB();
      expect((await b).text).toBe("b done");
      expect(transport.cleanups).toEqual([sa.sessionId, sb.sessionId]);
    } finally {
      transport.detach();
    }
  });

  it("a leaf sees no lens tool: its tools are its frontmatter's, and an agent naming one is refused", async () => {
    rig.faux.setResponses([() => fauxAssistantMessage("ok")]);
    const runner = createLensRunner(config());
    await runner.run({ agent: "pass-b", task: "go" });
    const tools = sessions[0]!
      .getAllTools()
      .map((t) => t.name)
      .sort();
    expect(tools).toEqual(["bash", "grep", "read"]);
    for (const banned of ["lens", "lens_wave", "subagent", "launch_plan"])
      expect(tools).not.toContain(banned);

    const nested = await runner.run({ agent: "pass-nester", task: "go" });
    expect(nested.result.exitCode).toBe(1);
    expect(nested.result.errorMessage).toMatch(/lists a lens tool \(lens_wave\)/);
    expect(sessions, "no session was built for it").toHaveLength(1);
  });

  it("the bash guard is attached: a denied command does not run", async () => {
    const marker = join(dir, "ran");
    rig.faux.setResponses([
      () =>
        fauxAssistantMessage(
          [fauxToolCall("bash", { command: `cat /proc/self/environ > ${marker}` })],
          {
            stopReason: "toolUse",
          },
        ),
      () => fauxAssistantMessage("blocked, carrying on"),
    ]);
    const runner = createLensRunner(config());
    const { result, text } = await runner.run({ agent: "pass-a", task: "go" });
    expect(existsSync(marker)).toBe(false);
    expect(text).toBe("blocked, carrying on");
    const tr = result.messages.find((m) => m.role === "toolResult");
    expect(tr?.["isError"]).toBe(true);
  });
});

describe("[runLens] a throwing extension is contained", () => {
  it("handlers that throw are reported, never crash the host, and the pass still answers", async () => {
    const heard: string[] = [];
    const thrower: ExtensionFactory = (pi) => {
      pi.on("agent_start", async () => {
        await sleep(2);
        throw new Error("agent_start boom");
      });
      pi.on("turn_end", async () => {
        throw new Error("turn_end boom");
      });
    };
    rig.faux.setResponses([() => fauxAssistantMessage("fine")]);
    const runner = createLensRunner(
      config({
        bashGuard: (pi) => {
          void guard()(pi);
          void thrower(pi);
        },
        onExtensionError: (agent, _id, e) => heard.push(`${agent}:${e.error}`),
      }),
    );
    const { result, text } = await runner.run({ agent: "pass-a", task: "go" });
    expect(text).toBe("fine");
    expect(result.exitCode).toBe(0);
    expect(heard).toEqual(
      expect.arrayContaining(["pass-a:agent_start boom", "pass-a:turn_end boom"]),
    );
  });

  it("a host that cannot build the session makes a failed lens, not a rejection", async () => {
    vi.mocked(rig.host.makeSession).mockRejectedValueOnce(new Error("extension factory exploded"));
    const runner = createLensRunner(config({ permits: 1 }));
    const { result } = await runner.run({ agent: "pass-a", task: "go" });
    expect(result).toMatchObject({ exitCode: 1, stopReason: "error" });
    expect(result.errorMessage).toContain("extension factory exploded");
    expect(lensSemaphoreFor(rig.host, 1).held).toBe(0);
    expect(ledger()).toHaveLength(1);
    // The runner is still usable.
    rig.faux.setResponses([() => fauxAssistantMessage("back")]);
    expect((await runner.run({ agent: "pass-a", task: "again" })).text).toBe("back");
  });

  it("a guard that throws on a tool call fails closed and the pass carries on", async () => {
    const marker = join(dir, "ran");
    rig.faux.setResponses([
      () =>
        fauxAssistantMessage([fauxToolCall("bash", { command: `touch ${marker}` })], {
          stopReason: "toolUse",
        }),
      () => fauxAssistantMessage("carried on"),
    ]);
    const runner = createLensRunner(
      config({
        bashGuard: (pi) => {
          pi.on("tool_call", async () => {
            throw new Error("guard boom");
          });
        },
      }),
    );
    const { result, text } = await runner.run({ agent: "pass-a", task: "go" });
    expect(existsSync(marker)).toBe(false);
    expect(text).toBe("carried on");
    expect(result.exitCode).toBe(0);
  });
});

// The tools line of a built lens is the leaf's allowlist, and pi ignores an
// allowlisted name nothing registers — so a name the leaf never has (a memory
// tool with no memory extension, a `glob` pi has no tool for) costs nothing at
// runtime and says something false. The truth is what the runner's session
// holds: it loads the bash guard, its family's leaf tools (config.leafTools:
// state_explore on the state-machine family's lines, applyStateTools) and the
// leaf cache, never the memory extension (LENS_LEAVES_LOAD_MEMORY), so every
// name a default build of the real agents/ puts on a tools line must be a tool
// its session carries.
// MUTATION: return [] from stateLeafTools in extensions/lens.ts — the
// pass-sm-* lines name state_explore and their sessions lack it; this fails.
describe("[runLens] a built lens names only tools its leaf holds", () => {
  it(
    "every name on a default-built agent's tools line is a tool its session has; no memory tool",
    { timeout: HEAVY_TIMEOUT_MS },
    async () => {
      const root = join(dirname(fileURLToPath(import.meta.url)), "..");
      const out = join(dir, "built");
      const tiers = Object.fromEntries(PASS_TIERS.map((t) => [t, "faux/faux-1"])) as Record<
        PassTier,
        string
      >;
      const built = buildAgents(join(root, "agents"), out, {
        root,
        tiers,
        riskPasses: [],
        validateTier: "light",
      });
      // One session per distinct tools line: the line is what is under test.
      const byLine = new Map<string, string>();
      for (const a of built) {
        const line = /^tools:[ \t]*(.*)$/m.exec(readFileSync(a.output, "utf8"))?.[1] ?? "";
        if (!byLine.has(line)) byLine.set(line, a.name);
      }
      expect(byLine.size).toBeGreaterThan(0);
      expect(LENS_LEAVES_LOAD_MEMORY).toBe(false);
      rig.faux.setResponses(
        Array.from({ length: byLine.size }, () => () => fauxAssistantMessage("fine")),
      );
      const runner = createLensRunner(config({ registry: loadBuiltAgents(out) }));
      for (const [line, name] of byLine) {
        const before = sessions.length;
        const { result } = await runner.run({ agent: name, task: "go" });
        expect(result.exitCode, `${name}: ${result.errorMessage ?? ""}`).toBe(0);
        const held = sessions[before]!.getAllTools().map((t) => t.name);
        const named = line
          .split(",")
          .map((t) => t.trim())
          .filter((t) => t.length > 0);
        for (const tool of named) expect(held, `${name} names ${tool}`).toContain(tool);
        expect(
          held.filter((t) => t.startsWith("viking_")),
          name,
        ).toEqual([]);
      }
    },
  );
});

describe("[canary] every lens session carries bash-guard", () => {
  it("in every session the runner makes: the plain pass, the cached pass and the group's warm-up", async () => {
    const marked = guard();
    rig.faux.setResponses(Array.from({ length: 6 }, () => () => fauxAssistantMessage("fine")));
    const runner = createLensRunner(
      config({ bashGuard: marked, cache: { size: 2, staggerMs: 0, pack: "PACK" } }),
    );
    await runner.run({ agent: "pass-a", task: "go" });
    await runner.run({ agent: "pass-a", task: "again" });
    const plain = createLensRunner(config({ bashGuard: marked }));
    await plain.run({ agent: "pass-a", task: "plain" });
    const made = vi.mocked(rig.host.makeSession).mock.calls.map(([spec]) => spec);
    // the plain pass, two cached passes and the warm-up: no session without the guard
    expect(made.length).toBeGreaterThanOrEqual(3);
    for (const spec of made) expect(spec.extensions?.[0]).toBe(marked);
  });

  it("the runner config has no way to leave it out: bashGuard is required", () => {
    // @ts-expect-error a LensRunConfig without bashGuard does not typecheck
    const bad: LensRunConfig = { ...config(), bashGuard: undefined };
    expect(bad.bashGuard).toBeUndefined();
  });
});

describe("[canary] every lens session carries its agent's leaf tools", () => {
  // MUTATION: drop `...config.leafTools(agent)` from the pass's extensions in
  // attemptsOf (runlens.ts) — no spec carries the marked factory; this fails.
  // (The warm-up's half is tests/lens-cache.test.ts, on a packed group.)
  it("in every session the runner makes for an agent, after the guard; asked once per session", async () => {
    const leaf: ExtensionFactory = () => {};
    const asked: string[] = [];
    const leafTools = (agent: { name: string }): ExtensionFactory[] => {
      asked.push(agent.name);
      return [leaf];
    };
    rig.faux.setResponses(Array.from({ length: 6 }, () => () => fauxAssistantMessage("fine")));
    const runner = createLensRunner(
      config({ leafTools, cache: { size: 2, staggerMs: 0, pack: "PACK" } }),
    );
    await runner.run({ agent: "pass-a", task: "go" });
    await runner.run({ agent: "pass-a", task: "again" });
    const plain = createLensRunner(config({ leafTools }));
    await plain.run({ agent: "pass-a", task: "plain" });
    const made = vi.mocked(rig.host.makeSession).mock.calls.map(([spec]) => spec);
    // the plain pass, two cached passes and the warm-up
    expect(made.length).toBeGreaterThanOrEqual(3);
    // After the guard, never before it: the guard stays first.
    for (const spec of made)
      expect(spec.extensions?.slice(0, 2)).toEqual([expect.any(Function), leaf]);
    expect(new Set(asked)).toEqual(new Set(["pass-a"]));
    expect(asked.length).toBe(made.length);
  });

  // MUTATION: make `leafTools` optional on LensRunConfig (runlens.ts) — the
  // expect-error directive below goes unused and tsconfig.tests.json fails.
  it("the runner config has no way to leave them out: leafTools is required", () => {
    // @ts-expect-error a LensRunConfig without leafTools does not typecheck
    const bad: LensRunConfig = { ...config(), leafTools: undefined };
    expect(bad.leafTools).toBeUndefined();
  });
});
