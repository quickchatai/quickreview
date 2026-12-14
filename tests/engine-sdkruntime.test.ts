// SdkRuntime, the runtime port hosted in-process on the pi SDK. The shared
// port contract runs on it over pi-ai's faux provider (the real SDK, no model, no
// network); what only a live, file-backed session has is tested after it, under
// the runtime's own name. The wire parity with a real `pi` CLI child, on a local
// OpenAI-compatible endpoint, is the last group.
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
  type TranscriptContext,
} from "@earendil-works/pi-ai";
import { stagesFromEvents, usageFromEvents } from "../src/bench/aacr.js";
import { PiHost } from "@quickchatai/pi-quickreview/src/engine/pisdk.js";
import {
  RuntimeUnsupportedError,
  type Runtime,
  type SessionEvent,
  type SessionSpec,
} from "@quickchatai/pi-quickreview/src/engine/port.js";
import { piCliRuntime } from "./helpers/pi-cli-runtime.js";
import { sdkRuntime } from "@quickchatai/pi-quickreview/src/engine/sdkruntime.js";
import { useOfflineGuard } from "./pi-canary/harness.js";
import {
  startFakeOpenAI,
  writeFakeProvider,
  FAKE_MODEL,
  type FakeOpenAI,
} from "./helpers/fake-openai.js";
import {
  pollUntil,
  portContract,
  type Behaviour,
  type PortHarness,
} from "./helpers/port-contract.js";
import { pricedFaux } from "./helpers/priced-faux.js";
import { EventCostMeter } from "@quickchatai/pi-quickreview/src/pricing.js";
import { ledgerLineOf } from "@quickchatai/pi-quickreview/src/lensresult.js";

useOfflineGuard({ loopback: true });

const LS = String.fromCharCode(0x2028);
const PS = String.fromCharCode(0x2029);
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** The text of the user message a request ends with; null when it ends with
 * anything else (a tool result: the turn is still working). */
function lastUserText(context: TranscriptContext): string | null {
  const m = context.messages[context.messages.length - 1] as
    { role: string; content: string | { type: string; text?: string }[] } | undefined;
  if (m?.role !== "user") return null;
  return typeof m.content === "string"
    ? m.content
    : m.content.map((c) => (c.type === "text" ? c.text : "")).join("");
}

const hosts = new Map<string, PiHost>();
const delivered = new Map<string, string[]>();

/** A runtime on a faux provider that plays `behaviour` for every request. The
 * host is built when the first session is asked for (the port's `runtime` is
 * synchronous; PiHost.create is not). */
function fauxRuntime(dir: string, behaviour: Behaviour): Runtime {
  let built: Promise<Runtime> | undefined;
  const build = (): Promise<Runtime> =>
    (built ??= (async () => {
      // A text reply costs 0.75, a tool-calling one 0.45 (see Behaviour).
      const faux = pricedFaux((m) => (m.content.some((c) => c.type === "toolCall") ? 0.45 : 0.75), {
        provider: "faux",
        models: [{ id: "m" }],
      });
      delivered.set(dir, []);
      const reply = async (
        context: TranscriptContext,
        options: { signal?: AbortSignal } | undefined,
      ) => {
        const text = lastUserText(context);
        if (text !== null) delivered.get(dir)!.push(text);
        switch (behaviour) {
          case "stream":
            return fauxAssistantMessage("x".repeat(40));
          case "slow":
            await sleep(500);
            return fauxAssistantMessage("done");
          case "hang":
            await new Promise<void>((resolve) => {
              const signal = options?.signal;
              if (!signal || signal.aborted) return resolve();
              signal.addEventListener("abort", () => resolve(), { once: true });
            });
            return fauxAssistantMessage("late");
          case "spendy":
            return fauxAssistantMessage([fauxToolCall("bash", { command: "sleep 0.3" })], {
              stopReason: "toolUse",
            });
          case "separators":
            return fauxAssistantMessage(`a${LS}b${PS}c`);
          default:
            return fauxAssistantMessage("ok");
        }
      };
      faux.appendResponses(Array.from({ length: 40 }, () => reply));
      const host = await PiHost.create({
        agentDir: join(dir, "agent"),
        settings: { compaction: { enabled: false }, retry: { enabled: false } },
        configureModels: (r) => {
          r.registerNativeProvider(faux.provider);
        },
      });
      hosts.set(dir, host);
      return sdkRuntime(host);
    })());
  return {
    create: async (spec) => (await build()).create(spec),
    resume: async (file, spec) => (await build()).resume(file, spec),
  };
}

