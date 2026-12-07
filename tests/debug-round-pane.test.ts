// The pane's side of a bot debug round (src/debugroundpi.ts) and the debug
// extension's additions (extensions/debug-round.ts): the borrowed login, the round order,
// pi's argv and env, the resume that reads what the debug pi wrote, and the bash that
// hands the capability fd to the model's commands.
//
// pi is a fake: the `run` seam gets the command pi would have been started with and (for
// the resume) appends the round's turns to the PR's JSONL the way interactive pi does,
// through pi's own SessionManager. The worker that resumes the file afterwards is the
// real one on pi-ai's faux provider. No model, no network (the offline guard fails the
// file on any attempt).
import { createHash } from "node:crypto";
import {
  chmodSync,
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { SessionManager, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  DEBUG_BASH_ENV_ALLOW,
  activateDebugRound,
  capabilityFdOf,
  createDebugRound,
  lensAdjust,
} from "../extensions/debug-round.js";
import { bashAllowOf } from "../extensions/pane-bash.js";
import { BOT_BASH_ENV_ALLOW } from "@quickchatai/pi-quickreview/src/engine/bashenv.js";
import { continuationText, jsonlHasMarker } from "../src/botworker.js";
import type { DebugRoundSpec } from "../src/debuground.js";
import { LOCK_FILE } from "../src/loginrefresh/refresher.js";
import {
  DEBUG_ORDER_NAME,
  DEBUG_START_MESSAGE,
  debugRoundArgv,
  debugRoundEnv,
  debugRoundOrder,
  readDebugSpec,
  runDebugRoundPane,
} from "../src/debugroundpi.js";
import { DISABLED_REFRESH } from "@quickchatai/pi-quickreview/src/engine/auth.js";
import { LensWave } from "@quickchatai/pi-quickreview/src/engine/lens/wave.js";
import { createCapabilityFd } from "../src/ipc/capability.js";
import { readRoundProgress, requiredPassGap } from "../src/requiredpasses.js";
import { parseRoundProgress } from "@quickchatai/pi-quickreview/src/round-progress.js";
import type { PassPlanEntry } from "@quickchatai/pi-quickreview/src/types.js";
import { sessionCommandMarker } from "@quickchatai/pi-quickreview/src/session-command.js";
import { useOfflineGuard } from "./pi-canary/harness.js";
import { bornReference, rehearseFile, type RequestShape } from "./helpers/resume-rehearsal.js";
import { eventsFromSession } from "./helpers/live-replay.js";
import { HEAVY_TIMEOUT_MS } from "./helpers/suite-timeouts.js";

useOfflineGuard();

const HOUR = 3_600_000;
const sha = (text: string): string => createHash("sha256").update(text).digest("hex");

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "debug-round-pane-"));
});
afterEach(() => {
  try {
    chmodSync(join(dir, "agent"), 0o755);
  } catch {
    /* none */
  }
  rmSync(dir, { recursive: true, force: true });
});

/** The bot's agent dir as the refresher keeps it: a live OAuth login with a real refresh
 * token, a models file, and the built lens agents. */
function ownerAgent(expiresInMs = 24 * HOUR): string {
  const agent = join(dir, "agent");
  mkdirSync(join(agent, "agents"), { recursive: true });
  writeFileSync(
    join(agent, "auth.json"),
    JSON.stringify({
      "openai-codex": {
        type: "oauth",
        access: "A-TOKEN",
        refresh: "REAL-REFRESH",
        expires: Date.now() + expiresInMs,
      },
    }),
    { mode: 0o660 },
  );
  writeFileSync(join(agent, LOCK_FILE), "");
  writeFileSync(join(agent, "models.json"), "{}");
  writeFileSync(join(agent, "agents", "pass-a.md"), "---\nname: pass-a\n---\nYou are pass-a.\n");
  return agent;
}

const ORDER_TEXT = "ROUND ORDER: review PR 7.";

function specOf(over: Partial<DebugRoundSpec> = {}): DebugRoundSpec {
  const root = join(dir, "root");
  mkdirSync(join(root, "state", "pr-7-round-1-passes"), { recursive: true });
  const payload = join(dir, "payload.md");
  if (!existsSync(payload)) writeFileSync(payload, `${ORDER_TEXT}\n`);
  const payloadSha = sha(readFileSync(payload, "utf8"));
  return {
    v: 1,
    pr: 7,
    session: "debug-pr-7",
    command_id: "cmd-1",
    round_no: 1,
    root,
    cwd: root,
    agent_dir: join(dir, "agent"),
    borrow_dir: join(dir, "run", "debug-pr-7.agent"),
    idle_ms: 30 * 60_000,
    session_dir: join(root, "state", "pi-sessions", "pr-7"),
    model: "faux/faux-1",
    system_prompt_file: join(root, "prompts", "system.md"),
    stub_file: join(root, "deploy", "reviewer", "AGENTS.override.md"),
    extensions: ["cli/bash-guard.ts", "cli/ledger-pin.ts", "cli/debug-round.ts"].map((e) =>
      join(root, "extensions", e),
    ),
    payload_path: payload,
    payload_sha256: payloadSha,
    marker: sessionCommandMarker("cmd-1", payloadSha),
    planned_wave: false,
    passes_dir: join(root, "state", "pr-7-round-1-passes"),
    lens_dir: join(root, "state", "lens", "pr-7", "r1"),
    env: {
      QCR_SANDBOX_ROOT: root,
      QCR_PR: "7",
      QCR_IPC_SOCKET: join(dir, "q.sock"),
      QCR_IPC_COMMAND_ID: "cmd-1",
      QCR_IPC_GENERATION: "1",
      QCR_IPC_CAP_FD: "3",
    },
    ...over,
  };
}

