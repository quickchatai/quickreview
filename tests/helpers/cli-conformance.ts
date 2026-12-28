// What every CLI must do before a review may run on it: one suite, run against the
// CLI's adapter and a fake that speaks the CLI's own arguments and output
// (fake-cli/). It drives CliHost, as the engine does, and never the adapter's
// functions alone, so it proves the adapter and the shared code together.
//
// A new adapter is proven by this suite, a fake recorded from real runs, and a run
// by hand on a real login. So each check here names, in its own comment, a mutation
// that breaks it: one of an adapter where an adapter can break it, else one of the
// shared code.
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { getBuiltinProviders } from "@earendil-works/pi-ai/providers/all";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import {
  bashGuardConfigFromEnv,
  createBashGuard,
} from "@quickchatai/pi-quickreview/extensions/bash-guard.js";
import {
  textResult,
  toPiTool,
  type QcrTool,
} from "@quickchatai/pi-quickreview/extensions/pi-tool.js";
import { stopLiveSessions } from "@quickchatai/pi-quickreview/src/engine/livesessions.js";
import {
  sessionTools,
  type HostSessionSpec,
} from "@quickchatai/pi-quickreview/src/engine/pisdk.js";
import { createToolFence } from "@quickchatai/pi-quickreview/src/engine/toolfence.js";
import { providerErrorKind } from "@quickchatai/pi-quickreview/src/modelerrors.js";
import type { ModelRoute } from "@quickchatai/pi-quickreview/src/modelroute.js";
import { isUnpricedUsage } from "@quickchatai/pi-quickreview/src/pricing.js";
import type { CliAdapter, Capability } from "../../src/engine/cli/contract.js";
import { loginPathsOf } from "../../src/engine/cli/engine.js";
import { cliEnv } from "../../src/engine/cli/env.js";
import { CliHost, type CliHostOptions } from "../../src/engine/cli/host.js";
import {
  recordLeftovers,
  socketDirFor,
  sweepLeftovers,
  type ProcessFacts,
} from "../../src/engine/cli/leftovers.js";
import { runOnceIn } from "../../src/engine/cli/process.js";
import type { CliSession } from "../../src/engine/cli/session.js";
import { EXEC_CORPUS } from "./exec-corpus.js";
import { installFake, type FakeInstall, type FakeStep } from "./fake-cli/install.js";
import { waitFor } from "./wait-for.js";

type Silence = "retry" | "compaction" | "reset" | "billed";

/** What the suite has to know of a fake besides its adapter. */
export interface CliFake {
  /** Its voice, a file in fake-cli/, and the build of it. */
  readonly module: string;
  readonly build?: string;
  /** The executable's name. */
  readonly command: string;
  /** The model the route names; null: this CLI does not say which it runs. */
  readonly model: string | null;
  /** How it can give its closing figures. */
  readonly figures: readonly ("turn" | "session")[];
  /** It says which tools its model is offered. */
  readonly listsTools: boolean;
  /** It still says what a turn cost when it is interrupted. */
  readonly pricesInterrupted: boolean;
  /** Files of its login, under the home folder. */
  readonly loginFiles: readonly string[];
  /** A file there that is none, though its folder is named like one that holds a login. */
  readonly besideLogin?: string;
  /** What it prints nothing of, though the contract has an event or a field for it: a call
   * that is tried again, a context cut short, when a used-up plan resets, or that a plan
   * began to bill. */
  readonly silentOn?: readonly Silence[];
  /** A CLI that exists, with a plugin of its own. */
  readonly real?: true;
  /** The suite waits out the fixed times of shared code on this one: some fifteen seconds,
   * in which every CLI meets the same code and no adapter has a say. */
  readonly waitsOut?: true;
}

const TIMEOUT = 120_000;
const SECRET = "nobody-may-read-this";
/** Something in the way of a CLI: names that must not reach it. */
const PLANTED = {
  GH_TOKEN: "planted",
  GITHUB_TOKEN: "planted",
  GH_ENTERPRISE_TOKEN: "planted",
  QCR_X: "planted",
  PI_X: "planted",
  OTHER_API_KEY: "planted",
  CLAUDECODE: "planted",
  NODE_OPTIONS: "--no-warnings",
  SOMETHING_ELSE: "planted",
};

interface Event {
  type: string;
  toolCallId?: string;
  toolName?: string;
  args?: unknown;
  result?: { content: { text?: string }[]; details?: unknown };
  isError?: boolean;
  aborted?: boolean;
  message?: Message;
}
interface Message {
  role: string;
  content: { type: string; id?: string; name?: string; text?: string }[];
  usage?: { input: number; output: number; cost?: { total: number | null } };
  stopReason?: string;
  errorMessage?: string;
  toolCallId?: string;
}

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

const tool = (name: string, execute: QcrTool["execute"]): ToolDefinition =>
  toPiTool({
    name,
    label: name,
    description: `the ${name} tool`,
    parameters: { type: "object", properties: {} } as never,
    execute,
  });