const sdk: PortHarness = {
  name: "sdkRuntime",
  model: "faux/m",
  steer: "delivered",
  resume: "supported",
  agentsFiles: "supported",
  runtime: fauxRuntime,
  delivered: (dir) => delivered.get(dir) ?? [],
  cleanup: (dir) => {
    hosts.get(dir)?.dispose();
    hosts.delete(dir);
    delivered.delete(dir);
  },
};

portContract(sdk);

describe("[sdkRuntime] what is its own", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "sdk-runtime-"));
  });
  afterEach(async () => {
    await sdk.cleanup?.(dir);
    rmSync(dir, { recursive: true, force: true });
  });

  const spec = (over: Partial<SessionSpec> = {}): SessionSpec => ({
    cwd: dir,
    env: { PATH: process.env["PATH"] },
    model: "faux/m",
    eventsFile: join(dir, "events.jsonl"),
    stderrFile: join(dir, "stderr.log"),
    limits: { timeoutMs: 20_000 },
    ...over,
  });
  const open = (b: Behaviour, over: Partial<SessionSpec> = {}) =>
    sdk.runtime(dir, b).create(spec(over));
  const lines = (file: string): Record<string, unknown>[] =>
    readFileSync(file, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l) as Record<string, unknown>);

  describe("the events file", () => {
    it("opens with the session header and holds the stream a pi child prints, less its updates", async () => {
      const s = await open("spendy", { limits: { timeoutMs: 20_000, capUsd: 0.5 } });
      await s.prompt("go");
      await s.dispose();
      const events = lines(join(dir, "events.jsonl"));
      expect(events[0]).toMatchObject({ type: "session", version: 3, id: s.id });
      const types = new Set(events.map((e) => e["type"]));
      for (const t of ["agent_start", "turn_start", "message_end", "tool_execution_end"])
        expect(types, t).toContain(t);
      expect(types).not.toContain("message_update");
      expect(types).not.toContain("tool_execution_update");
    });

    // Spend charged before a turn is in flight (a warm-up that settled ahead of
    // the first prompt) is the turn's, not lost.
    // MUTATION: make `charge` a no-op when no budget exists - the turn's
    // spentUsd is 0 and this fails.
    it("counts spend charged before the first prompt against that turn's budget", async () => {
      const limits = { timeoutMs: 20_000, capUsd: 5 };
      const plain = await open("echo", { limits });
      const base = (await plain.prompt("go")).spentUsd ?? 0;
      await plain.dispose();
      const s = await open("echo", { limits });
      s.charge!(
        ledgerLineOf(
          "warmup",
          "w1",
          {
            agent: "warmup",
            model: "m",
            usage: { input: 1, output: 1, cacheRead: 0, cost: 0.4 },
            messages: [],
            exitCode: 0,
          },
          { endedAtMs: 0 },
        ) as unknown as SessionEvent,
      );
      const r = await s.prompt("go");
      await s.dispose();
      expect((r.spentUsd ?? 0) - base).toBeCloseTo(0.4);
    });

    it("writes the header once for the session, not once per turn", async () => {
      const s = await open("echo");
      await s.prompt("one");
      await s.followUp("two");
      await s.dispose();
      expect(lines(join(dir, "events.jsonl")).filter((e) => e["type"] === "session")).toHaveLength(
        1,
      );
    });

    it("exists from the start, empty, as the files of a spawned pi do", async () => {
      const s = await open("echo");
      expect(readFileSync(join(dir, "events.jsonl"), "utf8")).toBe("");
      expect(readFileSync(join(dir, "stderr.log"), "utf8")).toBe("");
      await s.dispose();
    });
  });

  describe("the session file", () => {
    it("is null with no file in the spec, and the exact path once the session has a user message", async () => {
      const file = join(dir, "run", "main.jsonl");
      const s = await open("echo", { sessionFile: file });
      // pi writes the file from the first user message on; before that there is none.
      expect(s.sessionFile).toBeNull();
      await s.prompt("review");
      expect(s.sessionFile).toBe(file);
      const [header, ...rest] = lines(file);
      expect(header).toMatchObject({ type: "session", version: 3, id: s.id, cwd: dir });
      expect(rest.some((e) => e["type"] === "message")).toBe(true);
      await s.dispose();
    });

    it("under a sessionDir pi names the file, and the session reports it", async () => {
      const sessionDir = join(dir, "sessions");
      const s = await open("echo", { sessionDir });
      await s.prompt("review");
      expect(s.sessionFile).toMatch(new RegExp(`^${sessionDir}/.*${s.id}\\.jsonl$`));
      await s.dispose();
    });

    it("keeps appending to the same file across follow-ups", async () => {
      const file = join(dir, "main.jsonl");
      const s = await open("echo", { sessionFile: file });
      await s.prompt("one");
      const after1 = lines(file).length;
      await s.followUp("two");
      await s.dispose();
      const all = lines(file);
      expect(all.length).toBeGreaterThan(after1);
      expect(all.filter((e) => e["type"] === "session")).toHaveLength(1);
    });

    it("refuses a file and a directory together, a relative path, and a file that exists", async () => {
      await expect(
        open("echo", { sessionFile: join(dir, "a.jsonl"), sessionDir: dir }),
      ).rejects.toThrow(/not both/);
      await expect(open("echo", { sessionFile: "relative.jsonl" })).rejects.toThrow(/absolute/);
      const old = join(dir, "old.jsonl");
      writeFileSync(old, "{}\n");
      await expect(open("echo", { sessionFile: old })).rejects.toThrow(/already exists/);
      expect(readFileSync(old, "utf8")).toBe("{}\n");
    });
  });

  describe("resume of a file interactive pi wrote", () => {
    const FIXTURE = join(import.meta.dirname, "pi-canary", "fixtures", "interactive-v3.jsonl");
    const FIXTURE_ID = "0192a3c4-5d6e-7f80-9a1b-2c3d4e5f6a7b";

    it("keeps its id and its history, and the new turn lands in the same file", async () => {
      const sessions = join(dir, "sessions");
      mkdirSync(sessions);
      const file = join(sessions, `2026-10-12T09-00-00-000Z_${FIXTURE_ID}.jsonl`);
      copyFileSync(FIXTURE, file);
      const original = lines(file);
      const s = await sdk.runtime(dir, "echo").resume(file, spec());
      expect(s.id).toBe(FIXTURE_ID);
      expect(s.sessionFile).toBe(file);
      expect((await s.prompt("Round 3.")).code).toBe(0);
      await s.dispose();
      const after = lines(file);
      expect(after.slice(0, original.length)).toEqual(original);
      expect(after.length).toBeGreaterThan(original.length);
      expect(JSON.stringify(after.slice(original.length))).toContain("Round 3.");
      expect(readdirSync(sessions)).toHaveLength(1);
      // The events file opens with the resumed session's own header.
      expect(lines(join(dir, "events.jsonl"))[0]).toMatchObject({
        type: "session",
        id: FIXTURE_ID,
      });
    });
  });

  describe("the CLI spellings it keeps", () => {
    it("trims the first prompt as pi's piped stdin does, and sends a follow-up as written", async () => {
      const s = await open("echo");
      await s.prompt("\n  round order \n\n");
      await s.followUp("  continue \n");
      await s.dispose();
      expect(sdk.delivered(dir)).toEqual(["round order", "  continue \n"]);
    });

    it("takes `provider/id:level` as the model, as --model does", async () => {
      const s = await open("echo", { model: "faux/m:high" });
      expect((await s.prompt("go")).code).toBe(0);
      await s.dispose();
    });
  });

  describe("steer", () => {
    it("reaches the turn in flight: the model's next request carries it", async () => {
      const s = await open("slow");
      const turn = s.prompt("first");
      await pollUntil(() => sdk.delivered(dir).length === 1, "the turn to start");
      expect(await s.steer("change course")).toEqual({ status: "queued" });
      const r = await turn;
      expect(r.code).toBe(0);
      expect(sdk.delivered(dir)).toEqual(["first", "change course"]);
      await s.dispose();
    });

    it("on an idle session starts a turn with the message", async () => {
      const s = await open("echo");
      await s.prompt("first");
      expect(await s.steer("again")).toMatchObject({ status: "handled", result: { code: 0 } });
      expect(sdk.delivered(dir)).toEqual(["first", "again"]);
      await s.dispose();
    });
  });

  describe("what it refuses", () => {
    it("extension paths: an SDK session loads factories", async () => {
      await expect(open("echo", { extensions: ["/x/ext.ts"] })).rejects.toBeInstanceOf(
        RuntimeUnsupportedError,
      );
    });

    it("a host session given both a manager and a persist target", async () => {
      const host = await PiHost.create({ agentDir: join(dir, "agent") });
      await expect(
        host.makeSession({
          cwd: dir,
          env: {},
          model: "none/none",
          persist: { sessionDir: dir },
          sessionManager: {} as never,
        }),
      ).rejects.toThrow(/not both/);
      host.dispose();
    });

    it("a second prompt: the session continues by followUp", async () => {
      const s = await open("echo");
      await s.prompt("one");
      await expect(s.prompt("two")).rejects.toBeInstanceOf(RuntimeUnsupportedError);
      await s.dispose();
    });

    it("a turn the provider ended as an error message is code 1, not a clean 0", async () => {
      const faux = pricedFaux(() => 0, { provider: "faux", models: [{ id: "m" }] });
      faux.appendResponses([
        fauxAssistantMessage("", { stopReason: "error", errorMessage: "overloaded" }),
        fauxAssistantMessage("ok"),
      ]);
      const host = await PiHost.create({
        agentDir: join(dir, "agent-err"),
        settings: { compaction: { enabled: false }, retry: { enabled: false } },
        configureModels: (r) => {
          r.registerNativeProvider(faux.provider);
        },
      });
      try {
        const s = await sdkRuntime(host).create(spec());
        const failed = await s.prompt("go");
        expect(failed.code).toBe(1);
        // the next turn is judged on its own message
        const next = await s.followUp("again");
        expect(next).toMatchObject({ status: "handled", result: { code: 0 } });
        await s.dispose();
      } finally {
        host.dispose();
      }
    });

    it("a route's extras hook is asked for the spec's extensions", async () => {
      const host = hosts.get(dir) ?? (await PiHost.create({ agentDir: join(dir, "agent") }));
      const seen: string[] = [];
      const rt = sdkRuntime(host, {
        extras: (sp) => {
          seen.push(...(sp.extensions ?? []));
          return {};
        },
      });
      await expect(
        rt.create(spec({ extensions: ["/x/ext.ts"], model: "none/none" })),
      ).rejects.toThrow(/not known/);
      expect(seen).toEqual(["/x/ext.ts"]);
      host.dispose();
    });
  });
});