function specFile(over: Partial<DebugRoundSpec> = {}): string {
  const file = join(dir, "spec.json");
  writeFileSync(file, JSON.stringify(specOf(over)), { mode: 0o600 });
  return file;
}

describe("the debug pi's login is a refresh-blanked borrowed copy", () => {
  it("has the disabled refresh token, in the pi's own agent dir, with the lens agents linked and nothing written to the owner's", async () => {
    const agent = ownerAgent();
    const before = readFileSync(join(agent, "auth.json"), "utf8");
    const owner = readdirSync(agent).sort();
    const seen: Array<{ bin: string; args: string[]; env: NodeJS.ProcessEnv; cwd: string }> = [];
    const code = await runDebugRoundPane(specFile(), {
      env: {
        PATH: "/usr/bin",
        HOME: "/home/qcr",
        GITHUB_TOKEN: "ghs_leak",
        GH_TOKEN: "ghs_leak2",
        OPENAI_API_KEY: "sk-leak",
        QCR_IPC_CAP_FD: "3",
      },
      run: async (cmd) => {
        seen.push(cmd);
        const borrowed = join(dir, "run", "debug-pr-7.agent");
        const copy = JSON.parse(readFileSync(join(borrowed, "auth.json"), "utf8"));
        expect(copy["openai-codex"]).toMatchObject({
          type: "oauth",
          access: "A-TOKEN",
          refresh: DISABLED_REFRESH,
        });
        expect(statSync(join(borrowed, "auth.json")).mode & 0o777).toBe(0o600);
        // the lens passes read the built agents from the pi's own agent dir
        expect(lstatSync(join(borrowed, "agents")).isSymbolicLink()).toBe(true);
        expect(existsSync(join(borrowed, "models.json"))).toBe(true);
        // the order file and the lens dir are there when pi starts
        expect(readFileSync(join(borrowed, DEBUG_ORDER_NAME), "utf8")).toContain(ORDER_TEXT);
        expect(statSync(join(borrowed, DEBUG_ORDER_NAME)).mode & 0o777).toBe(0o600);
        expect(existsSync(specOf().lens_dir)).toBe(true);
        return 0;
      },
    });
    expect(code).toBe(0);
    expect(seen).toHaveLength(1);
    expect(readFileSync(join(agent, "auth.json"), "utf8")).toBe(before);
    expect(readdirSync(agent).sort()).toEqual(owner);
    expect(seen[0]!.env["PI_CODING_AGENT_DIR"]).toBe(join(dir, "run", "debug-pr-7.agent"));
    expect(seen[0]!.cwd).toBe(join(dir, "root"));
    // the spec file is read once and removed
    expect(existsSync(join(dir, "spec.json"))).toBe(false);
  });

  it("is refused, with no pi, when the token would expire inside the lease's window", async () => {
    ownerAgent(10 * 60_000);
    const lines: string[] = [];
    let ran = false;
    const code = await runDebugRoundPane(specFile(), {
      env: { PATH: "/usr/bin" },
      log: (l) => lines.push(l),
      run: async () => {
        ran = true;
        return 0;
      },
    });
    expect(code).toBe(3);
    expect(ran).toBe(false);
    expect(lines.join("\n")).toMatch(/expires at/);
  });

  // The round's lens passes borrow the same copy for a whole round
  // (LENS_LOGIN_WINDOW_MS, packages/pi-plugin/extensions/lens.ts) and leave out
  // a login shorter than that: a login that outlasts the lease's idle window but
  // not a round would start a main session whose lenses have no credential.
  // MUTATION: admit the pane's login on `spec.idle_ms` alone in
  // prepareDebugAgent (src/debugroundpi.ts) — the pi starts and this fails.
  it("is refused, with no pi, when the token outlasts the idle window but not a round's lens passes", async () => {
    ownerAgent(60 * 60_000);
    const lines: string[] = [];
    let ran = false;
    const code = await runDebugRoundPane(specFile(), {
      env: { PATH: "/usr/bin" },
      log: (l) => lines.push(l),
      run: async () => {
        ran = true;
        return 0;
      },
    });
    expect(code).toBe(3);
    expect(ran).toBe(false);
    expect(lines.join("\n")).toMatch(/expires at/);
  });

  // MUTATION: call prepareDebugAgent without `keyed`, or debugRoundEnv without
  // the model env, in runDebugRoundPane - the pane dies at the login copy, or
  // its pi holds no key; this fails.
  it("with no login but a key file in the secrets dir the pi starts on the key, which no spec file holds", async () => {
    mkdirSync(join(dir, "agent"));
    const secrets = join(dir, "secrets");
    mkdirSync(join(secrets, "model-env"), { recursive: true });
    writeFileSync(join(secrets, "model-env", "NORTH_API_KEY"), "north-key-value\n");
    const file = specFile({ env: { ...specOf().env, QCR_SECRETS_DIR: secrets } });
    expect(readFileSync(file, "utf8")).not.toMatch(/north-key-value/);
    const seen: Array<{ env: NodeJS.ProcessEnv }> = [];
    const lines: string[] = [];
    const code = await runDebugRoundPane(file, {
      env: { PATH: "/usr/bin" },
      log: (l) => lines.push(l),
      run: async (cmd) => {
        seen.push(cmd);
        return 0;
      },
    });
    expect(lines).toEqual([]);
    expect(code).toBe(0);
    expect(seen[0]!.env["NORTH_API_KEY"]).toBe("north-key-value");
    expect(existsSync(join(dir, "run", "debug-pr-7.agent", "auth.json"))).toBe(false);
  });

  // Split uid: the pi runs as the tool uid, which cannot read the sessions'
  // ovcli.conf (0600, the run uid's), so the reviewer's memory credential is
  // lent the way the login is: a copy in the borrowed agent dir, shared with the
  // tool group, named by the env. In one uid the pi reads the file itself.
  // MUTATION: drop the borrowMemoryCredential call from runDebugRoundPane - the
  // isolated pi is pointed at a file it cannot read; this fails.
  it("lends the isolated pi the reviewer's memory credential the way it lends the login", async () => {
    ownerAgent();
    const ovDir = join(dir, "pihome", ".openviking");
    mkdirSync(ovDir, { recursive: true });
    const ovcli = join(ovDir, "ovcli.conf");
    const body = `${JSON.stringify({ url: "http://127.0.0.1:1933", user: "reviewer", api_key: "rk-1" })}\n`;
    writeFileSync(ovcli, body, { mode: 0o600 });
    const withMemory = (): string =>
      specFile({ env: { ...specOf().env, OPENVIKING_CLI_CONFIG_FILE: ovcli } });
    // The spec carries the path only, never the key.
    expect(readFileSync(withMemory(), "utf8")).not.toContain("rk-1");
    const borrowed = join(dir, "run", "debug-pr-7.agent", "ovcli.conf");
    const gid = typeof process.getgid === "function" ? process.getgid() : 0;
    const isolatedEnv = {
      PATH: "/usr/bin",
      QCR_TOOL_UID: "4242",
      // This process's own gid where it has one, so the share needs no chown.
      QCR_TOOL_GID: gid > 0 ? String(gid) : "4242",
    };
    const umask = process.umask();
    try {
      const seen: NodeJS.ProcessEnv[] = [];
      const code = await runDebugRoundPane(withMemory(), {
        env: isolatedEnv,
        run: async (cmd) => {
          seen.push(cmd.env);
          return 0;
        },
      });
      expect(code).toBe(0);
      expect(seen[0]!["OPENVIKING_CLI_CONFIG_FILE"]).toBe(borrowed);
      expect(readFileSync(borrowed, "utf8")).toBe(body);
      // the tool group reads it, as it reads the login copy; nobody else does
      expect(statSync(borrowed).mode & 0o777).toBe(0o660);
      expect(statSync(ovcli).mode & 0o777).toBe(0o600);
    } finally {
      process.umask(umask);
    }
    // The daemon rewrites the sessions' ovcli.conf mid-round (the key rotates):
    // the lent copy follows while the pi runs, not at the next round.
    // MUTATION: drop the refresh interval from runDebugRoundPane - this fails.
    const rotated = `${JSON.stringify({ url: "http://127.0.0.1:1933", user: "reviewer", api_key: "rk-2" })}\n`;
    try {
      let seenAfter = "";
      await runDebugRoundPane(withMemory(), {
        env: isolatedEnv,
        publishEveryMs: 5,
        run: async () => {
          writeFileSync(ovcli, rotated, { mode: 0o600 });
          for (let i = 0; i < 200 && readFileSync(borrowed, "utf8") !== rotated; i++)
            await new Promise((r) => setTimeout(r, 10));
          seenAfter = readFileSync(borrowed, "utf8");
          return 0;
        },
      });
      expect(seenAfter).toBe(rotated);
      expect(statSync(borrowed).mode & 0o777).toBe(0o660);
    } finally {
      process.umask(umask);
      writeFileSync(ovcli, body, { mode: 0o600 });
    }
    // In one uid nothing is lent: the pi reads the sessions' file itself.
    const shared: NodeJS.ProcessEnv[] = [];
    await runDebugRoundPane(withMemory(), {
      env: { PATH: "/usr/bin" },
      run: async (cmd) => {
        shared.push(cmd.env);
        return 0;
      },
    });
    expect(shared[0]!["OPENVIKING_CLI_CONFIG_FILE"]).toBe(ovcli);
  });

  it("is refused, with no pi, when the saved order no longer verifies", async () => {
    ownerAgent();
    const spec = specOf();
    writeFileSync(spec.payload_path, "tampered\n");
    writeFileSync(join(dir, "spec.json"), JSON.stringify(spec), { mode: 0o600 });
    const lines: string[] = [];
    let ran = false;
    expect(
      await runDebugRoundPane(join(dir, "spec.json"), {
        env: { PATH: "/usr/bin" },
        log: (l) => lines.push(l),
        run: async () => {
          ran = true;
          return 0;
        },
      }),
    ).toBe(3);
    expect(ran).toBe(false);
    expect(lines.join("\n")).toMatch(/hash/);
  });

  it("is refused where the image asked for a tool uid it could not arrange", async () => {
    ownerAgent();
    const lines: string[] = [];
    expect(
      await runDebugRoundPane(specFile(), {
        env: { PATH: "/usr/bin", QCR_TOOL_UID_REQUIRED: "1" },
        log: (l) => lines.push(l),
        run: async () => 0,
      }),
    ).toBe(3);
    expect(lines.join("\n")).toMatch(/debug round/);
  });

  it("refuses a spec missing root, round_no or planned_wave", () => {
    for (const key of ["root", "round_no", "planned_wave"] as const) {
      const spec: Record<string, unknown> = { ...specOf() };
      delete spec[key];
      const file = join(dir, `missing-${key}.json`);
      writeFileSync(file, JSON.stringify(spec));
      expect(() => readDebugSpec(file), key).toThrow(/not a debug-round spec/);
    }
  });

  it("refuses a file that is not a debug-round spec", async () => {
    const file = join(dir, "bad.json");
    writeFileSync(file, JSON.stringify({ v: 2 }));
    expect(() => readDebugSpec(file)).toThrow(/not a debug-round spec/);
    writeFileSync(file, JSON.stringify({ v: 2 }));
    expect(await runDebugRoundPane(file, { log: () => {}, run: async () => 0 })).toBe(2);
  });
});