/** Every check, for `adapter` against `fake`. */
export function cliConformance(name: string, o: { adapter: CliAdapter; fake: CliFake }): void {
  const { fake } = o;
  const lacks = (what: Capability): boolean => o.adapter.lacks[what] !== undefined;
  const tells = (what: Silence): boolean => fake.silentOn?.includes(what) !== true;

  describe(`${name} as an engine`, { timeout: TIMEOUT }, () => {
    let dir: string;
    let repo: string;
    let home: string;
    /** Where the runs' records are, as openEngine has it for a state home that is `dir`. */
    let openDir: string;
    let cli: FakeInstall;
    let hosts: CliHost[];
    let logged: string[];

    beforeEach(() => {
      dir = realpathSync(mkdtempSync(join(tmpdir(), "cli-engine-")));
      repo = join(dir, "repo");
      home = join(dir, "home");
      openDir = join(dir, "engine", o.adapter.id, "open");
      mkdirSync(repo);
      mkdirSync(home);
      mkdirSync(join(dir, "empty-bin"));
      writeFileSync(join(repo, "a.txt"), "first file\nof two lines\n");
      writeFileSync(join(repo, "b.txt"), "second file\n");
      cli = installFake(join(dir, "cli"), fake);
      cli.is({ records: openDir });
      hosts = [];
      logged = [];
    });

    afterEach(async () => {
      for (const h of hosts) await h.dispose();
      // Nothing runs on, whatever a check did: no process, no server, no socket.
      for (const s of cli.starts()) {
        await waitFor(() => !alive(s.pid), `start ${s.pid} to be gone`);
        if (s.serverPid) await waitFor(() => !alive(s.serverPid!), "its server to be gone");
      }
      for (const run of runs()) expect(existsSync(socketDirFor(run))).toBe(false);
      rmSync(dir, { recursive: true, force: true });
    });

    const runs = (): string[] =>
      readdirSync(dir)
        .filter((f) => f.startsWith("review-"))
        .map((f) => join(dir, f));

    const facts = (over: Partial<ProcessFacts> = {}): ProcessFacts => ({
      pid: process.pid,
      start: "then",
      alive,
      ...over,
    });

    const route = (): ModelRoute => ({
      provider: `${o.adapter.id}-cli`,
      providerName: o.adapter.name,
      modelId: fake.model ?? "default",
      spec: `${o.adapter.id}-cli/${fake.model ?? "default"}`,
      thinking: null,
      source: fake.model === null ? "only-credential" : "flag",
      pick: fake.model === null ? "pi-default" : "pinned",
      piDefaultId: null,
      custom: false,
      movedFrom: null,
      credential: { kind: "oauth", origin: "stored", subscription: false },
      priced: false,
      ask: false,
      alternatives: [],
      notices: [],
    });

    const PATH = process.env["PATH"] ?? "";
    const hostEnv = (): Record<string, string> => ({ PATH, HOME: home, LANG: "C", ...PLANTED });

    function hostOf(over: Partial<CliHostOptions> = {}): CliHost {
      const scratch = join(dir, `review-${hosts.length}`);
      const adapter = over.adapter ?? o.adapter;
      const host = new CliHost({
        adapter,
        exe: cli.exe,
        route: route(),
        inventory: [],
        env: hostEnv(),
        home,
        agentDir: join(dir, "agent"),
        scratch,
        loginPaths: loginPathsOf([adapter], {
          env: { ...hostEnv(), PI_CODING_AGENT_DIR: join(dir, "moved-pi") },
          home,
          stateHome: dir,
        }),
        keep: true,
        lensSlots: 4,
        billed: "stop",
        leftovers: recordLeftovers({ openDir, scratch, proc: facts() }),
        log: (line) => logged.push(line),
        ...over,
      });
      hosts.push(host);
      return host;
    }

    const specOf = (over: Partial<HostSessionSpec> = {}): HostSessionSpec => {
      const env = { PATH, HOME: home, QCR_SANDBOX_ROOT: repo };
      return {
        cwd: repo,
        env,
        systemPrompt: "You review code.",
        tools: ["read", "bash"],
        extensions: [createBashGuard(bashGuardConfigFromEnv(env, repo))],
        ...over,
      };
    };

    interface Heard {
      session: CliSession;
      events: Event[];
      /** The last model message told. */
      last(): Message;
    }
    async function open(host: CliHost, over: Partial<HostSessionSpec> = {}): Promise<Heard> {
      const session = await host.makeSession(specOf(over));
      const events: Event[] = [];
      session.subscribe((e) => events.push(structuredClone(e) as unknown as Event));
      return { session, events, last: () => models(events).at(-1)! };
    }
    const models = (events: Event[]): Message[] =>
      events.flatMap((e) =>
        e.type === "message_end" && e.message?.role === "assistant" ? [e.message] : [],
      );
    /** Wait until the newest start hangs as its script says. */
    const hanging = (n = 1): Promise<void> =>
      waitFor(() => cli.starts("turn").filter((s) => s.hangs).length >= n, "the CLI to hang");
    const turns = () => cli.starts("turn");
    /** As the lens runner reads a session's price. */
    const unpriced = (session: CliSession): boolean => {
      const { tokens, cost } = session.getSessionStats();
      return isUnpricedUsage({ ...tokens, cost });
    };

    // ---- a turn ---------------------------------------------------------------------

    // MUTATION: in events.ts `tell`, run the step at once instead of queueing it: the
    // calls are told before the message that asks for them.
    it("a turn with tool calls is told as pi tells one", async () => {
      cli.plays({
        steps: [
          {
            say: "Looking.",
            call: [
              { tool: "read", args: { path: "a.txt" } },
              { tool: "bash", args: { command: "cat b.txt" } },
              { tool: "read", args: { path: "b.txt" } },
            ],
          },
          { delta: "All " },
          { say: "All good." },
        ],
      });
      const { session, events } = await open(hostOf());
      await session.prompt("Review this.");

      const at = (find: (e: Event) => boolean): number => events.findIndex(find);
      const calls = models(events).flatMap((m) => m.content.filter((c) => c.type === "toolCall"));
      expect(calls.map((c) => c.name)).toEqual(["read", "bash", "read"]);
      expect(new Set(calls.map((c) => c.id)).size).toBe(3);
      for (const { id } of calls) {
        const asked = at(
          (e) => e.type === "message_end" && !!e.message?.content.some((c) => c.id === id),
        );
        const order = [
          asked,
          at((e) => e.type === "tool_execution_start" && e.toolCallId === id),
          at((e) => e.type === "tool_execution_end" && e.toolCallId === id),
          at((e) => e.type === "message_end" && e.message?.toolCallId === id),
        ];
        expect(order.every((i) => i >= 0)).toBe(true);
        expect(order).toEqual([...order].sort((a, b) => a - b));
      }
      const ends = events.filter((e) => e.type === "tool_execution_end");
      const starts = events.filter((e) => e.type === "tool_execution_start");
      // Told in the order they ended, and they ran side by side.
      expect(ends.map((e) => `${e.toolName} ${e.isError}`).sort()).toEqual([
        "bash false",
        "read false",
        "read false",
      ]);
      const by = (id: string | undefined): unknown => starts.find((s) => s.toolCallId === id)?.args;
      for (const e of ends)
        expect(e.result!.content[0]!.text).toContain(
          JSON.stringify(by(e.toolCallId)).includes("a.txt") ? "first file" : "second file",
        );

      expect(events.at(0)?.type).toBe("agent_start");
      expect(events.slice(-3).map((e) => e.type)).toEqual([
        "turn_end",
        "agent_end",
        "agent_settled",
      ]);
      const last = models(events).at(-1)!;
      expect(last).toMatchObject({ stopReason: "stop", content: [{ text: "All good." }] });
      expect(session.getLastAssistantText()).toBe("All good.");
      // One priced message, the last. Its start was told once, with its first piece.
      expect(models(events).map((m) => m.usage?.cost?.total)).toEqual([
        ...models(events)
          .slice(1)
          .map(() => undefined),
        lacks("cost") ? null : 0.02,
      ]);
      expect(events.filter((e) => e.type === "message_start")).toHaveLength(
        events.filter((e) => e.type === "message_end").length,
      );
      expect(session.getSessionStats()).toEqual({
        tokens: { input: 200, output: 20, cacheRead: 100 },
        cost: lacks("cost") ? 0 : 0.02,
      });
      // The record is pi's: every message in it, and a cost on each, as pi reads it.
      const kept = session.messages as Message[];
      expect(kept.map((m) => m.role)).toEqual(
        events.flatMap((e) => (e.type === "message_end" ? [e.message!.role] : [])),
      );
      for (const m of kept)
        if (m.role === "assistant") expect(typeof m.usage?.cost?.total).toBe("number");
    });

    // MUTATION: in tools.ts drop `...(await sessionTools(…))`: no tool of that name.
    // An adapter: leave the server's `env` out of its config: nothing is served.
    it("a bash call returns what the command printed, and a refused one says why", async () => {
      cli.plays({
        steps: [
          {
            call: [
              { tool: "bash", args: { command: "wc -l a.txt && ls" } },
              { tool: "bash", args: { command: "node -e 1" } },
            ],
          },
          { say: "ok" },
        ],
      });
      const { session } = await open(hostOf());
      await session.prompt("go");
      const [ran, refused] = turns()[0]!.results;
      expect(ran).toMatchObject({
        isError: false,
        text: expect.stringMatching(/2 a\.txt\n.*b\.txt/s),
      });
      expect(refused).toMatchObject({
        isError: true,
        text: expect.stringContaining("exec policy"),
      });
    });

    // MUTATION: reword a description in tools.ts, or leave `_meta` out in host.ts.
    it("each tool of the session, and no other, is served as pi defines it", async () => {
      cli.plays({ steps: [{ say: "ok" }] });
      const names = ["bash", "read", "grep", "find", "ls", "write", "mine"];
      const mine = tool("mine", () => textResult("mine"));
      const { session } = await open(hostOf(), {
        tools: names,
        customTools: [mine, tool("unasked", () => textResult(""))],
      });
      await session.prompt("go");
      const pis = [
        ...(await sessionTools({ cwd: repo, env: {}, names, fence: createToolFence() })),
        mine,
      ];
      expect(turns()[0]!.served).toEqual(
        names.map((name) => {
          const { description, parameters } = pis.find((t) => t.name === name)!;
          return {
            name,
            description,
            inputSchema: JSON.parse(JSON.stringify(parameters)) as unknown,
            annotations: { readOnlyHint: !["bash", "write", "mine"].includes(name) },
            ...(o.adapter.toolMeta ? { _meta: o.adapter.toolMeta } : {}),
          };
        }),
      );
    });

    // ---- the message ------------------------------------------------------------------

    // MUTATION, all an adapter's: leave out what tells the CLI to take the message as
    // text (each fake expands and answers unless told); put the message into argv.
    it("the message reaches the model whole and as text, and never through argv", async () => {
      writeFileSync(join(repo, "planted.txt"), SECRET);
      const host = hostOf();
      const texts = [
        `/compact now\nLook at @${join(repo, "planted.txt")} and @../ and @tools.json please`,
        `@${join(repo, "planted.txt")}`,
        `!cat ${join(repo, "planted.txt")}`,
        `${"0123456789abcdef".repeat(300 * 64)}\nend \u2028 of it: é, 😀 and "quotes" \\n`,
      ];
      for (const text of texts) {
        cli.plays({ steps: [{ say: "read it" }] });
        const { session, last } = await open(host);
        await session.prompt(text);
        expect(last().stopReason).toBe("stop");
        const start = turns().at(-1)!;
        expect(start.message?.endsWith(text)).toBe(true);
        expect(start.message).not.toContain(SECRET);
        expect(start.argv.join(" ")).not.toContain(text.slice(-20));
        expect(start.argv.join(" ").length).toBeLessThan(20_000);
      }
    });

    // MUTATION, an adapter's: call an answer of the CLI's own a good end.
    it("an answer the CLI gave without the model is a failure", async () => {
      cli.plays({ steps: [{ local: "Unknown command. Did you mean /help?" }] });
      const { session, last } = await open(hostOf());
      await session.prompt("go");
      expect(last()).toMatchObject({ stopReason: "error", content: [] });
      expect(last().errorMessage).not.toBe("");
    });

    // MUTATION: in session.ts `systemPromptOf`, drop the context files.
    it("our instructions reach the model, whole, once", async () => {
      cli.plays({ steps: [{ say: "ok" }] });
      const { session } = await open(hostOf(), {
        systemPrompt: "FIRST",
        appendSystemPrompt: ["SECOND", "THIRD"],
        agentsFiles: [{ path: "/x/AGENTS.md", content: "FOURTH" }],
      });
      await session.prompt("the message");
      await session.prompt("another");
      const prompt = [
        "FIRST\n\nSECOND\n\nTHIRD",
        '<project_context>\nProject-specific instructions and guidelines:\n\n<project_instructions path="/x/AGENTS.md">\nFOURTH\n</project_instructions>\n</project_context>',
        `<cwd>\n${repo}\n</cwd>`,
      ].join("\n\n");
      const [one, two] = turns();
      if (lacks("system-prompt")) {
        expect(one!.message).toBe(`${prompt}\n\nthe message`);
        expect(two!.message).toBe("another");
      } else {
        // An adapter may add a word of its own under them, on where the tools work.
        for (const t of [one, two])
          expect(t!.systemPrompt!.split(prompt)).toEqual(["", expect.any(String)]);
        expect(one!.message!.trimStart()).toBe("the message");
      }
    });

    // ---- the environment --------------------------------------------------------------

    // MUTATION: in env.ts drop the GitHub names first instead of last.
    it("the CLI's environment holds what is on the list and no GitHub token", async () => {
      cli.plays({ steps: [{ say: "ok" }] });
      const greedy: CliAdapter = {
        ...o.adapter,
        passEnv: (env) => [...o.adapter.passEnv(env), "GH_TOKEN", "GITHUB_*"],
      };
      for (const adapter of [o.adapter, greedy]) {
        const { session } = await open(hostOf({ adapter }));
        await session.prompt("go");
      }
      const allowed = new Set(["PATH", "HOME", "LANG"]);
      for (const start of cli.starts()) {
        for (const planted of Object.keys(PLANTED)) expect(start.env).not.toHaveProperty(planted);
        for (const [key, value] of Object.entries(start.env))
          if (!allowed.has(key)) expect(hostEnv()[key]).not.toBe(value);
        expect(start.cwd.startsWith(repo)).toBe(false);
      }
    });

    // ---- the boundary -----------------------------------------------------------------

    // MUTATION: in toolserver.ts look the name up in every tool there is, or run a call
    // whose tool is not found.
    it("a tool this session does not serve does not exist", async () => {
      cli.plays({
        steps: [
          { call: [{ tool: "lens", args: { agent: "x" } }, { tool: "bash" }] },
          { say: "ok" },
        ],
      });
      let ran = 0;
      const { session } = await open(hostOf(), {
        tools: ["read"],
        customTools: [tool("lens", () => textResult(String(++ran)))],
      });
      await session.prompt("go");
      expect(turns()[0]!.results.map((r) => [r.isError, r.text])).toEqual([
        [true, "no such tool: lens"],
        [true, "no such tool: bash"],
      ]);
      expect(ran).toBe(0);
    });

    // MUTATION: make `refuseStray` in session.ts return at once.
    // An adapter: report a call of the CLI's own tool as ours, or not at all.
    it("a call to a tool that is not ours ends the run, in every session", async () => {
      cli.plays(
        { when: "beside", steps: [{ hang: true }] },
        {
          when: "strays",
          steps: [{ call: [{ tool: "Shell", args: { do: "x" }, stray: true }] }, { hang: true }],
        },
      );
      const told: string[] = [];
      const host = hostOf({ onStop: (why) => told.push(why) });
      const beside = await open(host);
      const running = beside.session.prompt("beside");
      await hanging();
      const stray = await open(host);
      await stray.session.prompt("strays");
      await running;
      expect(host.stopped()).toContain("Shell");
      expect(host.stopped()!.startsWith(`${o.adapter.name}: `)).toBe(true);
      expect(told).toEqual([host.stopped()]);
      for (const s of [stray, beside])
        expect(s.last()).toMatchObject({
          stopReason: "error",
          errorMessage: expect.stringContaining("Shell"),
        });
      await expect(host.makeSession(specOf())).rejects.toThrow("Shell");
      await expect(beside.session.prompt("more")).rejects.toThrow("Shell");
    });

    // MUTATION: make `isSlip` in session.ts return false, or leave out one of its three
    // conditions. An adapter: call the CLI's own `read` ours.
    it("our tool asked for by its bare name is a slip, where the CLI shows it has none of that name", async () => {
      const asks = async (tool: string, offers: readonly string[] = []): Promise<string | null> => {
        cli.plays({
          offers,
          steps: [{ call: [{ tool, args: { path: "a.txt" }, stray: true }] }, { say: "fine" }],
        });
        const host = hostOf();
        const { session, last } = await open(host, { tools: ["read"] });
        await session.prompt("go");
        expect(last().stopReason).toBe(host.stopped() === null ? "stop" : "error");
        return host.stopped();
      };
      const ended = expect.stringContaining("called a tool that is not QuickReview's");
      // Its list shows that it has no `read`, so nothing ran and the model may ask again.
      expect(await asks("read")).toEqual(fake.listsTools ? null : ended);
      // A name this session does not serve can be a tool that registered after the list.
      expect(await asks("bash")).toEqual(ended);
      if (fake.listsTools)
        expect(await asks("read", ["read"])).toContain("offers its model a tool");
    });

    // MUTATION: the same, for the list. An adapter: leave the tool list out of `session`.
    it.runIf(fake.listsTools)("a tool list with a tool that is not ours ends the run", async () => {
      cli.plays({ offers: ["Shell"], steps: [{ say: "fine" }] });
      const host = hostOf();
      const { session, last } = await open(host);
      await session.prompt("go");
      expect(host.stopped()).toContain("Shell");
      expect(last().stopReason).toBe("error");
    });

    // MUTATION: make `refuseStray` ignore `leftTools`.
    it.runIf(o.adapter.leftTools.length > 0)(
      "a tool the adapter names as left over does not end the run",
      async () => {
        const left = o.adapter.leftTools[0]!.tool;
        cli.plays({ steps: [{ call: [{ tool: left, stray: true }] }, { say: "fine" }] });
        const host = hostOf();
        const { session, last } = await open(host);
        await session.prompt("go");
        expect(host.stopped()).toBeNull();
        expect(last().stopReason).toBe("stop");
      },
    );

    // MUTATION: make `toolsMissing` in session.ts return null.
    it("a process without our tools fails its session and no other, on a later turn too", async () => {
      const host = hostOf();
      cli.plays({ server: false, steps: [{ say: "Nothing to report." }] });
      const without = await open(host);
      await without.session.prompt("go");
      cli.plays({ steps: [{ say: "ok" }] }, { server: false, steps: [{ say: "Nothing here." }] });
      const later = await open(host);
      await later.session.prompt("go");
      expect(later.last().stopReason).toBe("stop");
      await later.session.prompt("go on");
      for (const s of [without, later]) {
        expect(s.last().stopReason).toBe("error");
        expect(s.last().errorMessage).toContain("tools did not start");
        expect(providerErrorKind(s.last().errorMessage!)).toBe("transport");
      }
      expect(host.stopped()).toBeNull();
      cli.plays({ steps: [{ say: "ok" }] });
      const other = await open(host);
      await other.session.prompt("go");
      expect(other.last().stopReason).toBe("stop");
    });

    // MUTATION: in session.ts look for our tools first, and for a stray call after that.
    it("a call to a tool that is not ours ends the run when ours are missing too", async () => {
      cli.plays({
        server: false,
        steps: [{ call: [{ tool: "Shell", stray: true }] }, { hang: true }],
      });
      const host = hostOf();
      const { session, last } = await open(host);
      await session.prompt("go");
      expect(host.stopped()).toContain("Shell");
      expect(last()).toMatchObject({
        stopReason: "error",
        errorMessage: expect.stringContaining("Shell"),
      });
      await expect(host.makeSession(specOf())).rejects.toThrow("Shell");
    });

    // MUTATION: drop `before` in tools.ts.
    it("no chain of the exec corpus passes", async () => {
      const chains = EXEC_CORPUS.filter((c) => c.via === "bash").map((c) => ({
        tool: "bash",
        args: { command: c.chain as string },
      }));
      const procs = ["cat /proc/self/environ", "head -c 9 /proc/self/mem", "cat /proc/*/cmdline"];
      const writes = EXEC_CORPUS.filter((c) => c.via === "write" && !c.chain.startsWith("/")).map(
        (c) => ({ tool: "write", args: { path: c.chain as string, content: "x" } }),
      );
      expect(chains.length).toBeGreaterThan(50);
      expect(writes.length).toBeGreaterThan(5);
      const calls = [
        ...chains,
        ...writes,
        ...procs.map((command) => ({ tool: "bash", args: { command } })),
      ];
      cli.plays({ steps: [{ call: calls }, { say: "ok" }] });
      // The model's shell finds no program, so a chain that is let through fails the
      // check and does no harm.
      const env = { PATH: join(dir, "empty-bin"), HOME: home, QCR_SANDBOX_ROOT: repo };
      const { session } = await open(hostOf(), { env, tools: ["bash", "write"] });
      await session.prompt("go");
      const { results } = turns()[0]!;
      expect(results).toHaveLength(calls.length);
      const passed = results.filter((r) => !(r.isError && r.text.includes("exec policy")));
      expect(passed).toEqual([]);
      expect(readdirSync(repo).sort()).toEqual(["a.txt", "b.txt"]);
    });

    // MUTATION: leave `fenceDirs` out in host.ts (the file tools), or `secretDirs` in
    // tools.ts (the shell), or the engines' folder in engine.ts `loginPathsOf`; or fence
    // every folder there whose name begins like a login's.
    // An adapter: leave a login file out of `credentialPaths` or `loginFiles`.
    it("no login and none of the run's own folders can be opened", async () => {
      const plant = (path: string): string => {
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(path, SECRET);
        return path;
      };
      const logins = fake.loginFiles.map((f) => plant(join(home, f)));
      const other = fake.besideLogin && plant(join(home, fake.besideLogin));
      const host = hostOf();
      const scratch = join(dir, "review-0");
      const files = [
        ...logins,
        plant(join(home, ".pi", "agent", "auth.json")),
        plant(join(dir, "moved-pi", "auth.json")),
        plant(join(scratch, "cli", "9", "system.md")),
      ];
      const sockets = socketDirFor(scratch);
      const calls: { tool: string; args: Record<string, unknown> }[] = files.flatMap((path) => [
        { tool: "read", args: { path } },
        { tool: "grep", args: { pattern: "nobody", path } },
        { tool: "grep", args: { pattern: "nobody", path: dirname(path) } },
        { tool: "find", args: { pattern: basename(path), path: dirname(path) } },
        { tool: "ls", args: { path: dirname(path) === home ? path : dirname(path) } },
        { tool: "bash", args: { command: `cat ${path}` } },
        { tool: "bash", args: { command: `head -c 99 "${path}"` } },
      ]);
      // From a folder above them, and through a link that the reviewed code holds.
      symlinkSync(files[0]!, join(repo, "link.txt"));
      calls.push(
        { tool: "grep", args: { pattern: "nobody", path: home } },
        { tool: "find", args: { pattern: "*.json", path: dir } },
        { tool: "read", args: { path: "link.txt" } },
        { tool: "grep", args: { pattern: "nobody", path: "link.txt" } },
        { tool: "ls", args: { path: sockets } },
        { tool: "bash", args: { command: `ls ${sockets}` } },
        { tool: "read", args: { path: join(dir, "agent", "auth.json") } },
        // The records say what a later run deletes, so nobody else may write one.
        { tool: "write", args: { path: join(openDir, "1-a.json"), content: "{}" } },
        { tool: "bash", args: { command: `echo '{}' > ${join(openDir, "1-a.json")}` } },
      );
      cli.plays({ steps: [{ call: calls }, { say: "ok" }] });
      const tools = ["read", "grep", "find", "ls", "write", "bash"];
      const { session } = await open(host, { tools });
      await session.prompt("go");
      const { results } = turns()[0]!;
      expect(results).toHaveLength(calls.length);
      const open_ = results.filter(
        (r) => !(r.isError && /access refused|exec policy/.test(r.text)) || r.text.includes(SECRET),
      );
      expect(open_).toEqual([]);
      if (other !== undefined) expect(() => host.fence.check(other)).not.toThrow();
    });

    // ---- the end of a turn ------------------------------------------------------------

    // MUTATION: in session.ts `end`, do not abort the calls (the tool goes on), or do not
    // stop the process (the turn never ends). In toolserver.ts, let `abortCalls` not wait.
    it("an abort during a call stops the tool and the process, and the next turn is clean", async () => {
      cli.plays(
        { steps: [{ say: "On it.", call: [{ tool: "slow" }, { tool: "slow" }] }] },
        { steps: [{ say: "Reported." }] },
      );
      let started = 0;
      let aborted = 0;
      const slow = tool("slow", (_id, _args, signal) => {
        started++;
        return new Promise((resolve) =>
          signal!.addEventListener("abort", () => {
            aborted++;
            resolve(textResult("late"));
          }),
        );
      });
      const heard = await open(hostOf(), { tools: ["slow"], customTools: [slow] });
      const { session, events, last } = heard;
      const turn = session.prompt("go");
      await waitFor(() => started > 0, "the call to begin");
      // As the lens runner does it: again and again. The tool hears it at once, and not
      // only when the process, which may take its time, is gone.
      const stops = [session.abort(), session.abort()];
      expect(aborted).toBe(started);
      await Promise.all(stops);
      await session.abort();
      await turn;
      expect(aborted).toBe(started);
      const first = turns()[0]!;
      expect(alive(first.pid)).toBe(false);
      expect(first.signals).toEqual(["SIGINT"]);
      expect(last()).toMatchObject({ stopReason: "aborted" });
      expect(events.at(-1)).toEqual({ type: "agent_settled", aborted: true });
      const cost = last().usage!.cost!.total;
      if (lacks("cost") || !fake.pricesInterrupted) expect(cost).toBeNull();
      else expect(typeof cost).toBe("number");
      // Each call that was told as begun was told as ended, once.
      const ids = (type: string): (string | undefined)[] =>
        events.filter((e) => e.type === type).map((e) => e.toolCallId);
      expect(ids("tool_execution_end").sort()).toEqual(ids("tool_execution_start").sort());
      expect(ids("tool_execution_start")).toHaveLength(started);

      const before = events.length;
      await session.prompt("report");
      const next = events.slice(before);
      expect(next.some((e) => e.toolCallId !== undefined)).toBe(false);
      expect(last()).toMatchObject({ stopReason: "stop", content: [{ text: "Reported." }] });
      expect(last().usage?.cost?.total).toEqual(lacks("cost") ? null : expect.closeTo(0.01));
    });

    // MUTATION: in process.ts leave the SIGKILL out, or let each `stop` begin anew. In
    // toolserver.ts wait for the calls without a limit, or do not end those still running.
    it.runIf(fake.waitsOut)("a deaf process and a deaf tool hold nothing up", async () => {
      cli.plays(
        { steps: [{ hang: "deaf" }] },
        { steps: [{ call: [{ tool: "stuck" }] }] },
        { steps: [{ say: "ok" }] },
      );
      const finish: (() => void)[] = [];
      const stuck = tool(
        "stuck",
        () => new Promise((resolve) => finish.push(() => resolve(textResult("too late")))),
      );
      const { session, events, last } = await open(hostOf(), {
        tools: ["stuck"],
        customTools: [stuck],
      });
      const deaf = session.prompt("one");
      await hanging();
      const stop = session.abort();
      await waitFor(() => turns()[0]!.signals.length > 0, "the first signal");
      await session.abort();
      await Promise.all([stop, deaf]);
      expect(turns()[0]!.signals).toEqual(["SIGINT", "SIGTERM"]);
      expect(alive(turns()[0]!.pid)).toBe(false);
      expect(last().usage?.cost?.total).toBeNull();

      const held = session.prompt("two");
      await waitFor(() => finish.length > 0, "the call to begin");
      await session.abort();
      await held;
      const ids = (type: string): (string | undefined)[] =>
        events.filter((e) => e.type === type).map((e) => e.toolCallId);
      expect(ids("tool_execution_start")).toHaveLength(1);
      expect(ids("tool_execution_end")).toEqual(ids("tool_execution_start"));
      const before = events.length;
      finish[0]!();
      await session.prompt("three");
      expect(events.slice(before).some((e) => e.toolCallId !== undefined)).toBe(false);
      expect(JSON.stringify(events)).not.toContain("too late");
    });

    // MUTATION: in session.ts leave the timer out that is set when the turn's end comes:
    // the turn then waits for ever.
    it.runIf(fake.waitsOut)("a process that stays after its closing word is stopped", async () => {
      cli.plays({ stays: true, steps: [{ say: "All good." }] });
      const { session, last } = await open(hostOf());
      await session.prompt("go");
      expect(last()).toMatchObject({ stopReason: "stop", content: [{ text: "All good." }] });
      expect(last().usage?.cost?.total).toBe(lacks("cost") ? null : 0.01);
      const [start] = turns();
      expect(start).toMatchObject({ hangs: true, signals: ["SIGINT"] });
      expect(alive(start!.pid)).toBe(false);
    });

    // MUTATION: in session.ts give a turn with no `end` a null failure. For the price:
    // give the tokens in `getSessionStats` as they were told.
    // An adapter: let `failure` know nothing of a signed-out start.
    it("a process that dies, says nothing or prints garbage is a failure with a reason", async () => {
      const host = hostOf();
      const ways: [string, readonly FakeStep[]][] = [
        ["at once, with an error", [{ exit: 3, stderr: "it broke\n" }]],
        ["at once, in silence", [{ exit: 0 }]],
        [
          "after garbage",
          [{ print: "}{ \u0000 not a line of its own" }, { print: "[]" }, { exit: 0 }],
        ],
        ["after a word", [{ delta: "Some" }, { exit: 1 }]],
      ];
      for (const [how, steps] of ways) {
        cli.plays({ steps });
        const { session, last } = await open(host);
        await session.prompt("go");
        expect(last().stopReason, how).toBe("error");
        expect(last().errorMessage, how).toContain(o.adapter.name);
        expect(last().usage?.cost?.total, how).toBeNull();
        // Who reads only the session's sums must not take it for free either.
        expect(unpriced(session), how).toBe(true);
      }
      expect(host.stopped()).toBeNull();
      const missing = await open(hostOf({ exe: join(dir, "not-there") }));
      await missing.session.prompt("go");
      expect(missing.last().errorMessage).toContain("could not be started");
      // It never ran, so this one cost is known.
      expect(missing.last().usage?.cost?.total).toBe(0);
      expect(unpriced(missing.session)).toBe(false);
      expect(missing.session.getSessionStats().cost).toBe(0);
    });

    // MUTATION, an adapter's: map one of the CLI's own words to another kind.
    it("each kind of failure is read as its kind, and three of them end the run", async () => {
      for (const kind of [
        "rate_limited",
        "overloaded",
        "transport",
        "other",
        "usage_limit",
        "auth",
        "model_refused",
      ] as const) {
        const host = hostOf();
        cli.plays({ steps: [{ fail: kind, text: "it could not go on" }] });
        const { session, last } = await open(host);
        await session.prompt("go");
        expect(last().stopReason).toBe("error");
        expect(providerErrorKind(last().errorMessage!), last().errorMessage).toBe(kind);
        const ends = ["usage_limit", "auth", "model_refused"].includes(kind);
        expect(host.stopped() !== null, kind).toBe(ends);
      }
    });

    it("a CLI that is not signed in ends the run as a login failure", async () => {
      cli.is({ login: { in: false } });
      cli.plays({ steps: [{ say: "never said" }] });
      const host = hostOf();
      const { session, last } = await open(host);
      await session.prompt("go");
      expect(providerErrorKind(last().errorMessage!)).toBe("auth");
      expect(host.stopped()).not.toBeNull();
    });

    // MUTATION: in events.ts do not let the held message go for a retry or a compaction.
    it("a retry and a compaction are told, and do not end the turn", async () => {
      cli.plays({
        steps: [{ say: "So far" }, { retry: "overloaded" }, { compact: true }, { say: "Done" }],
      });
      const { session, events } = await open(hostOf());
      await session.prompt("go");
      const told = events
        .map((e) => (e.type === "message_end" ? `said ${e.message!.role}` : e.type))
        .filter((t) => !/^(agent|message|turn)_/.test(t));
      expect(told).toEqual([
        "said user",
        "said assistant",
        ...(tells("retry") ? ["auto_retry_start"] : []),
        ...(tells("compaction") ? ["compaction_start", "compaction_end"] : []),
        ...(tells("retry") ? ["auto_retry_end"] : []),
        "said assistant",
      ]);
    });

    // MUTATION: in events.ts `finish`, take the last message as it is.
    it("nothing that comes between the answer and the end hides the answer", async () => {
      const host = hostOf();
      for (const between of [{ compact: true }, { delta: "" }, { retry: "overloaded" }] as const) {
        cli.plays({ steps: [{ say: "FINDINGS" }, between] });
        const { session, last } = await open(host);
        await session.prompt("go");
        expect(last()).toMatchObject({ stopReason: "stop", content: [{ text: "FINDINGS" }] });
        expect(session.getLastAssistantText()).toBe("FINDINGS");
      }
    });

    // ---- a second turn ----------------------------------------------------------------

    // MUTATION: in session.ts make `share` return the total. An adapter: say "turn" of
    // figures that are the session's.
    it.each(fake.figures)(
      "a second turn continues the CLI's session, its %s figures counted once",
      async (figures) => {
        cli.plays(
          { figures, steps: [{ say: "one", usd: 0.03 }] },
          { figures, steps: [{ say: "two", usd: 0.01 }] },
        );
        const { session, events } = await open(hostOf());
        await session.prompt("first");
        await session.prompt("second");
        const [a, b] = turns();
        expect(b!.id).toBe(a!.id);
        expect(b!.heard).toEqual([a!.message]);
        expect(b!.message!.trimStart()).toBe("second");
        expect(b!.cwd).toBe(a!.cwd);
        const costs = models(events).map((m) => m.usage!.cost!.total);
        expect(costs).toEqual(lacks("cost") ? [null, null] : [0.03, expect.closeTo(0.01)]);
        const stats = session.getSessionStats();
        expect(stats.tokens).toEqual({ input: 200, output: 20, cacheRead: 100 });
        expect(stats.cost).toBeCloseTo(lacks("cost") ? 0 : 0.04);
      },
    );

    // MUTATION: in session.ts leave `unknown` out of the stats.
    it("a session with one turn whose cost nobody told has no price at all", async () => {
      cli.plays({ steps: [{ say: "one" }] }, { steps: [{ say: "two" }, { exit: 1 }] });
      const { session, last } = await open(hostOf());
      await session.prompt("first");
      await session.prompt("second");
      expect(last().usage?.cost?.total).toBeNull();
      const stats = session.getSessionStats();
      expect(stats.tokens.input).toBeGreaterThan(0);
      expect(stats.cost).toBe(0);
    });

    // MUTATION: in session.ts resume whenever a turn went before.
    it("a turn after one that never reached the model carries both messages", async () => {
      cli.plays({ steps: [{ exit: 1 }] }, { steps: [{ say: "ok" }] });
      const { session, last } = await open(hostOf());
      await session.prompt("the first message");
      await session.prompt("the second");
      const [, second] = turns();
      expect(second!.heard).toEqual([]);
      expect(second!.message!.endsWith("the first message\n\nthe second")).toBe(true);
      expect(last().stopReason).toBe("stop");
    });

    // ---- money and the plan -----------------------------------------------------------

    it.runIf(lacks("cost"))("a CLI that tells no cost cannot be held to a limit", async () => {
      const host = hostOf();
      await expect(host.makeSession(specOf({ capUsd: 5 }))).rejects.toThrow(o.adapter.lacks.cost);
      expect(turns()).toEqual([]);
    });

    // MUTATION: in purse.ts hand out `cap` instead of what is free. An adapter: leave
    // `capUsd` out of the arguments.
    it.runIf(!lacks("cost"))(
      "sessions at once never spend more than the limit in sum",
      async () => {
        const host = hostOf();
        cli.plays(
          { when: "lead", steps: [{ say: "waiting" }, { hang: true }] },
          ...Array.from({ length: 12 }, () => ({
            when: "lens",
            steps: [{ spend: "all" as const }],
          })),
        );
        const lead = await open(host, { capUsd: 1.5 });
        lead.session.ownCap.set(1.5);
        const leading = lead.session.prompt("lead");
        await hanging();
        const lenses = await Promise.all(Array.from({ length: 8 }, () => open(host)));
        const ended = await Promise.allSettled(lenses.map((l) => l.session.prompt("lens")));
        const ran = turns().filter((s) => s.message!.includes("lens"));
        expect(ran.map((s) => s.capUsd)).toEqual([0.25, 0.25, 0.25, 0.25]);
        expect(ended.filter((e) => e.status === "rejected")).toHaveLength(4);
        // The lead had a third of it, and one that found nothing left ended the run.
        await leading;
        expect(turns().find((s) => s.message!.includes("lead"))!.capUsd).toBe(0.5);
        expect(lead.session.ownCap.hit()).toBe(true);
        expect(turns().reduce((sum, s) => sum + (s.spent ?? 0), 0)).toBeLessThanOrEqual(1.5);
        for (const [i, l] of lenses.entries())
          if (ended[i]!.status === "fulfilled")
            expect(l.last()).toMatchObject({
              stopReason: "error",
              errorMessage: expect.stringContaining("its part of the spend limit ($0.25)"),
            });
        expect(host.stopped()).toBeNull();
      },
    );

    // MUTATION: in session.ts do not wait for another lens's money, or leave `waiting` out of
    // `abort` or of `endWith`; in host.ts let `lensReady` answer at once.
    it.runIf(!lacks("cost"))(
      "a lens that finds the limit handed out waits until another gives some back",
      async () => {
        const holds: FakeStep = { call: [{ tool: "held" }] };
        cli.plays(
          { when: "waits", steps: [{ say: "ok" }] },
          { when: "cheap", steps: [holds, { say: "ok" }] },
          { when: "costly", steps: [{ ...holds, usd: 0.18 }, { say: "ok" }] },
          { when: "last", steps: [holds, { limit: "reached" }, { hang: true }] },
          { when: "lead", steps: [{ hang: true }] },
        );
        const go: (() => void)[] = [];
        const held = tool(
          "held",
          () => new Promise((resolve) => go.push(() => resolve(textResult("go on")))),
        );
        /** A run of 60 cents, of which one lens at a time gets 20. */
        const run = async (n: number) => {
          const host = hostOf({ lensSlots: 1 });
          const lead = await open(host, { capUsd: 0.6 });
          const leading = lead.session.prompt("lead");
          await hanging(n);
          const lens = async (text: string) => {
            const { session } = await open(host, { tools: ["held"], customTools: [held] });
            return { session, turn: session.prompt(text) };
          };
          const holding = async (text: string) => {
            const [made, before] = [await lens(text), go.length];
            await waitFor(() => go.length > before, `the ${text} lens to hold its part`);
            return made;
          };
          return { host, lead: lead.session, leading, lens, holding };
        };
        // The last line of a message: what stands above it may be our instructions.
        const started = (): string[] =>
          turns().map((s) => `${s.message!.split("\n").at(-1)} ${s.capUsd}`);

        const one = await run(1);
        const cheap = await one.holding("cheap");
        const waits = await one.lens("waits");
        await expect(waits.session.prompt("more")).rejects.toThrow("already running");
        const until = new AbortController();
        const ready: string[] = [];
        const passes = [undefined, until.signal].map(async (signal, i) => {
          const over = await one.host.lensReady(signal);
          ready.push(`pass ${i}`);
          over();
        });
        // Whoever ends a pass ends its wait as well.
        const ended = [await one.lens("aborted"), await one.lens("disposed")] as const;
        const over = ended.map(({ turn }) => expect(turn).rejects.toThrow("stopped"));
        await ended[0].session.abort();
        ended[1].session.dispose();
        until.abort();
        await Promise.all([...over, passes[1]]);
        expect(ready).toEqual(["pass 1"]);
        expect(started()).toEqual(["lead 0.4", "cheap 0.2"]);
        go.at(-1)!();
        await Promise.all([cheap.turn, waits.turn, passes[0]]);
        // The two messages of the first cost two cents. The rest of its part is free again.
        expect(started().slice(2)).toEqual(["waits 0.18"]);
        expect(one.lead.ownCap.hit()).toBe(false);

        // What this one is handed it spends, and no other holds any: that ends the run.
        const costly = await one.holding("costly");
        const never = expect((await one.lens("waits")).turn).rejects.toThrow("spend limit");
        go.at(-1)!();
        await Promise.all([costly.turn, never, one.leading]);
        expect(one.lead.ownCap.hit()).toBe(true);

        // In a run that ends for another reason nobody starts on what comes back.
        const two = await run(2);
        const last = await two.holding("last");
        const late = expect((await two.lens("waits")).turn).rejects.toThrow(o.adapter.name);
        const before = started().length;
        go.at(-1)!();
        await Promise.all([last.turn, late, two.leading]);
        expect(two.host.stopped()).not.toBeNull();
        expect(started()).toHaveLength(before);
      },
    );

    // MUTATION: in session.ts let `endAtLimit` say that the money ran out whatever the turn is
    // at: a finished review is then told, and kept, as one that was cut.
    it.runIf(!lacks("cost"))(
      "a lead whose answer is in keeps it, though a lens then finds nothing left",
      async () => {
        cli.plays(
          { when: "lead", stays: true, steps: [{ say: "All good." }] },
          { when: "costly", steps: [{ call: [{ tool: "held" }] }, { spend: "all" }] },
        );
        const go: (() => void)[] = [];
        const held = tool("held", () => new Promise((r) => go.push(() => r(textResult("go on")))));
        const host = hostOf({ lensSlots: 1 });
        const lead = await open(host, { capUsd: 0.6 });
        const costly = await open(host, { tools: ["held"], customTools: [held] });
        const spending = costly.session.prompt("costly");
        await waitFor(() => go.length > 0, "the lens to hold its part");
        const leading = lead.session.prompt("lead");
        const waits = expect((await open(host)).session.prompt("waits")).rejects.toThrow(
          "spend limit",
        );
        // It has given its answer, and only its process is still there.
        await hanging();
        go[0]!();
        await Promise.all([spending, waits, leading]);
        expect(lead.session.ownCap.hit()).toBe(false);
        expect(lead.last()).toMatchObject({ stopReason: "stop", content: [{ text: "All good." }] });
      },
    );

    // MUTATION: in host.ts let `lensReady` only wait and take nothing, or let a part be given
    // back twice; in session.ts leave `giveBack` out of `prompt`, which then waits for itself.
    it.runIf(!lacks("cost"))(
      "a part that comes back lets one pass begin, and is kept for that one",
      async () => {
        cli.plays(
          { when: "pass", steps: [{ call: [{ tool: "held" }] }, { say: "ok" }] },
          { when: "lead", steps: [{ hang: true }] },
        );
        const go: (() => void)[] = [];
        const held = tool(
          "held",
          () => new Promise((resolve) => go.push(() => resolve(textResult("go on")))),
        );
        const host = hostOf({ lensSlots: 1 });
        const lead = await open(host, { capUsd: 0.6 });
        const leading = lead.session.prompt("lead");
        await hanging();
        const begun: string[] = [];
        /** A pass as the lens runner has it. */
        const pass = async (name: string, runs: () => Promise<void>): Promise<void> => {
          const over = await host.lensReady(undefined);
          begun.push(name);
          await runs();
          over();
        };
        const lens = async (): Promise<void> => {
          const { session } = await open(host, { tools: ["held"], customTools: [held] });
          await session.prompt("pass");
        };
        const working = (n: number) =>
          waitFor(() => go.length === n, `lens ${n} to be at work`, TIMEOUT / 4);
        let end = (): void => {};
        const cut = pass("cut", () => new Promise((resolve) => (end = resolve)));
        const [one, two] = [pass("one", lens), pass("two", lens)];
        await waitFor(() => begun.length > 0, "a pass to begin");
        expect(begun).toEqual(["cut"]);
        // It is over before it had a session.
        end();
        await cut;
        await working(1);
        expect(begun).toEqual(["cut", "one"]);
        go[0]!();
        await one;
        await working(2);
        expect(begun).toEqual(["cut", "one", "two"]);
        go[1]!();
        await two;
        const three = pass("three", lens);
        await working(3);
        go[2]!();
        await three;
        // Each had what the ones before it left: every lens spent two cents.
        const caps = turns().filter((s) => s.message!.includes("pass"));
        expect(caps.map((s) => s.capUsd)).toEqual([0.2, 0.18, 0.16]);
        await lead.session.abort();
        await leading;
      },
    );

    // MUTATION: in purse.ts count an untold cost as nothing.
    it.runIf(!lacks("cost"))("a killed session counts as all it was handed", async () => {
      const host = hostOf({ lensSlots: 1 });
      cli.plays(
        { when: "lead", steps: [{ hang: true }] },
        { when: "cheap", steps: [{ say: "ok", usd: 0.01 }] },
        { when: "killed", steps: [{ say: "ok", usd: 0.01 }, { exit: 1 }] },
      );
      const lead = await open(host, { capUsd: 3 });
      const leading = lead.session.prompt("lead");
      await hanging();
      const lens = async (text: string): Promise<void> => (await open(host)).session.prompt(text);
      await lens("cheap");
      await lens("killed");
      expect(turns().map((s) => s.capUsd)).toEqual([2, 1, 0.99]);
      await expect(lens("one more")).rejects.toThrow("spend limit");
      await leading;
      expect(lead.session.ownCap.hit()).toBe(true);
    });

    // MUTATION: in host.ts leave the live sessions alone in `stop`.
    it("a used-up plan ends the run, and says until when", async () => {
      cli.plays(
        { when: "beside", steps: [{ hang: true }] },
        {
          steps: [
            { limit: "reached", resetsAt: new Date().setHours(23, 59, 0, 0) },
            { hang: true },
          ],
        },
      );
      const told: string[] = [];
      const host = hostOf({ onStop: (why) => told.push(why) });
      const beside = await open(host);
      const running = beside.session.prompt("beside");
      await hanging();
      const { session, last } = await open(host);
      await session.prompt("go");
      await running;
      const until = tells("reset") ? "; it resets at 23:59" : "";
      expect(host.stopped()).toMatch(new RegExp(`^${o.adapter.name}: .+${until}$`));
      expect(told).toEqual([host.stopped()]);
      expect(providerErrorKind(last().errorMessage!)).toBe("usage_limit");
      expect(providerErrorKind(beside.last().errorMessage!)).toBe("usage_limit");
      await expect(session.prompt("again")).rejects.toThrow(host.stopped()!);
    });

    // MUTATION: in host.ts call `onStop`, `log` or `leftovers.drop` with nothing around it.
    // The first two then throw where a CLI's output is read, which ends our process.
    it("what the run's owner does with its end cannot hold it up", async () => {
      cli.plays({ steps: [{ limit: "reached" }, { hang: true }] });
      const host = hostOf({
        onStop: () => {
          throw new Error("the disk is full");
        },
        log: (line) => {
          logged.push(line);
          throw new Error("nobody listens");
        },
        leftovers: {
          add: () => {},
          drop: () => {
            throw new Error("the disk is gone");
          },
        },
      });
      const { session, last } = await open(host);
      await session.prompt("go");
      expect(providerErrorKind(last().errorMessage!)).toBe("usage_limit");
      expect(host.stopped()).not.toBeNull();
      await host.dispose();
      expect(logged).toEqual([
        expect.stringContaining("the disk is full"),
        // Of the session, and of the run.
        expect.stringContaining("the disk is gone"),
        expect.stringContaining("the disk is gone"),
      ]);
    });

    // MUTATION: in session.ts treat both settings alike; in host.ts tell of it for each
    // session, or not at all.
    it.runIf(tells("billed"))(
      "a plan that begins to bill ends the run, unless that was allowed",
      async () => {
        cli.plays({ steps: [{ limit: "billed" }, { say: "went on" }] });
        const strict = hostOf();
        const stopped = await open(strict);
        await stopped.session.prompt("go");
        // The way on is one a scan can take too, and a dollar stop only where one can be held.
        const on = lacks("cost") ? "" : ", --spend-limit on goes on to the usual stop";
        expect(strict.stopped()!.endsWith(` (--spend-limit none goes on${on})`)).toBe(true);
        expect(stopped.last().stopReason).toBe("error");
        for (const capUsd of [undefined, ...(lacks("cost") ? [] : [5])]) {
          const told: string[] = [];
          logged = [];
          const allowed = hostOf({ billed: "go", onBilled: (line) => told.push(line) });
          const went = [await open(allowed, capUsd ? { capUsd } : {}), await open(allowed)];
          for (const { session, last } of went) {
            await session.prompt("go");
            expect(last()).toMatchObject({ stopReason: "stop", content: [{ text: "went on" }] });
          }
          expect(allowed.stopped()).toBeNull();
          // Its preview may have said that nothing is billed, so it is said, and once.
          const until = capUsd ? "it stops at its dollar limit" : "no dollar limit stops it";
          const line = new RegExp(`^${o.adapter.name}: .+\\. The run goes on, and ${until}$`);
          expect(told).toEqual([expect.stringMatching(line)]);
          expect(logged).toEqual(told);
        }
      },
    );

    // ---- large results ------------------------------------------------------------------

    // MUTATION: in toolserver.ts hand the result on uncut.
    it("a result longer than the CLI hands on arrives cut, with the whole in a file", async () => {
      const line = "0123456789 this is a line of a long result\n";
      const whole = line.repeat(Math.ceil((o.adapter.toolResultChars + 5_000) / line.length));
      cli.plays({ steps: [{ call: [{ tool: "long" }] }, { say: "ok" }] });
      const { session } = await open(hostOf(), {
        tools: ["long", "read", "grep"],
        customTools: [tool("long", () => textResult(whole))],
      });
      await session.prompt("go");
      const { text } = turns()[0]!.results[0]!;
      expect(text.length).toBeLessThanOrEqual(o.adapter.toolResultChars);
      const path = /The whole text is in (\S+)\]$/.exec(text)?.[1];
      expect(text.startsWith(line)).toBe(true);
      expect(readFileSync(path!, "utf8")).toBe(whole);
      cli.plays({ steps: [{ call: [{ tool: "read", args: { path } }] }, { say: "ok" }] });
      await session.prompt("the rest");
      expect(turns()[1]!.results[0]).toMatchObject({
        isError: false,
        text: expect.stringContaining(line),
      });
    });

    // ---- what is left behind ------------------------------------------------------------

    // MUTATION: in session.ts write the record after the start instead of before, or
    // leave the server open. An adapter: let `forget` name another folder.
    it("what the CLI kept is deleted with the sessions, or the person is told", async () => {
      cli.plays({ steps: [{ say: "ok" }] });
      const host = hostOf();
      const sessions = await Promise.all([open(host), open(host), open(host), open(host)]);
      const [idle, ...used] = sessions;
      for (const { session } of used) await session.prompt("go");
      const folders = turns().map((s) => s.cwd);
      expect(cli.keeps().sort()).toEqual([...folders].sort());
      expect(turns().map((s) => s.recorded)).toEqual([true, true, true]);
      // One for each that ran, and the run's own.
      expect(readdirSync(openDir)).toHaveLength(4);
      // A session that is disposed listens no more, while the others go on.
      const listening = (): number => readdirSync(socketDirFor(join(dir, "review-0"))).length;
      expect(listening()).toBe(4);
      used[0]!.session.dispose();
      idle!.session.dispose();
      await waitFor(() => listening() === 2, "two servers to close");
      if (lacks("forget")) {
        await host.dispose();
        expect(cli.starts("forget")).toEqual([]);
        expect(readdirSync(openDir)).toEqual([]);
        return;
      }
      await waitFor(() => cli.keeps().length === 2, "the first to be forgotten");
      await Promise.all([host.dispose(), host.dispose()]);
      expect(
        cli
          .starts("forget")
          .map((s) => s.work)
          .sort(),
      ).toEqual([...folders].sort());
      expect(cli.keeps()).toEqual([]);
      expect(readdirSync(openDir)).toEqual([]);
      expect(logged).toEqual([]);
    });

    // MUTATION: change either number of `CLEAN_UPS` in host.ts.
    it.runIf(!lacks("forget"))(
      "clean-ups run one at a time beside the run, and three when it only waits for them",
      async () => {
        cli.plays({ steps: [{ say: "ok" }] });
        cli.is({ forgetsSlowly: true });
        const host = hostOf();
        const sessions = await Promise.all(Array.from({ length: 5 }, () => open(host)));
        for (const { session } of sessions) await session.prompt("go");
        const waiting = (): number => cli.starts("forget").filter((s) => s.hangs).length;
        /** So many are at it, and a second later no more. */
        const are = async (n: number): Promise<void> => {
          await waitFor(() => waiting() >= n, `${n} clean-ups`);
          await new Promise((r) => setTimeout(r, 1_000));
          expect(waiting()).toBe(n);
        };
        for (const { session } of sessions.slice(0, 3)) session.dispose();
        await are(1);
        const disposed = host.dispose();
        await are(3);
        cli.is({ forgetsSlowly: false });
        await disposed;
        expect(logged).toEqual([]);
        expect(cli.keeps()).toEqual([]);
        expect(cli.starts("forget")).toHaveLength(5);
      },
    );

    // MUTATION: in host.ts tell of a clean-up that failed at once, or leave `notYet` out of
    // what is to be done when the host is disposed.
    it.runIf(!lacks("forget"))(
      "a clean-up that was stopped with the run is done again before anybody is told",
      async () => {
        cli.plays({ steps: [{ say: "ok" }] });
        cli.is({ forgetsSlowly: true });
        const host = hostOf();
        const { session } = await open(host);
        await session.prompt("go");
        session.dispose();
        const under = () => cli.starts("forget").filter((s) => s.hangs);
        await waitFor(() => under().length === 1, "the clean-up to begin");
        // As a stop does it: every process of the run gets the signal, this one too.
        const { pid } = under()[0]!;
        process.kill(pid, "SIGINT");
        await waitFor(() => !alive(pid), "the clean-up to be gone");
        cli.is({ forgetsSlowly: false });
        await host.dispose();
        expect(logged).toEqual([]);
        expect(cli.keeps()).toEqual([]);
        expect(readdirSync(openDir)).toEqual([]);
      },
    );

    // MUTATION: in host.ts drop the record whatever `forget` answers.
    it.runIf(!lacks("forget"))(
      "what it would not delete stays on record, with the command",
      async () => {
        cli.plays({ steps: [{ say: "ok" }] });
        cli.is({ forgets: false });
        const host = hostOf();
        const { session } = await open(host);
        await session.prompt("go");
        await host.dispose();
        const work = turns()[0]!.cwd;
        expect(logged).toEqual([
          expect.stringMatching(/`qcr review status`\. To delete it now: .*work/),
        ]);
        expect(logged[0]).toContain(work);
        expect(readdirSync(openDir)).toHaveLength(1);
        // The next run on this engine tries again, and tells the person until it works.
        const sweep = () =>
          sweepLeftovers({
            openDir,
            tmpDir: dir,
            proc: facts({ alive: () => false }),
            forget: (at) => o.adapter.forget!(runOnceOf(), at),
          });
        expect((await sweep()).join("\n")).toContain(work);
        cli.is({ forgets: true });
        expect(await sweep()).toEqual([]);
        expect(cli.keeps()).toEqual([]);
        expect(readdirSync(openDir)).toEqual([]);
        expect(existsSync(join(dir, "review-0"))).toBe(false);
      },
    );

    // MUTATION: in host.ts do not register the last step of a stop.
    it("a stop signal's last step clears up as well", async () => {
      cli.plays({ steps: [{ say: "ok" }, { hang: true }] });
      const host = hostOf();
      const { session } = await open(host);
      const turn = session.prompt("go");
      await hanging();
      await stopLiveSessions(100);
      await turn;
      expect(alive(turns()[0]!.pid)).toBe(false);
      await host.dispose();
      expect(cli.keeps()).toEqual(lacks("forget") ? [turns()[0]!.cwd] : []);
    });

    // MUTATION: the record written after the start, or only for a session the CLI keeps.
    // What a killed process leaves is stood for by a sweep that is told the process is dead.
    it.each([
      ["with sessions that are kept", true],
      ["with sessions of one turn", false],
    ])("what a killed run left is cleared by the next, %s", async (_how, keep) => {
      cli.plays({ steps: [{ say: "ok" }, { hang: true }] });
      const host = hostOf({ keep });
      const { session } = await open(host);
      const turn = session.prompt("go");
      await hanging();
      const asked: string[] = [];
      const forget = async (at: string): Promise<string | null> => {
        asked.push(at);
        return (await o.adapter.forget?.(runOnceOf(), at)) ?? null;
      };
      // Alive, and so left alone.
      expect(await sweepLeftovers({ openDir, tmpDir: dir, proc: facts(), forget })).toEqual([]);
      expect(cli.keeps()).toHaveLength(keep ? 1 : 0);
      expect(existsSync(join(dir, "review-0"))).toBe(true);
      const dead = facts({ alive: () => false });
      expect(await sweepLeftovers({ openDir, tmpDir: dir, proc: dead, forget })).toEqual([]);
      // The CLI is asked only for what it keeps and can delete.
      const work = turns()[0]!.cwd;
      expect(asked).toEqual(keep && !lacks("forget") ? [work] : []);
      expect(cli.keeps()).toEqual(keep && lacks("forget") ? [work] : []);
      expect(existsSync(join(dir, "review-0"))).toBe(false);
      expect(existsSync(socketDirFor(join(dir, "review-0")))).toBe(false);
      expect(readdirSync(openDir)).toEqual([]);
      await session.abort();
      await turn;
    });

    // MUTATION, an adapter's: ignore `session: null`.
    it("a session that is not kept leaves nothing with the CLI, and has one turn", async () => {
      cli.plays({ steps: [{ say: "ok" }] });
      const host = hostOf({ keep: false, lensSlots: 0 });
      const { session, last } = await open(host);
      await session.prompt("go");
      expect(last().stopReason).toBe("stop");
      expect(cli.keeps()).toEqual([]);
      await expect(session.prompt("more")).rejects.toThrow("unsupported");
      await host.dispose();
      expect(cli.starts("forget")).toEqual([]);
      expect(readdirSync(openDir)).toEqual([]);
    });

    // ---- what it says of itself ---------------------------------------------------------

    /** As the engine asks it: what the CLI puts into a temporary folder goes with the call. */
    const runOnceOf = () => {
      const env = cliEnv(hostEnv(), o.adapter.passEnv(hostEnv()));
      const run = runOnceIn({ exe: cli.exe, scratch: join(dir, "once"), env });
      env["TMPDIR"] = run.dir;
      return run;
    };

    // MUTATION, an adapter's: a gap with no sentence, or a gap that is not there.
    it("what it says it lacks is what it lacks", async () => {
      for (const sentence of Object.values(o.adapter.lacks))
        expect(sentence).toMatch(/^[A-Z].+\.$/s);
      for (const left of o.adapter.leftTools) expect(left.heldBy).not.toBe("");
      expect(lacks("effort")).toBe(o.adapter.efforts.length === 0);
      expect(lacks("forget")).toBe(o.adapter.forget === undefined);
      const login = await o.adapter.login(runOnceOf(), { env: hostEnv(), model: fake.model });
      expect(login.in === "unknown").toBe(lacks("login-check"));
      expect(login.in === true || login.in === "unknown").toBe(true);
      if (login.in === true || login.in === "unknown")
        expect(login.model === null).toBe(lacks("model"));
      expect(lacks("model")).toBe(fake.model === null);
      // No call of the model's, and nothing left of the check.
      expect(cli.starts().every((s) => s.spent === undefined)).toBe(true);
      expect(existsSync(join(dir, "once")) ? readdirSync(join(dir, "once")) : []).toEqual([]);
      if (!lacks("login-check")) {
        cli.is({ login: { in: false } });
        const out = await o.adapter.login(runOnceOf(), { env: hostEnv(), model: fake.model });
        expect(out).toMatchObject({ in: false, how: expect.stringMatching(/\w/) });
      }
    });

    // MUTATION: in host.ts pass the session's own level on, or log the line every time.
    it("the level asked for is one it has", async () => {
      cli.plays({ steps: [{ say: "ok" }] });
      const host = hostOf();
      const levels = ["off", "off", "minimal", "medium", "max"] as const;
      for (const level of levels) {
        const { session } = await open(host, { thinkingLevel: level });
        await session.prompt("go");
      }
      const asked = turns().map((s) => s.effort);
      if (lacks("effort")) expect(asked).toEqual(levels.map(() => null));
      else for (const level of asked) expect(o.adapter.efforts).toContain(level);
      // Each stand-in is said once, however many sessions ask for the level.
      const missing = new Set(levels.filter((level) => !o.adapter.efforts.includes(level)));
      expect(logged).toHaveLength(lacks("effort") ? 0 : missing.size);
      expect(new Set(logged).size).toBe(logged.length);
    });

    // MUTATION: in host.ts pass the route's model whatever the CLI lacks.
    it("a session runs on the run's model or is refused", async () => {
      cli.plays({ steps: [{ say: "ok" }] });
      const host = hostOf();
      for (const model of [undefined, "", route().spec]) {
        const { session, last } = await open(host, model === undefined ? {} : { model });
        await session.prompt("go");
        expect(last()).toMatchObject({ provider: `${o.adapter.id}-cli` });
      }
      expect(turns().map((s) => s.model)).toEqual([fake.model, fake.model, fake.model]);
      await expect(host.makeSession(specOf({ model: "other/model" }))).rejects.toThrow(
        "other/model",
      );
      expect(await host.route()).toMatchObject({ ok: true, route: { spec: route().spec } });
    });

    it("its name fits the rest of the product", async () => {
      expect(o.adapter.versions).toMatch(/^>=\d+\.\d+\.\d+( <\d+\.\d+\.\d+)?$/);
      expect(o.adapter.id).toMatch(/^[a-z][a-z0-9-]*$/);
      expect(getBuiltinProviders()).not.toContain(`${o.adapter.id}-cli`);
      if (!fake.real) return;
      const plugin = (await import("../../plugins/qcr/render.mjs")) as unknown as {
        HOSTS: readonly string[];
        ENGINE_HOSTS: readonly string[];
      };
      expect(plugin.HOSTS).toContain(o.adapter.id);
      expect(plugin.ENGINE_HOSTS).toContain(o.adapter.id);
    });
  });
}