// ---- the real pi CLI on the same endpoint ---------------------------------------

const ROOT = resolve(import.meta.dirname, "..");
const PI_BIN = join(ROOT, "node_modules", ".bin", "pi");

describe("[sdkRuntime] a compaction runs inside the budget it is given", () => {
  let dir: string;
  let host: PiHost | undefined;
  let summaries: number;
  let pricedCalls: number;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "sdk-compact-"));
    summaries = 0;
    pricedCalls = 0;
  });
  afterEach(() => {
    host?.dispose();
    host = undefined;
    rmSync(dir, { recursive: true, force: true });
  });

  /** A file-backed session two turns long on a model whose catalog prices
   * output at `output` dollars a million, its summary request answered at
   * once (`ok`) or never until aborted (`hang`). */
  async function twoTurns(summary: "ok" | "hang", output = 0, each?: number, capUsd?: number) {
    const opts = {
      provider: "faux",
      models: [
        {
          id: "m",
          maxTokens: 16_384,
          contextWindow: 200_000,
          cost: { input: 0, output, cacheRead: 0, cacheWrite: 0 },
        },
      ],
    };
    // `each`: every answer, the summary's too, carries that price (the faux
    // alone prices everything at 0).
    const faux =
      each === undefined
        ? fauxProvider(opts)
        : pricedFaux(() => {
            pricedCalls++;
            return each;
          }, opts);
    faux.setResponses(
      Array.from(
        { length: 10 },
        () => async (context: TranscriptContext, options: { signal?: AbortSignal } | undefined) => {
          if (!JSON.stringify(context.messages).includes("<conversation>"))
            return fauxAssistantMessage("x".repeat(400));
          summaries++;
          if (summary === "hang")
            await new Promise<void>((resolve) => {
              const signal = options?.signal;
              if (!signal || signal.aborted) return resolve();
              signal.addEventListener("abort", () => resolve(), { once: true });
            });
          return fauxAssistantMessage("the summary");
        },
      ),
    );
    host = await PiHost.create({
      agentDir: join(dir, "agent"),
      settings: { compaction: { enabled: false, keepRecentTokens: 1 }, retry: { enabled: false } },
      configureModels: (r) => {
        r.registerNativeProvider(faux.provider);
      },
    });
    const s = await sdkRuntime(host).create({
      cwd: dir,
      env: { PATH: process.env["PATH"] },
      model: "faux/m",
      eventsFile: join(dir, "events.jsonl"),
      stderrFile: join(dir, "stderr.log"),
      sessionFile: join(dir, "session.jsonl"),
      limits: { timeoutMs: 20_000 },
    });
    const limits = capUsd === undefined ? undefined : { timeoutMs: 20_000, capUsd };
    await s.prompt(`one ${"y".repeat(400)}`, limits);
    await s.followUp(`two ${"z".repeat(400)}`, limits);
    return s;
  }

  it("with no limits it compacts as before", async () => {
    const s = await twoTurns("ok");
    expect(await s.compact!()).toMatchObject({ status: "compacted" });
    expect(summaries).toBe(1);
    await s.dispose();
  });

  // A summary is a paid request like a turn: what it cost is in the session's
  // spend (what a later cap is held against) and in the event stream the
  // round's price is read from (`EventCostMeter`, the worker's total_usd).
  // MUTATION: drop the summary's usage from SdkSession.compact's spend — the
  // spend stays at the two turns', and this fails.
  // MUTATION: drop the compaction_end case from EventCostMeter.add — the
  // stream's price stays at the two turns', and this fails.
  it("what the summary cost is in the session's spend and the stream's price", async () => {
    // Metered as a turn is: under a dollar cap.
    const s = await twoTurns("ok", 0, 0.5, 100);
    expect(pricedCalls).toBe(2);
    expect(s.stats().spentUsd).toBeCloseTo(1, 9);
    expect(await s.compact!({ timeoutMs: 20_000, capUsd: 99 })).toMatchObject({
      status: "compacted",
    });
    // pi's summary may take more than one request (the history, the split
    // turn's prefix): every one of them is paid for.
    expect(pricedCalls).toBeGreaterThan(2);
    expect(s.stats().spentUsd).toBeCloseTo(0.5 * pricedCalls, 9);
    await s.dispose();
    const meter = new EventCostMeter();
    for (const line of readFileSync(join(dir, "events.jsonl"), "utf8").split("\n")) meter.add(line);
    expect(meter.costUsd).toBeCloseTo(0.5 * pricedCalls, 9);
  });

  // MUTATION: ignore `limits` in SdkSession.compact — a summary with no time
  // or dollars left is asked of the model, and this fails.
  it("no time or no dollars left: skipped, and the model is never asked", async () => {
    const s = await twoTurns("ok");
    expect(await s.compact!({ timeoutMs: 0 })).toMatchObject({ status: "skipped" });
    expect(await s.compact!({ timeoutMs: 20_000, capUsd: 0 })).toMatchObject({
      status: "skipped",
    });
    expect(summaries).toBe(0);
    await s.dispose();
  });

  // MUTATION: drop the abortCompaction timer from SdkSession.compact — the
  // summary that never answers holds the caller past its wall clock, and this
  // fails on the test's own timeout.
  it("a summary still running when the wall clock runs out is cut off", async () => {
    const s = await twoTurns("hang");
    const started = Date.now();
    const outcome = await s.compact!({ timeoutMs: 300 });
    expect(outcome).toMatchObject({
      status: "failed",
      reason: expect.stringMatching(/wall clock/),
    });
    expect(summaries).toBe(1);
    expect(Date.now() - started).toBeLessThan(4_000);
    await s.dispose();
  });

  // MUTATION: run SdkSession.compact outside the turn chain again (await the
  // tail, then work, without taking a place in it) — a follow-up sent while the
  // summary runs starts at once, over the compaction, and is "handled" not "queued".
  it("a follow-up sent while a summary runs waits behind it", async () => {
    const s = await twoTurns("hang");
    const compacting = s.compact!({ timeoutMs: 300 });
    await new Promise((r) => setTimeout(r, 50));
    expect(s.stats().busy).toBe(true);
    const delivery = await s.followUp("three");
    expect(delivery.status).toBe("queued");
    await compacting;
    if (delivery.status === "queued") await delivery.result;
    await s.dispose();
  });

  // MUTATION: drop the ceiling check (summaryCeilingUsd) — a summary whose
  // output alone may cost $1.64 is asked under a $1 cap, and this fails.
  it("a cap below the summary's most — the model's whole output at its price — skips it; a cap above lets it run", async () => {
    const s = await twoTurns("ok", 100);
    expect(await s.compact!({ timeoutMs: 20_000, capUsd: 1 })).toMatchObject({
      status: "skipped",
      reason: expect.stringMatching(/up to \$1\.64/),
    });
    expect(summaries).toBe(0);
    expect(await s.compact!({ timeoutMs: 20_000, capUsd: 5 })).toMatchObject({
      status: "compacted",
    });
    expect(summaries).toBe(1);
    await s.dispose();
  });
});