describe("the round order the extension sends", () => {
  it("is the saved order, the engine lens section and the command's marker, as a worker builds it", () => {
    const spec = specOf();
    const order = debugRoundOrder(spec);
    expect(order.startsWith(`${ORDER_TEXT}\n\n## ENGINE LENS ROUTE`)).toBe(true);
    expect(order).toContain("`lens` and `lens_wave`");
    expect(order.trimEnd().endsWith(spec.marker)).toBe(true);
    // no wave planned: the session launches the rows itself
    expect(order).toContain("Launch the planned discovery rows with ONE `lens_wave` call");
  });

  it("names the wave the extension's command starts, when the round has task files", () => {
    const spec = specOf({ planned_wave: true });
    const tasks = join(spec.passes_dir, "tasks");
    mkdirSync(tasks, { recursive: true });
    for (const f of ["01-pass-a.md", "02-pass-b.md", "03-pass-validate.md"])
      writeFileSync(join(tasks, f), `task ${f}\n`);
    const order = debugRoundOrder(spec, "/usr/bin");
    expect(order).toContain("The engine started the planned discovery wave");
    expect(order).toContain("pass-a, pass-b");
    expect(order).not.toContain("pass-validate");
  });

  it("is refused for bytes that are not the ones dispatched", () => {
    const spec = specOf();
    writeFileSync(spec.payload_path, "other\n");
    expect(() => debugRoundOrder(spec)).toThrow(/hash/);
  });

  // A pane can be handed a round whose order is already in the PR's JSONL: an
  // earlier debug pi, or a worker, took it and stopped before the verdict, and
  // the round went back to `pending`. The pane continues it, as a worker does.
  // MUTATION: make debugRoundContinues return false - the pane sends the order
  // again and its extension relaunches the planned wave; this fails.
  it("continues a round whose marker the JSONL already holds: no second order, no second wave", async () => {
    ownerAgent();
    const spec = specOf({ planned_wave: true });
    const tasks = join(spec.passes_dir, "tasks");
    mkdirSync(tasks, { recursive: true });
    writeFileSync(join(tasks, "01-pass-a.md"), "task\n");
    const sessions = join(dir, "sessions");
    mkdirSync(sessions, { recursive: true });
    const jsonl = (file: string, text: string): string => {
      const message = { role: "user", content: [{ type: "text", text }] };
      writeFileSync(file, `${JSON.stringify({ type: "message", message })}\n`);
      return file;
    };
    const taken = jsonl(join(sessions, "taken.jsonl"), `${ORDER_TEXT}\n\n${spec.marker}`);
    const earlier = jsonl(join(sessions, "earlier.jsonl"), "ROUND ORDER: round 0");
    const started = async (
      sessionFile: string,
    ): Promise<{ order: string; tasksDir: string | undefined }> => {
      let seen: { order: string; tasksDir: string | undefined } | undefined;
      const code = await runDebugRoundPane(
        specFile({ planned_wave: true, session_file: sessionFile }),
        {
          env: { PATH: "/usr/bin" },
          run: async (cmd) => {
            seen = {
              order: readFileSync(cmd.env["QCR_DEBUG_ORDER_FILE"]!, "utf8"),
              tasksDir: cmd.env["QCR_DEBUG_TASKS_DIR"],
            };
            return 0;
          },
        },
      );
      expect(code).toBe(0);
      return seen!;
    };
    const continued = await started(taken);
    expect(continued.order.trimEnd()).toBe(continuationText(spec.marker));
    expect(continued.order).not.toContain(ORDER_TEXT);
    expect(continued.tasksDir).toBeUndefined();
    // A JSONL without the marker: the order and the planned wave, as before.
    const fresh = await started(earlier);
    expect(fresh.order).toContain(ORDER_TEXT);
    expect(fresh.order).toContain("The engine started the planned discovery wave");
    expect(fresh.tasksDir).toBe(spec.passes_dir);
  });
});

