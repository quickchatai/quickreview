// `qcr review --debug-pi`, a review round inside pi's own interactive UI.
// The units pin what the route hands pi (argv, env, the round's order and wave);
// the smoke runs the REAL `pi` CLI in a pty over a local OpenAI-compatible
// endpoint (no model, nothing leaves loopback): the round starts from the
// extension command, the planned wave runs as SDK sessions of that pi on its own
// dispatcher, the main session and every lens leave a JSONL, and the kept main
// session resumes under the same id.
import { spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { ExtensionAPI, ToolDefinition } from "@earendil-works/pi-coding-agent";
import {
  DEBUG_BASH_ALLOWLIST_ENV,
  DEBUG_ROUND_COMMAND,
  DEBUG_BASH_ENV_ALLOW,
  createDebugRound,
  debugBashEnv,
  patchStatus,
  type DebugStatus,
} from "../extensions/debug-round.js";
import { loginRouteConfigFromEnv } from "../extensions/login-route.js";
import {
  DEBUG_BASH_ALLOWLIST,
  DEBUG_ROUND_EXTENSIONS,
  DEBUG_START_MESSAGE,
  debugArgv,
  debugEnv,
  eventsFromSession,
  runDebugRound,
} from "../src/engine/debugpi.js";
import { coreExtensionPath, extensionFile } from "../src/coreext.js";
import { LensWave, type WaveRunner } from "@quickchatai/pi-quickreview/src/engine/lens/wave.js";
import { mainSessionOf, lensSessionsOf } from "@quickchatai/pi-quickreview/src/engine/openable.js";
import { PiHost } from "@quickchatai/pi-quickreview/src/engine/pisdk.js";
import { BASH_ENV_ALLOW } from "@quickchatai/pi-quickreview/src/engine/roundsdk.js";
import {
  stagesFromEvents,
  usageFromEvents,
} from "@quickchatai/pi-quickreview/src/engine/roundevents.js";
import { sdkRuntime } from "@quickchatai/pi-quickreview/src/engine/sdkruntime.js";
import { HOST_CONTEXT_STUB, REVIEWER_STUB } from "../src/hostroute.js";
import { findSession, runOpen } from "../src/opencli.js";
import {
  FAKE_MODEL,
  startFakeOpenAI,
  writeFakeProvider,
  type FakeOpenAI,
} from "./helpers/fake-openai.js";
import {
  FILES,
  FIXTURE_CONFIG,
  OUTCOME,
  RECORD,
  TARGET,
  mkRoot,
  mkTree,
} from "./helpers/round-rig.js";

vi.stubEnv("QCR_CONFIG", FIXTURE_CONFIG);
const { benchConfig } = await import("../src/bench/runner.js");
const { ecosystemFor } = await import("@quickchatai/pi-quickreview/src/ecosystem.js");

const ROOT = resolve(import.meta.dirname, "..");
const PI_BIN = join(ROOT, "node_modules", ".bin", "pi");
const tmp = mkdtempSync(join(tmpdir(), "debug-pi-"));
afterAll(() => {
  rmSync(tmp, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

describe("[debug-pi] what pi is started with", () => {
  const argv = debugArgv({
    root: "/root",
    model: "local/m",
    sysPath: "/out/system-prompt.md",
    sessionDir: "/out/session",
    sessionName: "review-x",
  });

  it("loads the round's extensions with the debug one in the lens tool's place, bash-guard first and the login route last", () => {
    const loaded = argv.flatMap((a, i) =>
      argv[i - 1] === "--extension"
        ? [a.slice(a.indexOf("/extensions/") + "/extensions/".length)]
        : [],
    );
    expect(loaded).toEqual([
      "cli/bash-guard.ts",
      "cli/ledger-pin.ts",
      "cli/debug-round.ts",
      "finding-clusters.ts",
      "cli/login-route.ts",
    ]);
    expect(
      DEBUG_ROUND_EXTENSIONS.map((e) => {
        const f = extensionFile("/root", e);
        return f.slice(f.indexOf("/extensions/") + "/extensions/".length);
      }),
    ).toEqual(loaded);
    // The shims are the app's, under the root; cluster_findings is the review
    // core's own extension, from the core package, never under the root.
    expect(argv).toContain("/root/extensions/cli/bash-guard.ts");
    expect(argv).toContain(coreExtensionPath("finding-clusters"));
    expect(argv).not.toContain("/root/packages/pi-plugin/extensions/finding-clusters.ts");
    // lens.ts is inside debug-round.ts: loading it too would register the tools twice
    expect(loaded).not.toContain("lens.ts");
    expect(argv.filter((a) => /post/i.test(a))).toEqual([]);
    expect(argv).toEqual(expect.arrayContaining(["-ne", "-ns", "--approve"]));
    expect(argv).not.toContain("-nc");
  });

  it("persists the main session under the round's dir and starts the round from the command", () => {
    expect(argv[argv.indexOf("--session-dir") + 1]).toBe("/out/session");
    expect(argv[argv.indexOf("--system-prompt") + 1]).toBe("/out/system-prompt.md");
    // interactive: no --mode json, no -p
    expect(argv).not.toContain("--mode");
    expect(argv).not.toContain("-p");
    expect(argv.at(-1)).toBe(DEBUG_START_MESSAGE);
    expect(DEBUG_START_MESSAGE).toBe(`/${DEBUG_ROUND_COMMAND}`);
  });

  // MUTATION: pass `--model o.model` whatever it holds — an unpinned round
  // starts pi with an empty `--model` and this fails.
  it("names a model only when the config pins one: with none pi starts on its own choice", () => {
    expect(argv[argv.indexOf("--model") + 1]).toBe("local/m");
    const at = { root: "/root", sysPath: "/s.md", sessionDir: "/out/session", sessionName: "x" };
    const unpinned = debugArgv({ ...at, model: "" });
    expect(unpinned).not.toContain("--model");
    expect(unpinned).not.toContain("--thinking");
    expect(unpinned.at(-1)).toBe(DEBUG_START_MESSAGE);
    const level = debugArgv({ ...at, model: ":high" });
    expect(level).not.toContain("--model");
    expect(level[level.indexOf("--thinking") + 1]).toBe("high");
  });

  it("has no GitHub token in its environment, and the round's env over the terminal's", () => {
    const env = debugEnv(
      {
        PATH: "/usr/bin",
        TERM: "xterm",
        GITHUB_TOKEN: "a",
        GH_TOKEN: "b",
        GH_ENTERPRISE_TOKEN: "c",
        HOME: "/h",
      },
      { env: { HOME: "/round-home", QCR_PR: "7", TMPDIR: "/t" } },
      { order: "/out/round-order.md", tasksDir: "/out/tasks" },
    );
    expect(env["GITHUB_TOKEN"]).toBeUndefined();
    expect(env["GH_TOKEN"]).toBeUndefined();
    expect(env["GH_ENTERPRISE_TOKEN"]).toBeUndefined();
    expect(env["TERM"]).toBe("xterm");
    expect(env["HOME"]).toBe("/round-home");
    expect(env["QCR_DEBUG_ORDER_FILE"]).toBe("/out/round-order.md");
    expect(env["QCR_DEBUG_TASKS_DIR"]).toBe("/out/tasks");
  });

  // MUTATION: drop DEBUG_LOGIN_OPEN from debugEnv — the login route prefills
  // `/login` on the run's copy of the login and this fails.
  it("tells the login route the login is the run's own copy: no /login is offered there", () => {
    const env = debugEnv(
      { QCR_LOGIN_OPEN: "submit" },
      { env: { QCR_PR: "7" } },
      { order: "/out/round-order.md", tasksDir: "/out/tasks" },
    );
    expect(loginRouteConfigFromEnv(env)).toEqual({ open: "prefill", prompt: false });
  });

  it("gives a lens pass the bash env a round's main session has", () => {
    expect([...DEBUG_BASH_ENV_ALLOW]).toEqual([...BASH_ENV_ALLOW]);
  });

  // The pi is started on the install's model env, which its credential lookup
  // reads; the model's bash must not read it too.
  // MUTATION: drop DEBUG_BASH_ALLOWLIST from debugEnv — the debug extension
  // keeps pi's own bash, which hands a command pi's whole env, and this fails.
  it("asks the debug extension for the round's bash allowlist, a provider key out of it", () => {
    const env = debugEnv(
      { PATH: "/usr/bin", TERM: "xterm", PROV_API_KEY: "key-in-the-model-env" },
      { env: { QCR_PR: "7", GIT_CONFIG_NOSYSTEM: "1", TMPDIR: "/t" } },
      { order: "/out/round-order.md", tasksDir: "/out/tasks" },
    );
    expect(Object.keys(DEBUG_BASH_ALLOWLIST)).toEqual([DEBUG_BASH_ALLOWLIST_ENV]);
    expect(env[DEBUG_BASH_ALLOWLIST_ENV]).toBe("1");
    // pi's credential lookup reads the key from pi's env...
    expect(env["PROV_API_KEY"]).toBe("key-in-the-model-env");
    // ...and a command gets the allowlist of it: the routing, git and the basics
    const bash = debugBashEnv({ ...env, PI_SESSION_ID: "s1", GITHUB_TOKEN: "ghp_x" });
    expect(bash["PROV_API_KEY"]).toBeUndefined();
    expect(bash["GITHUB_TOKEN"]).toBeUndefined();
    expect(bash).toMatchObject({
      PATH: "/usr/bin",
      TERM: "xterm",
      TMPDIR: "/t",
      QCR_PR: "7",
      GIT_CONFIG_NOSYSTEM: "1",
      PI_SESSION_ID: "s1",
    });
  });

  it("rebuilds the event stream from the session JSONL: its header, then a message_end per message", () => {
    const f = join(tmp, "s.jsonl");
    const msg = { role: "assistant", content: [], usage: { cost: { total: 0.5 } } };
    writeFileSync(
      f,
      [
        { type: "session", version: 3, id: "S" },
        { type: "message", id: "1", message: { role: "user", content: "hi" } },
        { type: "model_change", id: "2" },
        { type: "message", id: "3", message: msg },
      ]
        .map((l) => JSON.stringify(l))
        .join("\n") + "\n{torn",
    );
    const lines = eventsFromSession(f).map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(lines.map((l) => l["type"])).toEqual(["session", "message_end", "message_end"]);
    expect(lines[2]).toEqual({ type: "message_end", message: msg });
  });

  // MUTATION: emit only `message_end` lines in eventsFromSession (drop the
  // tool_execution_start/end it rebuilds from tool calls and tool results) —
  // the lens call and its child's tokens are gone from usage and stages, and
  // this fails.
  it("rebuilds a lens tool's call and result as the tool events a json run prints: its children count", () => {
    const f = join(tmp, "lens-call.jsonl");
    const child = {
      id: "lens-1",
      agent: "pass-a",
      model: "m",
      usage: { input: 100, output: 20, cacheRead: 5, cost: 0.25 },
      messages: [{ role: "assistant", timestamp: 1_500 }],
      exitCode: 0,
    };
    writeFileSync(
      f,
      [
        { type: "session", version: 3, id: "S" },
        {
          type: "message",
          id: "1",
          message: {
            role: "assistant",
            timestamp: 1_000,
            content: [
              { type: "toolCall", id: "call-1", name: "lens", arguments: { agent: "pass-a" } },
            ],
            usage: { input: 10, output: 2, cacheRead: 0, cost: { total: 0.01 } },
          },
        },
        {
          type: "message",
          id: "2",
          message: {
            role: "toolResult",
            toolCallId: "call-1",
            toolName: "lens",
            content: [{ type: "text", text: "pass-a: nothing" }],
            details: { results: [child] },
            isError: false,
            timestamp: 2_000,
          },
        },
      ]
        .map((l) => JSON.stringify(l))
        .join("\n") + "\n",
    );
    const lines = eventsFromSession(f);
    expect(lines.map((l) => (JSON.parse(l) as { type: string }).type)).toEqual([
      "session",
      "message_end",
      "tool_execution_start",
      "tool_execution_end",
      "message_end",
    ]);
    const usage = usageFromEvents(lines);
    expect(usage).toEqual({ input: 110, output: 22, cacheRead: 5, children: 1 });
    const stages = stagesFromEvents(lines);
    expect(stages.calls).toHaveLength(1);
    expect(stages.calls[0]).toMatchObject({ agents: ["pass-a"], children: 1 });
    expect(stages.phases.delta.calls).toBe(1);
  });
});

/** A pi that records what an extension asks of it. */
function fakePi(onMessage: () => string = () => "") {
  const log: string[] = [];
  const commands = new Map<string, (args: string, ctx: unknown) => Promise<void>>();
  const handlers = new Map<string, () => void>();
  const pi = {
    registerCommand: (name: string, o: { handler: (a: string, c: unknown) => Promise<void> }) => {
      commands.set(name, o.handler);
    },
    on: (event: string, h: () => void) => {
      handlers.set(event, h);
      return () => {};
    },
    sendUserMessage: (text: string) => {
      log.push(`message:${text.slice(0, 20)}${onMessage()}`);
    },
    registerTool: (tool: ToolDefinition) => {
      tools.set(tool.name, tool);
    },
  } as unknown as ExtensionAPI;
  const tools = new Map<string, ToolDefinition>();
  const notices: string[] = [];
  const ctx = { ui: { notify: (m: string) => notices.push(m) } };
  return { pi, log, commands, handlers, ctx, notices, tools };
}

describe("[debug-pi] the tool uid", () => {
  const spec = (outDir: string) =>
    ({ outDir, target: { repo: "o/r", number: 1 }, cfg: {}, root: "/nowhere" }) as never;

  it("is refused where the entrypoint could not arrange the split, or named ids that are no ids", async () => {
    for (const env of [
      { QCR_TOOL_UID_REQUIRED: "1" },
      { QCR_TOOL_UID: "0", QCR_TOOL_GID: "1000" },
      { QCR_TOOL_UID: "1001" },
    ]) {
      const outDir = join(tmp, "uid-refused");
      await expect(runDebugRound(spec(outDir), { env, run: async () => 0 })).rejects.toThrow(
        /debug round in pi: .*(--cap-add SETUID|non-zero numeric ids)/,
      );
      // nothing was written
      expect(existsSync(outDir)).toBe(false);
    }
  });

  it("starts pi through setpriv as the tool uid, with its own argv and env after it", async () => {
    const dir = mkdtempSync(join(tmp, "uid-split-"));
    const root = mkRoot(dir, "root");
    const outDir = join(dir, "out");
    const cwd = join(dir, "work");
    mkdirSync(cwd);
    const cfg = benchConfig("");
    let launched: { bin: string; args: string[]; env: NodeJS.ProcessEnv } | undefined;
    await runDebugRound(
      {
        root,
        cwd,
        agentScope: "user",
        agentDir: join(dir, "agent"),
        tree: mkTree(dir, "tree"),
        files: FILES,
        target: TARGET,
        outDir,
        cfg,
        ecosystem: ecosystemFor("none"),
        timeoutMs: 60_000,
        prompts: {
          system: "You are the reviewer.",
          order: "ROUND ORDER",
          plannedLenses: [],
          passPlan: [],
          taskFiles: [],
        },
      },
      {
        piBin: "pi-under-test",
        env: { PATH: "/usr/bin", QCR_TOOL_UID: "65534", QCR_TOOL_GID: "1000", GITHUB_TOKEN: "x" },
        run: async (cmd) => {
          launched = cmd;
          return 0;
        },
      },
    );
    expect(launched!.bin).toMatch(/^\/(usr\/)?s?bin\/setpriv$/);
    expect(launched!.args.slice(0, 7)).toEqual([
      "--reuid=65534",
      "--regid=1000",
      "--clear-groups",
      "--inh-caps=-all",
      "--ambient-caps=-all",
      "--no-new-privs",
      "--",
    ]);
    expect(launched!.args[7]).toBe("pi-under-test");
    expect(launched!.args).toContain(DEBUG_START_MESSAGE);
    expect(launched!.env["GITHUB_TOKEN"]).toBeUndefined();
  });

  it("starts pi as it is where nothing asks for a split, or the shared uid was accepted", async () => {
    for (const env of [{}, { QCR_TOOL_UID_REQUIRED: "1", QCR_ALLOW_SHARED_TOOL_UID: "1" }]) {
      const dir = mkdtempSync(join(tmp, "uid-none-"));
      let bin = "";
      await runDebugRound(
        {
          root: mkRoot(dir, "root"),
          cwd: dir,
          agentScope: "user",
          agentDir: join(dir, "agent"),
          tree: mkTree(dir, "tree"),
          files: FILES,
          target: TARGET,
          outDir: join(dir, "out"),
          cfg: benchConfig(""),
          ecosystem: ecosystemFor("none"),
          timeoutMs: 60_000,
          prompts: {
            system: "s",
            order: "o",
            plannedLenses: [],
            passPlan: [],
            taskFiles: [],
          },
        },
        {
          piBin: "pi-under-test",
          env,
          run: async (cmd) => {
            bin = cmd.bin;
            return 0;
          },
        },
      );
      expect(bin).toBe("pi-under-test");
    }
  });
});

describe("[debug-pi] the round's files and what it left", () => {
  /** A round on `root`, its prompts given: nothing is read from `root`. */
  const roundOn = (dir: string, root: string) => ({
    root,
    cwd: dir,
    agentScope: "user" as const,
    agentDir: join(dir, "agent"),
    tree: mkTree(dir, "tree"),
    files: FILES,
    target: TARGET,
    outDir: join(dir, "out"),
    cfg: benchConfig(""),
    ecosystem: ecosystemFor("none"),
    timeoutMs: 60_000,
    prompts: {
      system: "s",
      order: "o",
      plannedLenses: [],
      passPlan: [],
      taskFiles: [],
    },
  });

  /** What pi leaves in the round's dir: its kept session, and the named case files. */
  const leaves = (outDir: string, files: Record<string, string>) => async (): Promise<number> => {
    mkdirSync(join(outDir, "session"), { recursive: true });
    writeFileSync(
      join(outDir, "session", "s.jsonl"),
      [
        { type: "session", version: 3, id: "S" },
        { type: "message", id: "1", message: { role: "assistant", content: [] } },
      ]
        .map((l) => JSON.stringify(l))
        .join("\n") + "\n",
    );
    for (const [name, text] of Object.entries(files)) writeFileSync(join(outDir, name), text);
    return 0;
  };

  // An npm install's round root is the core package's `assets/`, which holds
  // the core's data and none of the app's env shims.
  // MUTATION: resolve the extension list against the round's `root` in
  // runDebugRound (pass `root: i.root` to debugArgv) — the shims are looked
  // for under the data root, pi loads no `/qcr-round`, and this fails.
  it("loads the app's env shims from the app's own tree, whatever the round's data root is", async () => {
    const dir = mkdtempSync(join(tmp, "shims-"));
    const assets = join(dir, "assets");
    mkdirSync(join(assets, "agents"), { recursive: true });
    let args: string[] = [];
    await runDebugRound(roundOn(dir, assets), {
      piBin: "pi-under-test",
      env: { PATH: "/usr/bin" },
      run: async (cmd) => {
        args = cmd.args;
        return 0;
      },
    });
    const loaded = args.filter((_, i) => args[i - 1] === "--extension");
    expect(loaded).toHaveLength(DEBUG_ROUND_EXTENSIONS.length);
    for (const f of loaded) expect(existsSync(f), f).toBe(true);
    expect(loaded.some((f) => f.startsWith(assets))).toBe(false);
  });

  // The person can leave pi at any moment. A round whose findings are written
  // and whose outcome (the file written last) is not has not finished.
  // MUTATION: drop the missing-outcome error in runDebugRound — a round left
  // between its findings and its outcome reads as finished, the checkpoint
  // moves past an unreviewed head, and this fails.
  it("a round left before its outcome was written did not finish, whatever it had written", async () => {
    const dir = mkdtempSync(join(tmp, "left-"));
    const spec = roundOn(dir, mkRoot(dir, "root"));
    const left = await runDebugRound(spec, {
      piBin: "pi-under-test",
      env: { PATH: "/usr/bin" },
      run: leaves(spec.outDir, { "findings-record.json": RECORD }),
    });
    expect(left.findings).toBeDefined();
    expect(left.outcome).toBeUndefined();
    expect(left.error).toMatch(/outcome/);

    // The control: the same round with its outcome written finished.
    const done = await runDebugRound(spec, {
      piBin: "pi-under-test",
      env: { PATH: "/usr/bin" },
      run: leaves(spec.outDir, { "findings-record.json": RECORD, "outcome.json": OUTCOME }),
    });
    expect(done.outcome).toBeDefined();
    expect(done.error).toBeUndefined();
  });
});

describe("[debug-round] the extension command", () => {
  const taskDir = (name: string, rows: string[]): string => {
    const dir = join(tmp, name, "tasks");
    mkdirSync(dir, { recursive: true });
    for (const r of rows) writeFileSync(join(dir, r), `task ${r}\n`);
    return dir;
  };

  function rig(rows: string[]) {
    const id = `rig-${Math.random().toString(36).slice(2, 8)}`;
    const tasks = taskDir(id, rows);
    const wave = new LensWave();
    // what the board holds at the moment the order goes out
    const f = fakePi(() => ` rows=${wave.rows().length}`);
    const seen: Array<{ agent: string; signal?: AbortSignal }> = [];
    const runner: WaveRunner = {
      run: async (request) => {
        f.log.push(`lens:${request.agent}`);
        seen.push({ agent: request.agent, ...(request.signal ? { signal: request.signal } : {}) });
        return {
          text: "nothing",
          result: {
            agent: request.agent,
            model: "m",
            usage: { input: 0, output: 0, cacheRead: 0, cost: 0 },
            messages: [],
            exitCode: 0,
          },
        };
      },
    };
    const statusFile = join(tmp, id, "debug-round.json");
    void createDebugRound({
      lens: { factory: () => {}, runner, wave },
      order: "ROUND ORDER: review the PR.",
      tasksDir: tasks,
      env: { QCR_SANDBOX_ROOT: ROOT, QCR_LAUNCH_PLAN_DIRS: tasks },
      statusFile,
    })(f.pi);
    const status = (): DebugStatus => JSON.parse(readFileSync(statusFile, "utf8")) as DebugStatus;
    return { ...f, wave, seen, status, statusFile };
  }

  // MUTATION: register the bash tool without its spawnHook in createDebugRound
  // — the command reads pi's whole env, the key in it included, and this fails.
  it("with the allowlist, the model's bash runs in the round's allowlist of pi's env, a provider key out of it", async () => {
    const f = fakePi();
    void createDebugRound({
      lens: {
        factory: () => {},
        runner: { run: () => Promise.reject(new Error("none")) },
        wave: new LensWave(),
      },
      order: "o",
      tasksDir: null,
      env: {},
      statusFile: join(tmp, "allow-status.json"),
      bashAllow: DEBUG_BASH_ENV_ALLOW,
    })(f.pi);
    const bash = f.tools.get("bash");
    expect(bash).toBeDefined();
    // pi's own env, which its bash hands a command whole
    const was = { PROV_API_KEY: process.env["PROV_API_KEY"], QCR_PR: process.env["QCR_PR"] };
    process.env["PROV_API_KEY"] = "key-in-pi-env";
    process.env["QCR_PR"] = "7";
    try {
      const out = (await bash!.execute(
        "call-1",
        { command: 'echo "key=[$PROV_API_KEY] pr=[$QCR_PR] path=[${PATH:+set}]"' },
        new AbortController().signal,
        undefined,
        undefined as never,
      )) as { content: Array<{ type: string; text?: string }> };
      const text = out.content.map((c) => c.text ?? "").join("");
      expect(text).toContain("key=[] pr=[7] path=[set]");
    } finally {
      for (const [k, v] of Object.entries(was))
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
    }
    // without the allowlist and with no capability, pi's own bash stays
    const plain = fakePi();
    void createDebugRound({
      lens: {
        factory: () => {},
        runner: { run: () => Promise.reject(new Error("none")) },
        wave: new LensWave(),
      },
      order: "o",
      tasksDir: null,
      env: {},
      statusFile: join(tmp, "plain-status.json"),
    })(plain.pi);
    expect(plain.tools.size).toBe(0);
  });

  it("registers /qcr-round and waits: nothing runs until it is invoked", () => {
    const r = rig(["01-pass-a.md"]);
    expect([...r.commands.keys()]).toEqual([DEBUG_ROUND_COMMAND]);
    expect(r.log).toEqual([]);
    expect(r.status()).toMatchObject({ state: "waiting", wave: [] });
  });

  it("launches the planned wave, never the validator, and only then sends the order", async () => {
    const r = rig(["01-pass-a.md", "02-pass-b.md", "03-pass-validate.md"]);
    await r.commands.get(DEBUG_ROUND_COMMAND)!("", r.ctx);
    // both rows are on the board, started by the engine, before the order goes out
    expect(r.log.filter((l) => l.startsWith("lens:")).sort()).toEqual([
      "lens:pass-a",
      "lens:pass-b",
    ]);
    expect(r.log.find((l) => l.startsWith("message:"))).toBe("message:ROUND ORDER: review  rows=2");
    expect(r.wave.rows().map((x) => x.origin)).toEqual(["engine", "engine"]);
    await Promise.all(r.wave.rows().map((x) => x.done));
    await new Promise((res) => setTimeout(res, 10));
    expect(r.status()).toMatchObject({
      state: "started",
      wave: ["pass-a", "pass-b"],
      wave_settled: 2,
    });
    expect(r.status().order_sent_at).toBeTruthy();
    expect(r.notices[0]).toMatch(/2 lenses launched/);
  });

  it("is idempotent: a second /qcr-round starts nothing and sends nothing", async () => {
    const r = rig(["01-pass-a.md"]);
    await r.commands.get(DEBUG_ROUND_COMMAND)!("", r.ctx);
    const before = [...r.log];
    await r.commands.get(DEBUG_ROUND_COMMAND)!("", r.ctx);
    expect(r.log).toEqual(before);
    expect(r.notices.at(-1)).toMatch(/already started/);
  });

  // MUTATION: drop the try/catch around pi.sendUserMessage in createDebugRound —
  // the throw escapes the handler with the round marked started and the order
  // never sent, a second /qcr-round says "already started", and this fails.
  it("a refused order submission can be retried: the second /qcr-round sends the order and launches no second wave", async () => {
    const id = `retry-${Math.random().toString(36).slice(2, 8)}`;
    const tasks = taskDir(id, ["01-pass-a.md"]);
    const wave = new LensWave();
    let attempts = 0;
    const f = fakePi(() => {
      attempts += 1;
      if (attempts === 1) throw new Error("pi refused the message");
      return "";
    });
    let launched = 0;
    const runner = {
      run: async (request: { agent: string }) => {
        launched += 1;
        return {
          text: "nothing",
          result: {
            agent: request.agent,
            model: "m",
            usage: { input: 0, output: 0, cacheRead: 0, cost: 0 },
            messages: [],
            exitCode: 0,
          },
        };
      },
    };
    const statusFile = join(tmp, id, "debug-round.json");
    void createDebugRound({
      lens: { factory: () => {}, runner, wave },
      order: "ROUND ORDER: review the PR.",
      tasksDir: tasks,
      env: { QCR_SANDBOX_ROOT: ROOT, QCR_LAUNCH_PLAN_DIRS: tasks },
      statusFile,
    })(f.pi);
    const command = f.commands.get(DEBUG_ROUND_COMMAND)!;
    await command("", f.ctx);
    expect(f.log).toEqual([]);
    expect(f.notices.at(-1)).toMatch(/order was not sent/);
    expect(JSON.parse(readFileSync(statusFile, "utf8")).order_sent_at).toBeUndefined();
    await command("", f.ctx);
    expect(f.log).toEqual(["message:ROUND ORDER: review "]);
    expect(launched).toBe(1);
    expect(JSON.parse(readFileSync(statusFile, "utf8")).order_sent_at).toBeTruthy();
    await command("", f.ctx);
    expect(f.notices.at(-1)).toMatch(/already started/);
    expect(f.log).toHaveLength(1);
  });

  it("ends the lenses it started when pi shuts down", async () => {
    const r = rig(["01-pass-a.md"]);
    await r.commands.get(DEBUG_ROUND_COMMAND)!("", r.ctx);
    expect(r.seen[0]!.signal?.aborted).toBe(false);
    r.handlers.get("session_shutdown")!();
    expect(r.seen[0]!.signal?.aborted).toBe(true);
  });

  it("a round with no task files still sends the order, and says why when the wave cannot be planned", async () => {
    const none = rig([]);
    await none.commands.get(DEBUG_ROUND_COMMAND)!("", none.ctx);
    expect(none.log).toEqual(["message:ROUND ORDER: review  rows=0"]);
    expect(none.status().wave_error).toMatch(/no discovery task files/);
    expect(none.notices[0]).toMatch(/wave not planned/);
  });

  it("merges fields into the status file instead of replacing it", () => {
    const f = join(tmp, "patch.json");
    patchStatus(f, { dispatcher: "reused" });
    patchStatus(f, { state: "started" });
    expect(JSON.parse(readFileSync(f, "utf8"))).toMatchObject({
      dispatcher: "reused",
      state: "started",
    });
    expect(() =>
      patchStatus(join(tmp, "no", "such", "dir", "x.json"), { state: "waiting" }),
    ).not.toThrow();
  });
});

// ---- the smoke: the real pi in a pty ----------------------------------------------

const hasScript = spawnSync("script", ["--version"], { encoding: "utf8" }).status === 0;
const q = (s: string): string => `'${s.replace(/'/g, `'\\''`)}'`;

describe.skipIf(!hasScript || process.platform !== "linux")(
  "[debug-pi] smoke: the real pi CLI in a pty, on a local endpoint",
  () => {
    let server: FakeOpenAI;
    beforeAll(async () => {
      server = await startFakeOpenAI();
    });
    afterAll(async () => {
      await server.close();
    });

    /** The pty: `script` gives pi a terminal; the test plays the person, who
     * leaves once the round in `outDir` has settled its two lenses and the main
     * session has answered. `screen` collects what pi drew. */
    const inPty =
      (outDir: string, screen?: { text: string }, ready?: () => boolean) =>
      (cmd: { bin: string; args: string[]; cwd: string; env: NodeJS.ProcessEnv }) =>
        new Promise<number>((done, fail) => {
          const line = `stty cols 140 rows 50; exec ${[cmd.bin, ...cmd.args].map(q).join(" ")}`;
          const child = spawn("script", ["-qefc", line, "/dev/null"], {
            cwd: cmd.cwd,
            env: cmd.env,
            stdio: ["pipe", "pipe", "pipe"],
          });
          child.stdout.on("data", (b: Buffer) => {
            if (screen) screen.text += b.toString();
          });
          // A pi that has already left when the ^D below is written (its exit
          // not yet heard) EPIPEs the write; the exit code the caller asserts
          // carries that. Any other stdin error fails the run.
          child.stdin.on("error", (err: NodeJS.ErrnoException) => {
            if (err.code !== "EPIPE") fail(err);
          });
          const t0 = Date.now();
          const poll = setInterval(() => {
            let wave = 0;
            try {
              wave = (
                JSON.parse(readFileSync(join(outDir, "debug-round.json"), "utf8")) as DebugStatus
              ).wave_settled;
            } catch {
              // not written yet
            }
            const main = mainSessionOf(outDir);
            const answered =
              main !== null && readFileSync(main, "utf8").includes('"role":"assistant"');
            if ((ready ? ready() : wave >= 2 && answered) || Date.now() - t0 > 45_000) {
              clearInterval(poll);
              // ^D on an empty editor: the person leaves pi
              child.stdin.write("\x04");
              setTimeout(() => child.kill("SIGKILL"), 10_000);
            }
          }, 250);
          child.on("close", (c) => {
            clearInterval(poll);
            done(c ?? 1);
          });
        });

    it("starts the round from /qcr-round, runs the wave in-process, keeps every JSONL, and the main session resumes under its id", async () => {
      const dir = mkdtempSync(join(tmp, "smoke-"));
      // Under the image's tool-uid split (tests/tool-uid-container.test.ts runs this
      // smoke so) pi is another uid of the same gid: it must reach what mkdtemp
      // made private. The login copy is opened by the route itself (debugpi.ts).
      if (process.env["QCR_TOOL_UID"] !== undefined) {
        chmodSync(tmp, 0o775);
        chmodSync(dir, 0o775);
      }
      const agentDir = join(dir, "agent");
      writeFakeProvider(agentDir, server.baseUrl);
      writeFileSync(join(agentDir, "auth.json"), "{}\n", { mode: 0o600 });
      mkdirSync(join(agentDir, "agents"), { recursive: true });
      for (const a of ["pass-a", "pass-b"])
        writeFileSync(
          join(agentDir, "agents", `${a}.md`),
          `---\nname: ${a}\ndescription: ${a}\nmodel: ${FAKE_MODEL}\ntools: read, bash\n---\nYou are ${a}.\n`,
        );
      const root = mkRoot(dir, "root");
      const tree = mkTree(dir, "tree");
      const outDir = join(dir, "out");
      const cwd = join(dir, "work");
      mkdirSync(cwd);
      copyFileSync(join(ROOT, REVIEWER_STUB), join(cwd, HOST_CONTEXT_STUB));
      const cfg = benchConfig("");
      cfg.models.model = FAKE_MODEL;
      server.script(Array.from({ length: 12 }, () => ({ text: "ok" })));

      const result = await runDebugRound(
        {
          root,
          cwd,
          agentScope: "user",
          agentDir,
          tree,
          files: FILES,
          target: TARGET,
          outDir,
          cfg,
          ecosystem: ecosystemFor("none"),
          timeoutMs: 60_000,
          prompts: {
            system: "You are the reviewer.",
            order: "ROUND ORDER: review the PR.",
            plannedLenses: ["pass-a", "pass-b"],
            passPlan: [],
            taskFiles: ["01-pass-a.md", "02-pass-b.md"].map((f) => ({
              path: join(outDir, "tasks", f),
              text: `task ${f}\n`,
            })),
          },
        },
        {
          piBin: PI_BIN,
          env: {
            ...process.env,
            PI_OFFLINE: "1",
            PI_TELEMETRY: "0",
            TERM: "xterm-256color",
            GITHUB_TOKEN: "ghp_smoke_token",
          },
          run: inPty(outDir),
        },
      );

      // the round: started from the command, wave in plan order, joined by the session
      const status = JSON.parse(
        readFileSync(join(outDir, "debug-round.json"), "utf8"),
      ) as DebugStatus;
      expect(status).toMatchObject({
        state: "started",
        wave: ["pass-a", "pass-b"],
        wave_settled: 2,
      });
      // the lens passes reused the CLI pi's HTTP dispatcher and installed none
      expect(status.dispatcher).toBe("reused");
      // the endpoint heard the main session and the two passes, and nothing else
      expect(server.requests).toHaveLength(3);
      const bodies = server.requests.map((r) => r.body);
      expect(bodies.some((b) => b.includes("You are the reviewer."))).toBe(true);
      expect(bodies.filter((b) => b.includes("You are pass-")).length).toBe(2);
      expect(bodies.join("")).not.toContain("ghp_smoke_token");
      // the order, not the command, is the main session's first user message
      const main = mainSessionOf(outDir)!;
      const text = readFileSync(main, "utf8");
      expect(text).toContain("ROUND ORDER: review the PR.");
      expect(text).not.toContain('"content":"/qcr-round"');
      // every lens left a JSONL a pi can open, under the id its ledger line names
      const kept = lensSessionsOf(outDir);
      expect(kept).toHaveLength(2);
      const ledgerIds = readFileSync(join(outDir, "lens-ledger.jsonl"), "utf8")
        .trim()
        .split("\n")
        .map((l) => (JSON.parse(l) as { id: string }).id);
      expect(kept.map((k) => k.id).sort()).toEqual([...ledgerIds].sort());
      // usage came from the kept session (interactive pi prints no event stream)
      expect(result.usage).toBeDefined();
      expect(result.costUsd).not.toBeNull();
      expect(result.piRun.code).toBe(0);
      // `qcr open` finds the main session and a lens by agent name... (ambiguous ids aside)
      const deps = {
        detachedHome: join(dir, "d"),
        runsDir: join(dir, "r"),
        scanDir: join(dir, "s"),
        root: ROOT,
        cwd: dir,
        env: {},
        out: () => {},
        prepare: () => {
          throw new Error("not here");
        },
        spawn: () => 0,
      };
      expect(findSession(outDir, undefined, deps)).toMatchObject({ ok: true, file: main });
      expect(findSession(outDir, kept[0]!.id, deps)).toMatchObject({ ok: true, kind: "lens" });

      // the kept main session resumes with the same id and appends to the same file
      const firstLine = JSON.parse(text.split("\n", 1)[0]!) as { id: string };
      writeFakeProvider(join(dir, "resume-agent"), server.baseUrl);
      const host = await PiHost.create({ agentDir: join(dir, "resume-agent") });
      server.script([{ text: "back again" }]);
      const before = server.requests.length;
      try {
        const rt = sdkRuntime(host);
        const session = await rt.resume(main, {
          cwd,
          env: { PATH: process.env["PATH"] },
          model: FAKE_MODEL,
          eventsFile: join(dir, "resume-events.jsonl"),
          stderrFile: join(dir, "resume-stderr.log"),
          limits: { timeoutMs: 30_000 },
        });
        expect(session.id).toBe(firstLine.id);
        await session.followUp("one more thing");
        expect(session.sessionFile).toBe(main);
        await session.dispose();
      } finally {
        host.dispose();
      }
      expect(server.requests.length).toBe(before + 1);
      expect(readFileSync(main, "utf8")).toContain("one more thing");
      expect(existsSync(join(outDir, "round-order.md"))).toBe(true);

      // `qcr open` on the round the debug route left: the REAL pi shows the kept
      // session in a pty, forked, and the finished JSONL stays byte-for-byte as it was.
      const kept0 = readFileSync(main, "utf8");
      let screen = "";
      let prepared: { agentDir: string; cwd: string } | undefined;
      const code = await runOpen([outDir], false, {
        ...deps,
        root,
        env: {
          ...process.env,
          PI_OFFLINE: "1",
          PI_TELEMETRY: "0",
          TERM: "xterm-256color",
          GITHUB_TOKEN: "ghp_smoke",
        },
        piBin: PI_BIN,
        out: () => {},
        prepare: ({ roundDir }) => {
          const agent = join(roundDir, "open-agent");
          const work = join(roundDir, "open-cwd");
          writeFakeProvider(agent, server.baseUrl);
          writeFileSync(join(agent, "auth.json"), "{}\n", { mode: 0o600 });
          mkdirSync(join(agent, "agents"), { recursive: true });
          mkdirSync(work, { recursive: true });
          copyFileSync(join(ROOT, REVIEWER_STUB), join(work, HOST_CONTEXT_STUB));
          prepared = { agentDir: agent, cwd: work };
          return {
            agentDir: agent,
            cwd: work,
            cleanup: () => {
              rmSync(agent, { recursive: true, force: true });
              rmSync(work, { recursive: true, force: true });
            },
          };
        },
        spawn: (cmd) =>
          new Promise<number>((done, fail) => {
            const line = `stty cols 140 rows 50; exec ${[cmd.bin, ...cmd.args].map(q).join(" ")}`;
            const child = spawn("script", ["-qefc", line, "/dev/null"], {
              cwd: cmd.cwd,
              env: cmd.env,
              stdio: ["pipe", "pipe", "pipe"],
            });
            child.stdout.on("data", (b: Buffer) => (screen += b.toString()));
            // A pi that has already left when the ^D below is written (its
            // exit not yet heard) EPIPEs the write; the exit code and screen
            // asserted below carry that. Any other stdin error fails the run.
            child.stdin.on("error", (err: NodeJS.ErrnoException) => {
              if (err.code !== "EPIPE") fail(err);
            });
            const t0 = Date.now();
            const poll = setInterval(() => {
              // the fork's history is on screen once the round order is
              if (screen.includes("ROUND ORDER") || Date.now() - t0 > 30_000) {
                clearInterval(poll);
                child.stdin.write("\x04");
                setTimeout(() => child.kill("SIGKILL"), 10_000);
              }
            }, 250);
            child.on("close", (c) => {
              clearInterval(poll);
              done(c ?? 1);
            });
          }),
      });
      expect(screen).toContain("ROUND ORDER");
      expect(screen).not.toMatch(/Extension error|Failed to load extension/i);
      expect(code).toBe(0);
      expect(readFileSync(main, "utf8")).toBe(kept0);
      expect(lensSessionsOf(outDir)).toHaveLength(2);
      // the copy of the login went with the open
      expect(existsSync(prepared!.agentDir)).toBe(false);
    }, 120_000);

    // MUTATION: build the lens host without the session's route (drop `route`
    // from interactiveHost in packages/pi-plugin/extensions/lens.ts) — the
    // lenses run on the model the host's own route picks, `local/r`, and this
    // fails. Leave `--model` on debugArgv for an empty spec — pi refuses to
    // start on a model with no name and this fails too.
    it("with no model pinned, pi starts on its own choice and the lenses run on the session's model", async () => {
      const dir = mkdtempSync(join(tmp, "unpinned-"));
      if (process.env["QCR_TOOL_UID"] !== undefined) {
        chmodSync(tmp, 0o775);
        chmodSync(dir, 0o775);
      }
      const agentDir = join(dir, "agent");
      // Two models: `m`, the provider's first, which a pi with nothing saved
      // starts on, and `r`, the one the route's pick rule would take.
      writeFakeProvider(agentDir, server.baseUrl, { routable: true });
      writeFileSync(join(agentDir, "auth.json"), "{}\n", { mode: 0o600 });
      mkdirSync(join(agentDir, "agents"), { recursive: true });
      // An unpinned tier's built agent: no `model:` line, its level in `thinking:`.
      for (const a of ["pass-a", "pass-b"])
        writeFileSync(
          join(agentDir, "agents", `${a}.md`),
          `---\nname: ${a}\ndescription: ${a}\nthinking: low\ntools: read, bash\n---\nYou are ${a}.\n`,
        );
      const root = mkRoot(dir, "root");
      const outDir = join(dir, "out");
      const cwd = join(dir, "work");
      mkdirSync(cwd);
      copyFileSync(join(ROOT, REVIEWER_STUB), join(cwd, HOST_CONTEXT_STUB));
      const cfg = benchConfig("");
      cfg.models.model = "";
      server.script(Array.from({ length: 12 }, () => ({ text: "ok" })));
      const heard = server.requests.length;
      const screen = { text: "" };
      let args: string[] = [];

      const result = await runDebugRound(
        {
          root,
          cwd,
          agentScope: "user",
          agentDir,
          tree: mkTree(dir, "tree"),
          files: FILES,
          target: TARGET,
          outDir,
          cfg,
          ecosystem: ecosystemFor("none"),
          timeoutMs: 60_000,
          prompts: {
            system: "You are the reviewer.",
            order: "ROUND ORDER: review the PR.",
            plannedLenses: ["pass-a", "pass-b"],
            passPlan: [],
            taskFiles: ["01-pass-a.md", "02-pass-b.md"].map((f) => ({
              path: join(outDir, "tasks", f),
              text: `task ${f}\n`,
            })),
          },
        },
        {
          piBin: PI_BIN,
          env: {
            ...process.env,
            PI_OFFLINE: "1",
            PI_TELEMETRY: "0",
            TERM: "xterm-256color",
          },
          run: (cmd) => {
            args = cmd.args;
            return inPty(outDir, screen)(cmd);
          },
        },
      );

      // pi was told no model, and loaded the login route beside the round's extensions
      expect(args).not.toContain("--model");
      expect(args.some((a) => a.endsWith("/extensions/cli/login-route.ts"))).toBe(true);
      expect(screen.text).not.toMatch(/Extension error|Failed to load extension/i);
      // the session had a usable model, so nothing was asked of the person
      expect(screen.text).not.toContain("needs a model login");
      expect(result.piRun.code).toBe(0);
      expect(
        JSON.parse(readFileSync(join(outDir, "debug-round.json"), "utf8")) as DebugStatus,
      ).toMatchObject({ state: "started", wave: ["pass-a", "pass-b"], wave_settled: 2 });
      // the main session and both lenses asked for the model pi itself started on
      const asked = server.requests
        .slice(heard)
        .map((r) => (JSON.parse(r.body) as { model: string }).model);
      expect(asked).toEqual(["m", "m", "m"]);
      // and each lens's ledger line names the model that answered it
      const ledger = readFileSync(join(outDir, "lens-ledger.jsonl"), "utf8")
        .trim()
        .split("\n")
        .map((l) => (JSON.parse(l) as { model: string }).model);
      expect(ledger).toEqual(["m", "m"]);
    }, 120_000);

    // The model env (the install's secrets dir) reaches pi in its env, where its
    // credential lookup reads a key; the model's bash runs in the round's
    // allowlist of that env. The endpoint is keyed on a name outside it.
    // MUTATION: drop DEBUG_BASH_ALLOWLIST from debugEnv (src/engine/debugpi.ts)
    // — pi's own bash prints the key, and this fails.
    it("pi authenticates with a key from its env, and the model's bash never sees it", async () => {
      const dir = mkdtempSync(join(tmp, "keyed-"));
      if (process.env["QCR_TOOL_UID"] !== undefined) {
        chmodSync(tmp, 0o775);
        chmodSync(dir, 0o775);
      }
      const KEY = "sk-model-env-key-not-for-bash";
      const agentDir = join(dir, "agent");
      writeFakeProvider(agentDir, server.baseUrl, { apiKey: "$SMOKE_PROVIDER_KEY" });
      writeFileSync(join(agentDir, "auth.json"), "{}\n", { mode: 0o600 });
      mkdirSync(join(agentDir, "agents"), { recursive: true });
      const outDir = join(dir, "out");
      const cwd = join(dir, "work");
      mkdirSync(cwd);
      copyFileSync(join(ROOT, REVIEWER_STUB), join(cwd, HOST_CONTEXT_STUB));
      const cfg = benchConfig("");
      cfg.models.model = FAKE_MODEL;
      // the main session alone: one bash call, then its answer
      server.script([
        {
          toolCalls: [
            {
              id: "call-env",
              name: "bash",
              args: {
                command: 'echo "key=[$SMOKE_PROVIDER_KEY] pr=[$QCR_PR] path=[${PATH:+set}]"',
              },
            },
          ],
        },
        { text: "round done" },
      ]);
      const heard = server.requests.length;
      const screen = { text: "" };
      const main = (): string => {
        const f = mainSessionOf(outDir);
        return f === null ? "" : readFileSync(f, "utf8");
      };
      const result = await runDebugRound(
        {
          root: mkRoot(dir, "root"),
          cwd,
          agentScope: "user",
          agentDir,
          tree: mkTree(dir, "tree"),
          files: FILES,
          target: TARGET,
          outDir,
          cfg,
          ecosystem: ecosystemFor("none"),
          timeoutMs: 60_000,
          prompts: {
            system: "You are the reviewer.",
            order: "ROUND ORDER: review the PR.",
            plannedLenses: [],
            passPlan: [],
            taskFiles: [],
          },
        },
        {
          piBin: PI_BIN,
          // the terminal's env with the model env over it (src/reviewcli.ts)
          env: {
            ...process.env,
            PI_OFFLINE: "1",
            PI_TELEMETRY: "0",
            TERM: "xterm-256color",
            SMOKE_PROVIDER_KEY: KEY,
          },
          run: inPty(outDir, screen, () => main().includes("round done")),
        },
      );
      expect(screen.text).not.toMatch(/Extension error|Failed to load extension/i);
      expect(result.piRun.code).toBe(0);
      // pi's credential lookup read the key from its env, for every request
      const asked = server.requests.slice(heard);
      expect(asked).toHaveLength(2);
      for (const r of asked) expect(r.headers["authorization"]).toBe(`Bearer ${KEY}`);
      // the command ran, in the round's env, without the key
      const text = main();
      expect(text).toContain("key=[] pr=[7] path=[set]");
      expect(text).not.toContain(KEY);
    }, 120_000);
  },
);