describe("[sdkRuntime] against a real pi CLI on a local endpoint", () => {
  let server: FakeOpenAI;
  beforeAll(async () => {
    server = await startFakeOpenAI();
  });
  afterAll(() => server.close());

  let dir: string;
  let host: PiHost;
  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), "sdk-runtime-cli-"));
    server.requests.length = 0;
    mkdirSync(join(dir, "work"));
    writeFakeProvider(join(dir, "agent-cli"), server.baseUrl);
    writeFakeProvider(join(dir, "agent-sdk"), server.baseUrl);
    host = await PiHost.create({ agentDir: join(dir, "agent-sdk") });
  });
  afterEach(() => {
    host.dispose();
    rmSync(dir, { recursive: true, force: true });
  });

  const spec = (name: string, over: Partial<SessionSpec> = {}): SessionSpec => ({
    cwd: join(dir, "work"),
    env: {
      PATH: process.env["PATH"],
      HOME: join(dir, "home"),
      PI_OFFLINE: "1",
      PI_TELEMETRY: "0",
      PI_CODING_AGENT_DIR: join(dir, "agent-cli"),
    },
    model: FAKE_MODEL,
    eventsFile: join(dir, `${name}-events.jsonl`),
    stderrFile: join(dir, `${name}-stderr.log`),
    limits: { timeoutMs: 60_000 },
    ...over,
  });
  const CLI_FLAGS = ["-ne", "-ns", "-np", "--no-themes"];
  const jsonl = (file: string): string[] => readFileSync(file, "utf8").split("\n").filter(Boolean);

  it("leaves a v3 JSONL at sessionFile that a CLI pi --session opens with the same id", async () => {
    server.script([{ text: "first answer" }, { text: "second answer" }]);
    const file = join(dir, "run", "main.jsonl");
    const s = await sdkRuntime(host).create(spec("sdk", { sessionFile: file }));
    expect((await s.prompt("round one")).code).toBe(0);
    await s.dispose();
    const before = jsonl(file);
    expect(JSON.parse(before[0]!)).toMatchObject({ type: "session", version: 3, id: s.id });

    const cli = await piCliRuntime({ bin: PI_BIN }).create(
      spec("cli", { cliFlags: [...CLI_FLAGS, "--session", file] }),
    );
    const r = await cli.prompt("round two");
    await cli.dispose();
    expect(r.code, readFileSync(join(dir, "cli-stderr.log"), "utf8")).toBe(0);

    // The CLI announced the SDK's session id, carried the SDK's turn into its
    // request, and appended to the same file under the same header.
    expect(JSON.parse(jsonl(join(dir, "cli-events.jsonl"))[0]!)).toMatchObject({
      type: "session",
      id: s.id,
    });
    const request = server.requests[1]!.body;
    expect(request).toContain("round one");
    expect(request).toContain("first answer");
    const after = jsonl(file);
    expect(after.slice(0, before.length)).toEqual(before);
    expect(after.length).toBeGreaterThan(before.length);
    expect(after.filter((l) => JSON.parse(l).type === "session")).toHaveLength(1);
  });

  it("hands message_update and tool_execution_update only to a listener that asked", async () => {
    server.script([
      {
        text: "looking",
        toolCalls: [{ id: "call_1", name: "bash", args: { command: "echo hi" } }],
        usage: { prompt: 100, completion: 10 },
      },
      { text: "all done", usage: { prompt: 150, completion: 20 } },
    ]);
    const s = await sdkRuntime(host).create(spec("sdk"));
    const plain: string[] = [];
    const withUpdates: string[] = [];
    s.subscribe((e) => plain.push(String(e["type"])));
    s.subscribe((e) => withUpdates.push(String(e["type"])), { updates: true });
    expect((await s.prompt("go")).code).toBe(0);
    await s.dispose();
    expect(plain).not.toContain("message_update");
    expect(withUpdates).toContain("message_update");
    expect(
      withUpdates.filter((t) => t !== "message_update" && t !== "tool_execution_update"),
    ).toEqual(plain);
    expect(jsonl(spec("sdk").eventsFile).join("\n")).not.toMatch(/_update/);
  });

  it("the aacr parsers read an SDK events file the way they read a CLI one", async () => {
    const script = [
      {
        text: "looking",
        toolCalls: [{ id: "call_1", name: "bash", args: { command: "echo hi" } }],
        usage: { prompt: 100, completion: 10 },
      },
      { text: "all done", usage: { prompt: 150, completion: 20 } },
    ];
    const run = async (kind: "cli" | "sdk") => {
      server.script(script);
      const s = await (kind === "cli"
        ? piCliRuntime({ bin: PI_BIN }).create(spec(kind, { cliFlags: CLI_FLAGS }))
        : sdkRuntime(host).create(spec(kind)));
      const heard: SessionEvent[] = [];
      s.subscribe((e) => heard.push(e));
      expect((await s.prompt("go")).code).toBe(0);
      await s.dispose();
      expect(heard.length).toBeGreaterThan(0);
      return jsonl(spec(kind).eventsFile);
    };
    const cli = await run("cli");
    const sdkLines = await run("sdk");

    expect(usageFromEvents(cli).input).toBe(250);
    expect(usageFromEvents(sdkLines)).toEqual(usageFromEvents(cli));
    expect(stagesFromEvents(sdkLines)).toEqual(stagesFromEvents(cli));
    // The same events in the same order, as far as their type goes.
    const types = (lines: string[]): string[] => lines.map((l) => String(JSON.parse(l).type));
    expect(types(sdkLines)).toEqual(types(cli));
    // And the same shape under each type (keys, not the run's own values).
    const shape = (lines: string[]): string[] =>
      [...new Set(lines.map((l) => Object.keys(JSON.parse(l)).sort().join(",")))].sort();
    expect(shape(sdkLines)).toEqual(shape(cli));
  });
});