describe("the pi the pane starts", () => {
  it("resumes the real session (not a fork), switches the tree's context files off, appends the stub and starts the round from the command", () => {
    const withFile = specOf({ session_file: "/r/state/pi-sessions/pr-7/s.jsonl" });
    const argv = debugRoundArgv(withFile);
    expect(argv).toEqual(
      expect.arrayContaining([
        "--session",
        "/r/state/pi-sessions/pr-7/s.jsonl",
        "-nc",
        "-ne",
        "-ns",
        "--append-system-prompt",
        withFile.stub_file!,
        "--name",
        "debug-pr-7",
      ]),
    );
    expect(argv).not.toContain("--fork");
    expect(argv).not.toContain("--continue");
    expect(argv).not.toContain("--session-dir");
    expect(argv.at(-1)).toBe(DEBUG_START_MESSAGE);
    // extensions in the spec's order, bash-guard first; then the login route
    expect(argv.flatMap((a, i) => (argv[i - 1] === "--extension" ? [a] : []))).toEqual([
      ...withFile.extensions,
      join(withFile.root, "extensions", "cli", "login-route.ts"),
    ]);
    // no tools allowlist: the round's own tools (the lens pair, bash, the file tools)
    expect(argv).not.toContain("--tools");
    // a PR with no JSONL gets one born in its session dir
    const born = debugRoundArgv(specOf());
    expect(born).toContain("--session-dir");
    expect(born).not.toContain("--session");
  });

  // MUTATION: pass `--model spec.model` whatever it holds — an unpinned round
  // starts pi with an empty `--model` and this fails.
  it("names a model only when the config pins one: with none the session resumes on the model it last ran on", () => {
    const pinned = debugRoundArgv(specOf());
    expect(pinned[pinned.indexOf("--model") + 1]).toBe("faux/faux-1");
    const unpinned = debugRoundArgv(specOf({ model: "" }));
    expect(unpinned).not.toContain("--model");
    expect(unpinned).not.toContain("--thinking");
    expect(unpinned.at(-1)).toBe(DEBUG_START_MESSAGE);
    const level = debugRoundArgv(specOf({ model: ":high" }));
    expect(level).not.toContain("--model");
    expect(level[level.indexOf("--thinking") + 1]).toBe("high");
  });

  it("gets an env with no GitHub token of any name, the round's own names, and the debug names", () => {
    const spec = specOf({ planned_wave: true });
    const env = debugRoundEnv(
      {
        PATH: "/usr/bin",
        HOME: "/home/qcr",
        GITHUB_TOKEN: "x",
        GH_TOKEN: "y",
        GH_ENTERPRISE_TOKEN: "z",
        OPENAI_API_KEY: "sk",
        AWS_SECRET_ACCESS_KEY: "s",
      },
      spec,
    );
    for (const name of ["GITHUB_TOKEN", "GH_TOKEN", "GH_ENTERPRISE_TOKEN", "OPENAI_API_KEY"])
      expect(env[name]).toBeUndefined();
    expect(env["AWS_SECRET_ACCESS_KEY"]).toBeUndefined();
    expect(env).toMatchObject({
      PI_CODING_AGENT_DIR: spec.borrow_dir,
      QCR_IPC_CAP_FD: "3",
      QCR_IPC_COMMAND_ID: "cmd-1",
      QCR_DEBUG_ORDER_FILE: join(spec.borrow_dir, DEBUG_ORDER_NAME),
      QCR_DEBUG_STATUS_FILE: join(spec.borrow_dir, "debug-round.json"),
      QCR_DEBUG_LENS_DIR: spec.lens_dir,
      QCR_DEBUG_PACK_FILE: join(spec.passes_dir, "context-pack.md"),
      QCR_DEBUG_STUB_FILE: spec.stub_file,
      QCR_DEBUG_TASKS_DIR: spec.passes_dir,
      // the login is a borrowed copy: the login route offers no /login there
      QCR_LOGIN_OPEN: "none",
      // the extension keeps the round's LiveEvent log under this round
      QCR_DEBUG_LIVE_ROUND: "1",
      // the model's bash gets the reviewer's allowlist of this env
      QCR_DEBUG_BASH_ALLOWLIST: "bot",
    });
    // a round with no planned wave names no task dir
    expect(debugRoundEnv({}, specOf())["QCR_DEBUG_TASKS_DIR"]).toBeUndefined();
    // the takeover marker is not set: this round posts. The env names the fd and never the secret.
    expect(env["QCR_TAKEOVER"]).toBeUndefined();
    expect(JSON.stringify(env)).not.toMatch(/[0-9a-f]{32}/);
  });
});

describe("the extension hands the capability fd to the model's commands", () => {
  const fakePi = () => {
    const tools: Array<{ name: string; execute: (...a: unknown[]) => Promise<unknown> }> = [];
    const pi = {
      registerCommand: () => {},
      registerTool: (t: { name: string; execute: (...a: unknown[]) => Promise<unknown> }) =>
        void tools.push(t),
      on: () => () => {},
      sendUserMessage: () => {},
    } as unknown as ExtensionAPI;
    return { pi, tools };
  };
  const lens = {
    factory: () => {},
    runner: { run: async () => ({}) as never },
    wave: new LensWave(),
  };

  it("reads the fd the env names, and refuses a name that is no open descriptor", () => {
    const fd = createCapabilityFd(dir, "a".repeat(32));
    try {
      expect(capabilityFdOf({ QCR_IPC_CAP_FD: String(fd) })).toBe(fd);
      expect(capabilityFdOf({})).toBeNull();
      expect(capabilityFdOf({ QCR_IPC_CAP_FD: "" })).toBeNull();
      expect(() => capabilityFdOf({ QCR_IPC_CAP_FD: "2" })).toThrow(/not an fd number/);
      expect(() => capabilityFdOf({ QCR_IPC_CAP_FD: "x" })).toThrow(/not an fd number/);
      expect(() => capabilityFdOf({ QCR_IPC_CAP_FD: "999" })).toThrow(/not open/);
    } finally {
      closeSync(fd);
    }
  });

  it("registers a bash tool whose commands inherit the fd at the same number, readable with pread", async () => {
    const cap = "b".repeat(32);
    const fd = createCapabilityFd(dir, cap);
    const f = fakePi();
    try {
      void createDebugRound({
        lens,
        order: "ORDER",
        tasksDir: null,
        env: {},
        statusFile: join(dir, "status.json"),
        capFd: fd,
        cwd: dir,
      })(f.pi);
      const bash = f.tools.find((t) => t.name === "bash");
      expect(bash).toBeDefined();
      const run = async (command: string): Promise<string> => {
        const ctx = {
          sessionManager: { getSessionId: () => "s", getSessionFile: () => undefined },
        };
        const out = (await bash!.execute("1", { command }, undefined, undefined, ctx)) as {
          content: Array<{ type: string; text?: string }>;
        };
        return out.content.map((c) => c.text ?? "").join("");
      };
      // two commands of one round both read it: the fd is never consumed
      expect(await run(`head -c 32 /proc/self/fd/${fd}`)).toContain(cap);
      expect(await run(`sh -c 'head -c 32 /proc/self/fd/${fd}'`)).toContain(cap);
    } finally {
      closeSync(fd);
    }
  });

  // The pane's pi is started on the install's model env; its commands get the
  // reviewer's allowlist of it (the bot main session's), and still the fd.
  // MUTATION: drop PANE_BASH_ALLOWLIST from takeoverEnv (src/takeoverpi.ts),
  // which debugRoundEnv builds on — the extension is asked for no allowlist,
  // the command prints the key, and this fails.
  it("with the pane's env its commands inherit the fd and get the reviewer's allowlist, never a model key", async () => {
    const cap = "c".repeat(32);
    const fd = createCapabilityFd(dir, cap);
    const f = fakePi();
    const env = debugRoundEnv({ PATH: "/usr/bin" }, specOf(), { PANE_PROVIDER_KEY: "key-x" });
    expect(bashAllowOf(env)).toBe(BOT_BASH_ENV_ALLOW);
    // what pi's own env holds as the commands start: the pane's, the key included
    vi.stubEnv("PANE_PROVIDER_KEY", "key-x");
    vi.stubEnv("QCR_PR", "7");
    vi.stubEnv("OPENVIKING_PEER_ID", "pr-7");
    try {
      const bashAllow = bashAllowOf(env);
      void createDebugRound({
        lens,
        order: "ORDER",
        tasksDir: null,
        env: {},
        statusFile: join(dir, "status.json"),
        capFd: fd,
        ...(bashAllow !== undefined ? { bashAllow } : {}),
        cwd: dir,
      })(f.pi);
      const bash = f.tools.find((t) => t.name === "bash");
      expect(bash).toBeDefined();
      const ctx = { sessionManager: { getSessionId: () => "s", getSessionFile: () => undefined } };
      const out = (await bash!.execute(
        "1",
        {
          command: `echo "key=[$PANE_PROVIDER_KEY] pr=[$QCR_PR] ov=[$OPENVIKING_PEER_ID]"; head -c 32 /proc/self/fd/${fd}`,
        },
        undefined,
        undefined,
        ctx,
      )) as { content: Array<{ type: string; text?: string }> };
      const text = out.content.map((c) => c.text ?? "").join("");
      expect(text).toContain("key=[] pr=[7] ov=[pr-7]");
      expect(text).toContain(cap);
    } finally {
      vi.unstubAllEnvs();
      closeSync(fd);
    }
  });

  it("without a capability the round's bash is pi's own: nothing is registered", () => {
    const f = fakePi();
    void createDebugRound({
      lens,
      order: "ORDER",
      tasksDir: null,
      env: {},
      statusFile: join(dir, "status.json"),
    })(f.pi);
    expect(f.tools).toEqual([]);
  });

  it("keeps a bot round's lens files where the daemon says, and carries the reviewer stub as data", () => {
    const adjust = lensAdjust({
      cwd: "/root",
      lensDir: "/root/state/lens/pr-7/r1",
      stub: "STUB",
      pack: "PACK",
    });
    const config = { host: {}, cache: { size: 3, staggerMs: 1 } } as never;
    expect(adjust(config)).toMatchObject({
      ledgerPath: "/root/state/lens/pr-7/r1/lens-ledger.jsonl",
      sessionsDir: "/root/state/lens/pr-7/r1/lens-sessions",
      agentsFiles: [{ path: "/root/AGENTS.override.md", content: "STUB" }],
      bashEnv: { allow: DEBUG_BASH_ENV_ALLOW },
      cache: { size: 3, staggerMs: 1, pack: "PACK" },
    });
    // the engine route's debug round sets none of the bot's names
    const plain = lensAdjust({ cwd: "/root" })({ host: {} } as never) as unknown as Record<
      string,
      unknown
    >;
    expect(plain["ledgerPath"]).toBeUndefined();
    expect(plain["agentsFiles"]).toBeUndefined();
  });
});

describe("the resume reads what the debug pi wrote", () => {
  let born: RequestShape;
  beforeAll(async () => {
    born = await bornReference();
  }, HEAVY_TIMEOUT_MS);

  it(
    "keeps the JSONL id, appends only, carries the order's marker, and the worker resumes the same file under the same id",
    { timeout: HEAVY_TIMEOUT_MS },
    async () => {
      // The PR's session as an earlier round left it.
      const sessions = join(dir, "pr-7");
      mkdirSync(sessions, { recursive: true });
      const work = join(dir, "root");
      mkdirSync(work, { recursive: true });
      const bot = SessionManager.create(work, sessions);
      bot.appendMessage({
        role: "user",
        content: [{ type: "text", text: "ROUND ORDER: round 0" }],
        timestamp: 1,
      });
      bot.appendMessage(fauxAssistantMessage("Round 0: nothing found."));
      const file = bot.getSessionFile()!;
      const earlier = readFileSync(file, "utf8");
      const id = (JSON.parse(earlier.split("\n", 1)[0]!) as { id: string }).id;

      ownerAgent();
      const spec = specOf({ session_file: file });
      writeFileSync(join(dir, "spec.json"), JSON.stringify(spec), { mode: 0o600 });
      const code = await runDebugRoundPane(join(dir, "spec.json"), {
        env: { PATH: "/usr/bin" },
        run: async (cmd) => {
          expect(cmd.args[cmd.args.indexOf("--session") + 1]).toBe(file);
          // pi: /qcr-round sends the order file as the first message, then the model answers
          const pi = SessionManager.open(file, sessions, work);
          const order = readFileSync(cmd.env["QCR_DEBUG_ORDER_FILE"]!, "utf8");
          pi.appendMessage({
            role: "user",
            content: [{ type: "text", text: order }],
            timestamp: 2,
          });
          pi.appendMessage(fauxAssistantMessage("Round 1: one blocker on a.py:3."));
          return 0;
        },
      });
      expect(code).toBe(0);

      // Append-only, one file, the same id; the order carries the command's marker, so a
      // worker taking the round over continues instead of sending the order again.
      const after = readFileSync(file, "utf8");
      expect(after.startsWith(earlier)).toBe(true);
      expect(readdirSync(sessions).filter((f) => f.endsWith(".jsonl"))).toHaveLength(1);
      expect((JSON.parse(after.split("\n", 1)[0]!) as { id: string }).id).toBe(id);
      expect(jsonlHasMarker(file, spec.marker)).toBe(true);
      expect(jsonlHasMarker(file, "<!-- qcr-command:other -->")).toBe(false);

      // The real worker, on the faux provider, resumes that file under the same id.
      const row = await rehearseFile(file, "debug-round", born);
      expect(row.problems).toEqual([]);
      expect(row.resumed).toBe(true);
      expect(row.idKept).toBe(true);
      expect(row.historyKept).toBe(true);
      expect(row.replayed).toBeGreaterThanOrEqual(4);
    },
  );
});

describe("the round's per-pass evidence", () => {
  const PR = 5409;
  const SESSION = readFileSync(
    join(import.meta.dirname, "fixtures", "live-events", "pr-session.jsonl"),
    "utf8",
  );

  /** A fake pi that keeps every handler an extension registers, to emit pi's events. */
  const recordingPi = () => {
    const handlers = new Map<string, Array<(event: unknown, ctx: unknown) => unknown>>();
    const pi = {
      registerCommand: () => {},
      registerTool: () => {},
      on: (name: string, handler: (event: unknown, ctx: unknown) => unknown) => {
        handlers.set(name, [...(handlers.get(name) ?? []), handler]);
        return () => {};
      },
      sendUserMessage: () => {},
    } as unknown as ExtensionAPI;
    const emit = (event: Record<string, unknown>): void => {
      for (const h of handlers.get(String(event["type"])) ?? []) void h(event, {});
    };
    return { pi, emit };
  };

  // The daemon qualifies or refuses a round's post on the round-progress snapshot
  // (src/requiredpasses.ts, read by src/postops.ts). A worker's session publishes it;
  // the debug pane must too, or every debug round posts on evidence that reads unknown.
  // MUTATION: drop the event feed from createDebugRound (extensions/debug-round.ts),
  // or the publisher from runDebugRoundPane (src/debugroundpi.ts) — no snapshot is
  // published and this fails.
  it(
    "publishes the round's round-progress while the pi runs, as a worker's session does",
    { timeout: HEAVY_TIMEOUT_MS },
    async () => {
      ownerAgent();
      const root = join(dir, "root");
      // the plan's task files, which the recorded launch_plan call resolves
      const tasks = join(root, "state", `pr-${PR}-round-1-passes`, "tasks");
      mkdirSync(tasks, { recursive: true });
      for (const f of [
        "01-pass-baseline--sol-high.md",
        "02-pass-security--sol-high.md",
        "03-pass-data-safety--sol-high.md",
      ])
        writeFileSync(join(tasks, f), "task");
      const file = specFile({
        pr: PR,
        session: `debug-pr-${PR}`,
        round_no: 2,
        env: { ...specOf().env, QCR_PR: String(PR) },
      });
      let published: string | undefined;
      const code = await runDebugRoundPane(file, {
        env: { PATH: "/usr/bin" },
        publishEveryMs: 10,
        run: async (cmd) => {
          // the pi loads the debug extension by path, from the env it was started on;
          // the capability fd is the launcher's, which this test does not hold
          const f = recordingPi();
          activateDebugRound(f.pi, { ...cmd.env, QCR_IPC_CAP_FD: undefined }, cmd.cwd);
          for (const { event } of eventsFromSession(SESSION, root)) f.emit(event);
          // published while the pi still runs, not only once it is gone
          const deadline = Date.now() + 3_000;
          while (published === undefined && Date.now() < deadline) {
            await new Promise((res) => setTimeout(res, 10));
            const snap = readRoundProgress(root, PR);
            if (snap?.parent_status === "settled") published = JSON.stringify(snap);
          }
          f.emit({ type: "session_shutdown" });
          return 0;
        },
      });
      expect(code).toBe(0);
      expect(published).toBeDefined();
      const snapshot = readRoundProgress(root, PR)!;
      expect(snapshot).toMatchObject({
        pr: PR,
        session: `pr-${PR}`,
        round_no: 2,
        command_id: "cmd-5409-2",
      });
      // the passes, as the reference publisher recorded them from the same events
      const golden = parseRoundProgress(
        readFileSync(
          join(import.meta.dirname, "fixtures", "live-events", "golden", "session.json"),
          "utf8",
        ),
      )!;
      const rows = (agents: typeof snapshot.agents) =>
        agents.map((a) => [a.agent, a.phase, a.status, a.error ?? null]);
      expect(rows(snapshot.agents)).toEqual(rows(golden.agents));
      // and the check a post goes through reads it: a required pass that failed is missing
      const plan = [
        { lens: "pass-baseline", agent: "pass-baseline", tier: "standard", required: true },
        { lens: "pass-data-safety", agent: "pass-data-safety", tier: "standard", required: true },
      ] as unknown as PassPlanEntry[];
      expect(requiredPassGap(plan, snapshot, 2)).toMatchObject({
        state: "missing",
        missing: [{ lens: "pass-data-safety", failed: 1 }],
      });
    },
  );

  it("keeps no log for a command with no round", () => {
    const env = debugRoundEnv({}, specOf({ round_no: null }));
    expect(env["QCR_DEBUG_LIVE_ROUND"]).toBeUndefined();
  });
});
