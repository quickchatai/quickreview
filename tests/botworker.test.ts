// The bot's per-round worker (src/botworker.ts), on pi's REAL SDK over
// pi-ai's faux provider: no model, no network. A fake daemon (a real IpcServer on a
// real unix socket) answers the worker's spec and wakes requests and records every
// event; the model's bash runs the real commit-verdict.sh and the post scripts
// (which hand over to a stub post client that records what the shim would carry).
//
// What is pinned, against the ticket's verify:
//   - a scripted round commits its verdict and posts, and the daemon is told
//     (verdict_written, posted) in the order a round emits its events;
//   - the resumed id is the JSONL's id, and a second round appends to the SAME file;
//   - lens JSONLs are written beside the round's lens ledger;
//   - held wakes are delivered before exit, in order, and acked one by one;
//   - ledger-pin's session_before_compact fires at the end of the round;
//   - a worker that died mid-round is continued, not given the order again;
//   - the borrowed login carries the disabled refresh token and is never written
//     back; a login that would expire inside the worker's cap is left out of it;
//   - the model route is resolved before any session: from the spec's model
//     when the config pins one, else over what the login holds, and a worker
//     with no route exits with the login code and the reason; the route that
//     resolved is reported to the daemon in `ready`;
//   - a login shorter than the command is taken only on the daemon's word that
//     the refresher is renewing it (`login_owner`);
//   - nothing runs on a payload that is not what the daemon dispatched.
import {
  closeSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
  type FauxProviderHandle,
  type FauxResponseStep,
} from "@earendil-works/pi-ai";
import {
  BOT_RETRY,
  EXIT,
  continuationText,
  jsonlAnswered,
  jsonlHasMarker,
  parseWorkerArgs,
  runBotWorker,
  wakeContinuationText,
  wakeMarker,
  workerRoute,
  type WorkerDeps,
} from "../src/botworker.js";
import { createCapabilityFd, ipcEnv, runDirOf } from "../src/ipc/capability.js";
import {
  isOperatorWorkerFailure,
  isProviderTransient,
  providerFailureKind,
} from "../src/providerfailure.js";
import {
  LIVE_MAIN_FILE,
  liveRoundDir,
  readLiveEvents,
} from "@quickchatai/pi-quickreview/src/live/events.js";
import { DISABLED_REFRESH } from "@quickchatai/pi-quickreview/src/engine/auth.js";
import { getBuiltinModels } from "@earendil-works/pi-ai/providers/all";
import { PiHost, type PiHostOptions } from "@quickchatai/pi-quickreview/src/engine/pisdk.js";
import {
  MODEL_CHOICE_FILE,
  writeModelChoice,
} from "@quickchatai/pi-quickreview/src/modelchoice.js";
import { parseRouteReport } from "../src/ipc/routereport.js";
import { parseWorkerSpec, type WorkerSpec } from "../src/ipc/workerspec.js";
import { TranscriptIndex } from "../src/transcriptindex.js";
import { sessionCommandMarker } from "@quickchatai/pi-quickreview/src/session-command.js";
import { newestSessionFile } from "../src/sessionjsonl.js";
import { ROUTABLE_FAUX_MODEL, pricedFaux, routableFaux } from "./helpers/priced-faux.js";
import { TUI_DEFAULTS } from "../src/config.js";
import { stripAnsi } from "../src/tui/paint.js";
import { TranscriptViewer } from "../src/tui/viewer.js";
import { stateDirRunner } from "./helpers/live-state-runner.js";
import { useOfflineGuard } from "./pi-canary/harness.js";
import {
  FakeDaemon,
  SESSION,
  buildWorld,
  writeTasks,
  type WorkerEvent,
  type World,
} from "./helpers/worker-rig.js";

useOfflineGuard();

type Step = FauxResponseStep;
/** What the faux model answers, by who asks: the main session, each lens pass (by
 * the agent's name in its system prompt), and pi's compaction summariser. */
interface Script {
  main: Step[];
  lens: Record<string, Step[]>;
  summary: Step[];
}

/** The faux provider's one queue serves every session of the host, in the order
 * their requests arrive; this puts one dispatcher on each slot of it, so each asker
 * reads its own script. */
function dispatching(faux: FauxProviderHandle, script: Script): void {
  const step =
    (): Exclude<Step, ReturnType<typeof fauxAssistantMessage>> => (ctx, options, state, model) => {
      // pi 1.3 puts the system prompt in the first message's sections.
      const system = JSON.stringify(ctx.messages[0] ?? "");
      const pass = /You are (pass-[a-z]+)\./.exec(system)?.[1];
      const queue = pass
        ? (script.lens[pass] ??= [])
        : system.includes("reviewer of PR")
          ? script.main
          : script.summary;
      const next = queue.shift() ?? fauxAssistantMessage("(the script has nothing more to say)");
      return typeof next === "function" ? next(ctx, options, state, model) : next;
    };
  faux.setResponses(Array.from({ length: 60 }, step));
}

const stageOf = (e: WorkerEvent): string =>
  typeof e.body["stage"] === "string" ? e.body["stage"] : "";

const say = (text: string): Step => fauxAssistantMessage(text);
const bash = (command: string): Step =>
  fauxAssistantMessage([fauxToolCall("bash", { command })], { stopReason: "toolUse" });
const tool = (name: string, args: Parameters<typeof fauxToolCall>[1] = {}): Step =>
  fauxAssistantMessage([fauxToolCall(name, args)], { stopReason: "toolUse" });

let world: World;
let daemon: FakeDaemon;
let faux: FauxProviderHandle;
let hosts: PiHost[];
let hostOptions: PiHostOptions[];
let ctr = 0;
/** The capability fds the daemon would have handed workers, closed after each test. */
let capFds: number[];

beforeEach(async () => {
  world = buildWorld();
  daemon = new FakeDaemon();
  await daemon.start();
  faux = fauxProvider();
  hosts = [];
  hostOptions = [];
  ctr = 0;
  capFds = [];
});
afterEach(async () => {
  for (const fd of capFds) closeSync(fd);
  for (const h of hosts) h.dispose();
  await daemon.stop();
  rmSync(world.dir, { recursive: true, force: true });
});

/** The worker's host over the faux provider. What decides the worker's model
 * stays the worker's to give: the borrowed login, the route's inputs, and the
 * environment pi reads keys from (the worker's own, which holds none here). */
async function fauxHost(o: PiHostOptions): Promise<PiHost> {
  const host = await PiHost.create({
    agentDir: o.agentDir,
    ...(o.credentials ? { credentials: o.credentials } : {}),
    ...(o.route ? { route: o.route } : {}),
    ...(o.authEnv ? { authEnv: o.authEnv } : {}),
    settings: {
      compaction: { enabled: false, keepRecentTokens: 300 },
      retry: { enabled: false },
    },
    configureModels: (r) => {
      r.registerNativeProvider(faux.provider);
    },
  });
  hosts.push(host);
  return host;
}

function deps(id: string, over: Partial<WorkerDeps> = {}): WorkerDeps {
  // The capability as the daemon hands it over: an open, unnamed 0600 file. This
  // process stands in for the worker, so the fd is its own.
  const fd = createCapabilityFd(runDirOf(world.dir), daemon.caps.get(id)!);
  capFds.push(fd);
  return {
    env: {
      PATH: process.env["PATH"],
      ...ipcEnv({ socketPath: daemon.sock, commandId: id, generation: 1, capFdIndex: fd }),
    },
    connect: () => daemon.connect(id),
    makeHost: async (o) => {
      hostOptions.push(o);
      return fauxHost(o);
    },
    // Memory off: these cases are not about a server.
    openViking: (c) => ({ ...c, config: { ...c.config, enabled: false } }),
    ...over,
  };
}

/** Register a command and run the worker for it. */
async function round(
  order: string,
  script: Script,
  over: Partial<WorkerSpec> = {},
  id = `cmd-${++ctr}`,
  extra: Partial<WorkerDeps> = {},
): Promise<{ code: number; id: string; spec: WorkerSpec }> {
  dispatching(faux, script);
  const spec = world.spec(id, order, over);
  daemon.command(spec);
  const code = await work(id, extra);
  return { code, id, spec };
}

/** Run the worker for a registered command, then let the fake daemon read what it sent last. */
async function work(id: string, over: Partial<WorkerDeps> = {}): Promise<number> {
  const code = await runBotWorker({ command: id, mode: "round" }, deps(id, over));
  await settle();
  return code;
}

/** The worker's last events are on the wire when it returns; the fake daemon reads them a tick later. */
const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 40));

const script = (main: Step[], rest: Partial<Script> = {}): Script => ({
  main,
  lens: {},
  summary: [say("summary of the conversation so far")],
  ...rest,
});

const jsonl = (): string[] => readdirSync(world.sessionDir).filter((f) => f.endsWith(".jsonl"));
const header = (file: string): { id: string; type: string } =>
  JSON.parse(readFileSync(file, "utf8").split("\n", 1)[0]!) as never;

describe("the command line", () => {
  it("takes --command and --mode, and nothing else", () => {
    expect(parseWorkerArgs(["--command", "c1", "--mode", "round"])).toEqual({
      command: "c1",
      mode: "round",
    });
    expect(parseWorkerArgs(["--mode", "answer", "--command", "c2"])).toEqual({
      command: "c2",
      mode: "answer",
    });
    for (const bad of [
      [],
      ["--command", "c1"],
      ["--mode", "round"],
      ["--command", "c1", "--mode", "nope"],
      ["--command", "c1", "--mode", "round", "--extra"],
    ])
      expect(parseWorkerArgs(bad), JSON.stringify(bad)).toHaveProperty("error");
  });

  it("refuses a command id that is not the one the daemon put in env", async () => {
    const code = await runBotWorker(
      { command: "c1", mode: "round" },
      { env: { QCR_IPC_COMMAND_ID: "other" } },
    );
    expect(code).toBe(EXIT.usage);
  });
});

describe("the spec the daemon answers with", () => {
  const good = (): WorkerSpec => world.spec("c-spec", "order\n");

  it("round-trips a good spec", () => {
    const spec = good();
    expect(parseWorkerSpec(JSON.parse(JSON.stringify(spec)))).toEqual(spec);
  });

  // MUTATION: drop login_dir from parseWorkerSpec, or accept a relative one — this fails.
  it("carries the shared login's dir when the login is not in the agent dir, absolute only", () => {
    const spec = { ...good(), login_dir: "/opt/qcr/login" };
    expect(parseWorkerSpec(JSON.parse(JSON.stringify(spec))).login_dir).toBe("/opt/qcr/login");
    expect(parseWorkerSpec(JSON.parse(JSON.stringify(good()))).login_dir).toBeUndefined();
    expect(() => parseWorkerSpec({ ...good(), login_dir: "login" })).toThrow(/worker spec/);
  });

  // MUTATION: drop providers from parseWorkerSpec — this fails.
  it("carries the providers the config's pinned models name, a list of names only", () => {
    const spec = { ...good(), providers: ["openai-codex", "anthropic"] };
    expect(parseWorkerSpec(JSON.parse(JSON.stringify(spec))).providers).toEqual([
      "openai-codex",
      "anthropic",
    ]);
    expect(() => parseWorkerSpec({ ...good(), providers: "openai" })).toThrow(/worker spec/);
    expect(() => parseWorkerSpec({ ...good(), providers: [""] })).toThrow(/worker spec/);
    // A config that pins no model names none: the spec carries no list.
    expect(parseWorkerSpec(JSON.parse(JSON.stringify(good()))).providers).toBeUndefined();
  });

  // MUTATION: drop login_owner from parseWorkerSpec — the daemon's word never
  // reaches the worker, and this fails.
  it("carries whether the refresher is renewing the login: a boolean, absent when the daemon does not say", () => {
    for (const owner of [true, false])
      expect(
        parseWorkerSpec(JSON.parse(JSON.stringify({ ...good(), login_owner: owner }))).login_owner,
      ).toBe(owner);
    expect(parseWorkerSpec(JSON.parse(JSON.stringify(good()))).login_owner).toBeUndefined();
    for (const owner of ["true", 1, null])
      expect(() => parseWorkerSpec({ ...good(), login_owner: owner }), String(owner)).toThrow(
        /`login_owner` must be a boolean/,
      );
  });

  // MUTATION: drop login_unrenewed from parseWorkerSpec — the providers the
  // refresher leaves alone never reach the worker, and this fails.
  it("carries the providers the refresher leaves alone: a list of names, absent when there are none", () => {
    const spec = parseWorkerSpec(
      JSON.parse(JSON.stringify({ ...good(), login_owner: true, login_unrenewed: ["prov-x"] })),
    );
    expect(spec.login_unrenewed).toEqual(["prov-x"]);
    expect(parseWorkerSpec(JSON.parse(JSON.stringify(good()))).login_unrenewed).toBeUndefined();
    for (const bad of ["prov-x", [""], [1], null])
      expect(
        () => parseWorkerSpec({ ...good(), login_unrenewed: bad }),
        JSON.stringify(bad),
      ).toThrow(/`login_unrenewed` must be a list of provider names/);
  });

  // A config that pins no model hands the worker a spec with no model part.
  // MUTATION: read `model` with str() again in parseWorkerSpec (a non-empty
  // string) — the unpinned spec is `bad_request`, and this fails.
  it("accepts a model spec that names no model, and still refuses one that is no string", () => {
    for (const model of ["", ":high", "prov/model-a", "prov/model-a:low"])
      expect(parseWorkerSpec(JSON.parse(JSON.stringify({ ...good(), model }))).model).toBe(model);
    for (const model of [undefined, null, 7, ["prov/model-a"]]) {
      const spec = JSON.parse(JSON.stringify(good())) as Record<string, unknown>;
      if (model === undefined) delete spec["model"];
      else spec["model"] = model;
      expect(() => parseWorkerSpec(spec), JSON.stringify(model)).toThrow(
        /`model` must be a string/,
      );
    }
  });

  it("refuses what it cannot trust", () => {
    const broken: Array<[string, (s: Record<string, unknown>) => void]> = [
      ["a session that is not pr-<pr>", (s) => (s["session"] = "pr-8")],
      ["a payload sha that is not a sha256", (s) => (s["payload_sha256"] = "abc")],
      ["a relative path", (s) => (s["cwd"] = "wt/pr-7")],
      ["a non-string env value", (s) => (s["env"] = { A: 1 })],
      ["no wall-clock cap", (s) => (s["wall_clock_ms"] = 0)],
      ["an unknown mode", (s) => (s["mode"] = "debug")],
      ["a negative cap", (s) => (s["cap_usd"] = -1)],
    ];
    for (const [what, mutate] of broken) {
      const spec = JSON.parse(JSON.stringify(good())) as Record<string, unknown>;
      mutate(spec);
      expect(() => parseWorkerSpec(spec), what).toThrow(/worker spec/);
    }
    expect(() => parseWorkerSpec(null)).toThrow(/worker spec/);
  });
});

describe("a round at birth", () => {
  it("opens a session, runs the order, reports each step and exits 0", async () => {
    world.stageVerdict(1);
    const root = world.root;
    const { code, id, spec } = await round(
      "ROUND ORDER for PR 7\n",
      script([
        bash(`scripts/commit-verdict.sh pr-7-round-1.json`),
        bash(`scripts/post-review.sh 7 COMMENT ${world.dir}/body.md`),
        say("round done"),
      ]),
    );
    expect(code).toBe(EXIT.ok);
    // The daemon heard the round in order.
    const kinds = daemon.kinds();
    for (const [a, b] of [
      ["ready", "accepted"],
      ["accepted", "verdict_written"],
      ["verdict_written", "posted"],
      ["posted", "compacted"],
      ["compacted", "done"],
    ] as const)
      expect(kinds.indexOf(a), `${a} before ${b}`).toBeLessThan(kinds.indexOf(b));
    expect(kinds).not.toContain("failed");
    expect(daemon.of("ready")[0]!.body).toMatchObject({ resumed: false, continued: false });
    expect(daemon.of("posted")[0]!.body).toEqual({ script: "post-review.sh" });
    expect(daemon.of("done")[0]!.body).toMatchObject({
      verdict_written: true,
      posted: 1,
      resumed: false,
      wakes_delivered: 0,
    });
    expect(daemon.of("usage").length).toBeGreaterThan(0);
    // The verdict is published, whole.
    expect(existsSync(join(root, "verdict", "pr-7-round-1.json"))).toBe(true);
    // The session is born under the PR's session dir, its id is the JSONL's.
    const files = jsonl();
    expect(files).toHaveLength(1);
    const file = join(world.sessionDir, files[0]!);
    expect(header(file).id).toBe(daemon.of("ready")[0]!.body["session_id"]);
    // The order went in whole, then the engine section, then the command's marker.
    const text = readFileSync(file, "utf8");
    const marker = sessionCommandMarker(id, spec.payload_sha256);
    expect(text).toContain("ROUND ORDER for PR 7");
    expect(text).toContain("ENGINE LENS ROUTE");
    expect(text.indexOf("ROUND ORDER")).toBeLessThan(text.indexOf("ENGINE LENS ROUTE"));
    expect(text.split(marker).length - 1).toBeGreaterThanOrEqual(1);
    expect(jsonlHasMarker(file, marker)).toBe(true);
  });

  // A read of the script names it and succeeds; the script says it published
  // a verdict only when it did.
  // MUTATION: report verdict_written for any successful command that names
  // commit-verdict.sh (drop the published-line test in RoundWatch) — the read
  // below reports a verdict nobody wrote, and this fails.
  it("a command that only reads the verdict script writes no verdict, and none is reported", async () => {
    const { code } = await round(
      "ROUND ORDER for PR 7\n",
      // its last lines: the move, and the `echo` of the published line
      script([bash("tail -n 2 scripts/commit-verdict.sh"), say("round done")]),
    );
    expect(code).toBe(EXIT.ok);
    // the read ran: its output is the script's own text
    const file = join(world.sessionDir, jsonl()[0]!);
    expect(readFileSync(file, "utf8")).toContain('echo \\"commit-verdict: published verdict/$NAME');
    expect(daemon.kinds()).not.toContain("verdict_written");
    expect(daemon.of("done")[0]!.body).toMatchObject({ verdict_written: false });
    expect(existsSync(join(world.root, "verdict", "pr-7-round-1.json"))).toBe(false);
  });

  // A read of a post script names it and succeeds; the post client says the
  // daemon took a post only when one ran.
  // MUTATION: report posted for any successful command that names a post
  // script (drop the postLanded test in RoundWatch) — the reads below
  // report posts nobody made, and this fails.
  it("a command that only reads a post script posts nothing, and none is reported", async () => {
    const { code } = await round(
      "ROUND ORDER for PR 7\n",
      script([
        bash("cat scripts/post-review.sh"),
        bash("tail -n 1 scripts/approve-pr.sh scripts/reply-thread.sh"),
        say("round done"),
      ]),
    );
    expect(code).toBe(EXIT.ok);
    // the reads ran: their output is the scripts' own text
    const file = join(world.sessionDir, jsonl()[0]!);
    expect(readFileSync(file, "utf8")).toContain("dist/src/ipc/postshim.js");
    expect(daemon.kinds()).not.toContain("posted");
    expect(daemon.of("done")[0]!.body).toMatchObject({ posted: 0 });
    // and the client was never run
    expect(world.posts()).toEqual([]);
  });

  // The client's last line for a post the daemon only recorded in dry-run is
  // not the hand-over line (src/ipc/postshim.ts; post-shim.test.ts pins it).
  // MUTATION: count a post on any `<script>: ` last line in postLanded — the
  // dry-run record below is reported as a post, and this fails.
  it("a post the daemon only recorded in dry-run is no post, and none is reported", async () => {
    const { code, spec } = await round(
      "ROUND ORDER for PR 7\n",
      script([bash(`scripts/post-review.sh 7 COMMENT ${world.dir}/body.md`), say("round done")]),
      { env: { ...world.spec("probe", "x").env, QCR_TEST_POST_STATUS: "dryrun" } },
    );
    expect(code).toBe(EXIT.ok);
    expect(spec.env["QCR_TEST_POST_STATUS"]).toBe("dryrun");
    // the client ran and the daemon had it: in dry-run
    expect(world.posts()).toHaveLength(1);
    expect(daemon.kinds()).not.toContain("posted");
    expect(daemon.of("done")[0]!.body).toMatchObject({ posted: 0 });
  });

  // A post the daemon took over but has not landed (deferred, in flight, or
  // a receipt already recorded) ends with the hand-over line, not the one the
  // client prints for a post that reached GitHub (protocol.ts POST_LANDED).
  // MUTATION: count a post on POST_HANDED_OVER too in RoundWatch — the
  // hand-over below is reported as a post, and this fails.
  it("a post the daemon only took over is no landed post, and none is reported", async () => {
    const { code, spec } = await round(
      "ROUND ORDER for PR 7\n",
      script([bash(`scripts/post-review.sh 7 COMMENT ${world.dir}/body.md`), say("round done")]),
      { env: { ...world.spec("probe", "x").env, QCR_TEST_POST_STATUS: "handed" } },
    );
    expect(code).toBe(EXIT.ok);
    expect(spec.env["QCR_TEST_POST_STATUS"]).toBe("handed");
    expect(world.posts()).toHaveLength(1);
    expect(daemon.kinds()).not.toContain("posted");
    expect(daemon.of("done")[0]!.body).toMatchObject({ posted: 0 });
  });

  it("hands the model's bash the post shims' IPC names, and nothing of a GitHub token", async () => {
    const { code } = await round(
      "ORDER\n",
      script([
        bash(`scripts/post-review.sh 7 COMMENT ${world.dir}/body.md`),
        bash("env"),
        say("ok"),
      ]),
    );
    expect(code).toBe(EXIT.ok);
    // The script handed over to the (stub) client. The client saw the IPC names
    // and the round's identity in env, and read the command's capability from the
    // inherited fd (pread, as the real client does): the secret is in no env.
    expect(world.posts()).toEqual([
      {
        argv: ["review", "7", "COMMENT", `${world.dir}/body.md`],
        ipc: [
          "QCR_IPC_CAP_FD",
          "QCR_IPC_COMMAND_ID",
          "QCR_IPC_GENERATION",
          "QCR_IPC_SOCKET",
        ].sort(),
        round: "1",
        cap: daemon.caps.get("cmd-1"),
      },
    ]);
    const events = readFileSync(world.spec("x", "x").events_file.replace("/x.", "/cmd-1."), "utf8");
    expect(events).toContain("QCR_IPC_SOCKET=");
    expect(events).not.toMatch(/GH_TOKEN|GITHUB_TOKEN/);
  });

  it("sends the heartbeat while it works", async () => {
    const slow: Step = async () => {
      await new Promise((r) => setTimeout(r, 400));
      return fauxAssistantMessage("late");
    };
    const { code } = await round("ORDER\n", script([slow]), { heartbeat_ms: 60 });
    expect(code).toBe(EXIT.ok);
    expect(daemon.progress("heartbeat").length).toBeGreaterThanOrEqual(2);
  });
});

describe("resume under the same id", () => {
  it("a second round appends to the SAME JSONL, under the id in its header", async () => {
    const first = await round("ORDER ONE\n", script([say("one done")]));
    expect(first.code).toBe(EXIT.ok);
    const file = newestSessionFile(world.sessionDir)!;
    const id = header(file).id;
    const before = readFileSync(file, "utf8").split("\n").length;

    daemon.events.length = 0;
    const second = await round("ORDER TWO\n", script([say("two done")]));
    expect(second.code).toBe(EXIT.ok);

    expect(jsonl()).toHaveLength(1);
    expect(newestSessionFile(world.sessionDir)).toBe(file);
    expect(header(file).id).toBe(id);
    const ready = daemon.of("ready")[0]!.body;
    expect(ready).toMatchObject({ resumed: true, continued: false, session_id: id });
    expect(ready["session_file"]).toBe(file);
    const text = readFileSync(file, "utf8");
    expect(text).toContain("ORDER ONE");
    expect(text).toContain("ORDER TWO");
    expect(text.split("\n").length).toBeGreaterThan(before);
  });
});

describe("the planned wave and the lens JSONLs", () => {
  it("starts the wave before the first prompt, joins it through lens_wave, and keeps each pass's JSONL", async () => {
    faux = pricedFaux(() => 0.25);
    const tasks = writeTasks(world, 1, ["pass-a", "pass-b"]);
    const { code } = await round(
      "ORDER\n",
      script([tool("lens_wave"), say("wave collected")], {
        lens: {
          // pass-a looks at its environment: a lens never gets the IPC names.
          "pass-a": [bash("env"), say("a: nothing found")],
          "pass-b": [say("b: nothing found")],
        },
      }),
      { planned_wave: true },
    );
    expect(code).toBe(EXIT.ok);
    expect(daemon.progress("wave_started")[0]!.body["rows"]).toBe(2);
    // The engine started it before the order went in.
    const kinds = daemon.events.map((e) => `${e.kind}:${stageOf(e)}`);
    expect(kinds.indexOf("progress:wave_started")).toBeLessThan(
      kinds.indexOf("progress:round_order_sent"),
    );
    // The order names the rows the engine started.
    const file = join(world.sessionDir, jsonl()[0]!);
    const text = readFileSync(file, "utf8");
    expect(text).toContain(`from the task files in ${tasks}`);
    expect(text).toContain("pass-a, pass-b");
    // Both passes took a permit from the daemon's broker and gave it back.
    expect(daemon.permitAsks).toHaveLength(2);
    expect(daemon.permits.status()).toMatchObject({ in_use: 0, queued: 0 });
    // Both passes ran once, their JSONLs beside the round's lens ledger.
    const kept = readdirSync(join(world.lensDir, "lens-sessions"));
    expect(kept).toHaveLength(2);
    for (const dir of kept) {
      const files = readdirSync(join(world.lensDir, "lens-sessions", dir));
      expect(files.some((f) => f.endsWith(".jsonl"))).toBe(true);
    }
    expect(existsSync(join(world.lensDir, "lens-ledger.jsonl"))).toBe(true);
    const lensText = kept
      .flatMap((d) =>
        readdirSync(join(world.lensDir, "lens-sessions", d)).map((f) =>
          readFileSync(join(world.lensDir, "lens-sessions", d, f), "utf8"),
        ),
      )
      .join("\n");
    expect(lensText).toContain("QCR_SESSION_NAME=pr-7");
    expect(lensText).not.toContain("QCR_IPC_");
    // The round's spend is totalled for the daemon, 0.25 a message: the main
    // session's two messages and the passes' three, each run counted once.
    expect(daemon.of("done")[0]!.body["lens_usd"]).toBeCloseTo(0.75);
    expect(daemon.of("done")[0]!.body["total_usd"]).toBeCloseTo(1.25);
    expect(daemon.of("usage").at(-1)!.body["total_usd"]).toBeCloseTo(1.25);
  });

  it("reports the very figure the daemon's transcript measurement reads off the same JSONL", async () => {
    faux = pricedFaux(() => 0.25);
    writeTasks(world, 1, ["pass-a", "pass-b"]);
    const { code } = await round(
      "ORDER\n",
      script([tool("lens_wave"), say("wave collected")], {
        lens: { "pass-a": [say("a")], "pass-b": [say("b")] },
      }),
      { planned_wave: true },
    );
    expect(code).toBe(EXIT.ok);
    const measured = await new TranscriptIndex().measure({
      sessionDir: world.sessionDir,
      startedAt: "2000-01-01T00:00:00.000Z",
      finishedAt: "2100-01-01T00:00:00.000Z",
    });
    expect(measured.usage?.cost_usd).toBeCloseTo(1.0, 9); // main: 2 messages, the passes: 1 each
    const reported = daemon.of("done")[0]!.body["total_usd"] as number;
    expect(reported).toBeCloseTo(measured.usage!.cost_usd!, 9);
  });

  it("logs each pass to the round's lens-<id>.jsonl, which the board's viewer steps onto", async () => {
    // 6b9f94a0543c: the viewer lists a round's lens logs, so the worker writes them.
    faux = pricedFaux(() => 0.25);
    writeTasks(world, 1, ["pass-a", "pass-b"]);
    const { code } = await round(
      "ORDER\n",
      script([tool("lens_wave"), say("wave collected")], {
        lens: { "pass-a": [say("a: nothing found")], "pass-b": [say("b: nothing found")] },
      }),
      { planned_wave: true },
    );
    expect(code).toBe(EXIT.ok);
    const dir = liveRoundDir(world.root, SESSION, 1);
    // MUTATION: drop `live` from the worker's lens runner config — no lens log, red
    const logs = readdirSync(dir).filter((f) => /^lens-.+\.jsonl$/.test(f));
    expect(logs).toHaveLength(2);
    // Each is the log of a run the main log's lens results name, under the PR's key.
    const named = readLiveEvents(join(dir, LIVE_MAIN_FILE)).events.flatMap((e) =>
      e.type === "tool_update" || e.type === "tool_end" ? e.results.flatMap((r) => r.id ?? []) : [],
    );
    for (const f of logs) {
      const head = readLiveEvents(join(dir, f)).events[0];
      expect(head).toMatchObject({ type: "session_start", stream: "lens", key: SESSION, round: 1 });
      expect(named).toContain(head?.type === "session_start" ? head.lens_id : undefined);
    }
    // The board's transcript viewer, over the same state dir, shows both passes.
    const viewer = new TranscriptViewer(TUI_DEFAULTS, stateDirRunner(world.root).ssh, () => {}, 0);
    viewer.setViewport({ cols: 120, rows: 40 });
    await viewer.refresh(7);
    expect(viewer.view(7)!.viewer).toMatchObject({ round: 1, streams: 3 });
    const said: string[] = [];
    for (const _ of logs) {
      viewer.stepStream(7, 1);
      await viewer.refresh(7);
      said.push(...viewer.view(7)!.lines.map((l) => stripAnsi(l)));
    }
    expect(said.join("\n")).toContain("a: nothing found");
    expect(said.join("\n")).toContain("b: nothing found");
  });

  it("without the planned wave the order tells the session to launch it itself", async () => {
    writeTasks(world, 1, ["pass-a"]);
    const { code } = await round("ORDER\n", script([say("ok")]), { planned_wave: false });
    expect(code).toBe(EXIT.ok);
    expect(daemon.progress("wave_started")).toEqual([]);
    const text = readFileSync(join(world.sessionDir, jsonl()[0]!), "utf8");
    expect(text).toContain("Launch the planned discovery rows with ONE");
    expect(readdirSync(world.root)).not.toContain("lens-sessions");
  });
});

describe("held wakes", () => {
  it("are delivered after the round and before the exit, in order, each acked", async () => {
    daemon.wakes.push(
      [
        { id: "w1", message: "AUTHOR REPLY one\n" },
        { id: "w2", message: "AUTHOR REPLY two\n" },
      ],
      [{ id: "w3", message: "CI RECHECK three\n" }],
    );
    const { code } = await round(
      "ORDER\n",
      script([say("round done"), say("answered one"), say("answered two"), say("answered three")]),
    );
    expect(code).toBe(EXIT.ok);
    expect(daemon.acked).toEqual(["w1", "w2", "w3"]);
    // take, ack, ack, take, ack, take (empty): the last answer ends the loop.
    expect(daemon.requests.map((r) => r.op)).toEqual([
      "worker.spec",
      "wakes.take",
      "wakes.ack",
      "wakes.ack",
      "wakes.take",
      "wakes.ack",
      "wakes.take",
    ]);
    const text = readFileSync(join(world.sessionDir, jsonl()[0]!), "utf8");
    const at = (s: string): number => text.indexOf(s);
    expect(at("ORDER")).toBeLessThan(at("AUTHOR REPLY one"));
    expect(at("AUTHOR REPLY one")).toBeLessThan(at("AUTHOR REPLY two"));
    expect(at("AUTHOR REPLY two")).toBeLessThan(at("CI RECHECK three"));
    expect(text).toContain(wakeMarker("w2"));
    expect(daemon.progress("wakes_delivered").at(-1)!.body["delivered"]).toBe(3);
    // Delivered before the compaction and the exit.
    const kinds = daemon.events.map((e) => `${e.kind}:${stageOf(e)}`);
    expect(kinds.lastIndexOf("progress:wakes_delivered")).toBeLessThan(kinds.indexOf("compacted:"));
    expect(daemon.of("done")[0]!.body["wakes_delivered"]).toBe(3);
  });

  it("a batch an earlier worker delivered and died before acking is acked, not sent twice", async () => {
    const first = await round("ORDER ONE\n", script([say("one"), say("seen")]), {}, "cmd-a");
    expect(first.code).toBe(EXIT.ok);
    // Round one delivered w1 (its marker is in the JSONL) and died before the ack.
    daemon.wakes.push([{ id: "w1", message: "AUTHOR REPLY one\n" }]);
    const firstRun = await round(
      "ORDER TWO\n",
      script([say("two"), say("seen the reply")]),
      {},
      "cmd-b",
    );
    expect(firstRun.code).toBe(EXIT.ok);
    expect(daemon.acked).toEqual(["w1"]);
    daemon.acked.length = 0;
    daemon.wakes.push([{ id: "w1", message: "AUTHOR REPLY one\n" }]);
    const taken = readFileSync(join(world.sessionDir, jsonl()[0]!), "utf8").split(
      wakeMarker("w1"),
    ).length;
    const again = await round("ORDER THREE\n", script([say("three")]), {}, "cmd-c");
    expect(again.code).toBe(EXIT.ok);
    expect(daemon.acked).toEqual(["w1"]);
    const after = readFileSync(join(world.sessionDir, jsonl()[0]!), "utf8").split(
      wakeMarker("w1"),
    ).length;
    expect(after).toBe(taken);
  });

  // MUTATION: ack a batch whose marker is in the JSONL without checking
  // jsonlAnswered (the old `if (!hasMarker) deliver; ack`) — the reply the dead
  // worker never finished is acked unanswered, and this fails.
  it("a batch an earlier worker delivered and died before the reply was finished is continued, then acked", async () => {
    // Round one takes w1 and the daemon goes away while the model answers it.
    daemon.wakes.push([{ id: "w1", message: "AUTHOR REPLY one\n" }]);
    const dies: Step = async () => {
      await daemon.stop();
      await new Promise((r) => setTimeout(r, 200));
      return fauxAssistantMessage("never read");
    };
    const first = await round("ORDER ONE\n", script([say("one"), dies]), {}, "cmd-a");
    expect(first.code).toBe(EXIT.lost);
    expect(daemon.acked).toEqual([]);
    const file = newestSessionFile(world.sessionDir)!;
    expect(jsonlHasMarker(file, wakeMarker("w1"))).toBe(true);
    expect(jsonlAnswered(file, wakeMarker("w1"))).toBe(false);

    // The next worker is handed w1 again: it is not sent twice, it is finished.
    await daemon.start();
    daemon.wakes.push([{ id: "w1", message: "AUTHOR REPLY one\n" }]);
    const again = await round(
      "ORDER TWO\n",
      script([say("two"), say("the reply to the author, finished")]),
      {},
      "cmd-b",
    );
    expect(again.code).toBe(EXIT.ok);
    expect(daemon.acked).toEqual(["w1"]);
    const text = readFileSync(file, "utf8");
    expect(text.split("AUTHOR REPLY one").length - 1).toBe(1);
    const at = (needle: string): number => text.indexOf(needle);
    const told = wakeContinuationText(wakeMarker("w1")).split("\n")[0]!;
    expect(at("ORDER TWO")).toBeLessThan(at(told));
    expect(at(told)).toBeLessThan(at("the reply to the author, finished"));
    expect(jsonlAnswered(file, wakeMarker("w1"))).toBe(true);
  });

  it("a reply is finished only by an assistant message that ends the turn, before any other message", () => {
    const mark = wakeMarker("w9");
    const user = (text: string) => ({ role: "user", content: [{ type: "text", text }] });
    const said = (stopReason: string) => ({
      role: "assistant",
      content: [{ type: "text", text: "x" }],
      stopReason,
    });
    const file = join(world.dir, "answered.jsonl");
    const write = (...messages: object[]): string => {
      writeFileSync(
        file,
        [{ type: "session", id: "s" }, ...messages.map((message) => ({ type: "message", message }))]
          .map((e) => JSON.stringify(e))
          .join("\n") + "\n",
      );
      return file;
    };
    // tool calls on the way, then a closing answer
    expect(jsonlAnswered(write(user(`hi ${mark}`), said("toolUse"), said("stop")), mark)).toBe(
      true,
    );
    // received, and the turn ended in an error or an abort, or not at all
    expect(jsonlAnswered(write(user(`hi ${mark}`), said("error")), mark)).toBe(false);
    expect(jsonlAnswered(write(user(`hi ${mark}`), said("aborted")), mark)).toBe(false);
    expect(jsonlAnswered(write(user(`hi ${mark}`), said("toolUse")), mark)).toBe(false);
    // the next message's answer is not this one's
    expect(jsonlAnswered(write(user(`hi ${mark}`), user("ORDER"), said("stop")), mark)).toBe(false);
    // a later continuation under the same mark is what counts
    expect(
      jsonlAnswered(write(user(`hi ${mark}`), said("stop"), user(`finish ${mark}`)), mark),
    ).toBe(false);
    // an answered message stays answered past later turns
    expect(
      jsonlAnswered(write(user(`hi ${mark}`), said("stop"), user("ORDER"), said("stop")), mark),
    ).toBe(true);
    expect(jsonlAnswered(write(user("no mark"), said("stop")), mark)).toBe(false);
    expect(jsonlAnswered(join(world.dir, "missing.jsonl"), mark)).toBe(false);
  });

  it("a daemon that drops while wakes.take is in flight is a lost daemon, not a failed turn", async () => {
    daemon.onTake = async () => {
      // stop() hangs up every connection before it returns, so the reply that follows
      // this handler goes nowhere: the worker's take fails with the daemon gone
      await daemon.stop();
    };
    const { code } = await round("ORDER\n", script([say("round done")]));
    expect(code).toBe(EXIT.lost);
  });

  it("a daemon that does not know wakes.take holds none", async () => {
    // The ops are the daemon's; an older one answers unknown_op.
    daemon.forget("wakes.take");
    const { code } = await round("ORDER\n", script([say("ok")]));
    expect(code).toBe(EXIT.ok);
    expect(daemon.acked).toEqual([]);
  });
});

describe("a wake outside a round", () => {
  // MUTATION: append engineLensSection to a command with no round (drop the
  // `round_no === null` branch in runBotWorker) — the wake is told to launch the
  // planned rows of round 0's task directory, and this fails.
  it("is sent as the message alone: no lens section and no wave for a round that does not exist", async () => {
    expect((await round("ORDER ONE\n", script([say("one")]), {}, "cmd-r1")).code).toBe(EXIT.ok);
    // Even a task directory where round 0's would be starts nothing.
    writeTasks(world, 0, ["pass-a"]);
    const { code, id, spec } = await round(
      "AUTHOR REPLY on the lock order\n",
      script([say("answered the author")]),
      { round_no: null, planned_wave: true },
      "cmd-w",
    );
    expect(code).toBe(EXIT.ok);
    expect(daemon.progress("wave_started")).toEqual([]);
    const text = readFileSync(newestSessionFile(world.sessionDir)!, "utf8");
    const wake = text.slice(text.indexOf("AUTHOR REPLY on the lock order"));
    expect(wake).not.toContain("ENGINE LENS ROUTE");
    expect(wake).not.toContain("lens_wave");
    expect(wake).not.toContain("round-0-passes");
    expect(wake).toContain(sessionCommandMarker(id, spec.payload_sha256));
    expect(wake).toContain("answered the author");
  });

  // MUTATION: continue a command with no round with continuationText — the wake
  // is told a round order stopped and to relaunch its lenses, and this fails.
  it("a wake whose worker died is continued as a wake, never as a round", async () => {
    expect((await round("ORDER ONE\n", script([say("one")]), {}, "cmd-r1")).code).toBe(EXIT.ok);
    const dies: Step = async () => {
      await daemon.stop();
      await new Promise((r) => setTimeout(r, 200));
      return fauxAssistantMessage("never read");
    };
    const first = await round(
      "AUTHOR REPLY on the lock order\n",
      script([dies]),
      { round_no: null },
      "cmd-w",
    );
    expect(first.code).toBe(EXIT.lost);
    await daemon.start();
    daemon.events.length = 0;
    daemon.command(first.spec);
    dispatching(faux, script([say("answered the author")]));
    expect(await work("cmd-w")).toBe(EXIT.ok);
    expect(daemon.of("ready")[0]!.body).toMatchObject({ resumed: true, continued: true });
    const text = readFileSync(newestSessionFile(world.sessionDir)!, "utf8");
    const marker = sessionCommandMarker("cmd-w", first.spec.payload_sha256);
    expect(text).toContain(wakeContinuationText(marker).split("\n")[0]!);
    expect(text).not.toContain(continuationText(marker).split("\n")[0]!);
    expect(text.split("AUTHOR REPLY on the lock order").length - 1).toBe(1);
  });
});

describe("compaction through ledger-pin", () => {
  it("pi's compact() fires session_before_compact: the ledger is pinned and persisted", async () => {
    const ledger = "LEDGER PR #7 @ aaaaaaa\n- [ ] src/a.ts:2 off-by-one\n";
    // History long enough for pi to have something to summarise and a tail to keep.
    const filler = "word ".repeat(400);
    const { code } = await round(
      `ORDER ${filler}\n`,
      script([bash("echo reading"), say(`ROUND DONE ${filler}\n\n${ledger}`)]),
    );
    expect(code).toBe(EXIT.ok);
    expect(daemon.of("compacted")).toHaveLength(1);
    expect(daemon.of("compacted")[0]!.body).toMatchObject({ status: "compacted" });
    const text = readFileSync(join(world.sessionDir, jsonl()[0]!), "utf8");
    // ledger-pin's own entry, written from session_before_compact...
    expect(text).toContain('"customType":"qcr-review-ledger"');
    // ...and the compaction it pinned the ledger into.
    const compaction = text
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l) as { type: string; summary?: string })
      .find((e) => e.type === "compaction");
    expect(compaction?.summary).toContain("qcr:ledger-pin");
    expect(compaction?.summary).toContain("off-by-one");
    // The mirror ledger-pin keeps at QCR_LEDGER_FILE.
    expect(readFileSync(join(world.root, "state", "ledgers", "pr-7.md"), "utf8")).toContain(
      "off-by-one",
    );
  });

  // MUTATION: drop the `compaction_start` report from the worker's session
  // listener (src/botworker.ts) — the daemon is never told pi compacts, and a
  // compaction before `agent_start` reads as a command never accepted.
  it("tells the daemon when pi's compaction starts and when it ends", async () => {
    const filler = "word ".repeat(400);
    const { code } = await round(
      `ORDER ${filler}\n`,
      script([bash("echo reading"), say(`ROUND DONE ${filler}`)]),
    );
    expect(code).toBe(EXIT.ok);
    const kinds = daemon.events.map((e) => `${e.kind}:${stageOf(e)}`);
    const running = kinds.indexOf("progress:compaction_running");
    expect(running).toBeGreaterThan(-1);
    expect(kinds.indexOf("progress:compaction_ended")).toBeGreaterThan(running);
    expect(kinds.indexOf("compacted:")).toBeGreaterThan(running);
  });

  // The summary is a paid request like a turn: the round's price is every
  // call it made, the summary's included.
  // MUTATION: drop the compaction_end case from EventCostMeter.add — the
  // summary's call is missing from total_usd, and this fails.
  it("what the summary cost is in the round's total_usd", async () => {
    faux = pricedFaux(() => 0.25);
    const filler = "word ".repeat(400);
    const ledger = "LEDGER PR #7 @ aaaaaaa\n- [ ] src/a.ts:2 off-by-one\n";
    const { code } = await round(
      `ORDER ${filler}\n`,
      script([bash("echo reading"), say(`ROUND DONE ${filler}\n\n${ledger}`)]),
    );
    expect(code).toBe(EXIT.ok);
    expect(daemon.of("compacted")[0]!.body).toMatchObject({ status: "compacted" });
    // Two answers of the main session, and at least one summary call.
    const calls = faux.state.callCount;
    expect(calls).toBeGreaterThan(2);
    expect(daemon.of("done")[0]!.body["total_usd"]).toBeCloseTo(0.25 * calls, 9);
    // The daemon's transcript measurement reads the same figure off the JSONL,
    // where pi records the summary's usage on the compaction entry.
    // MUTATION: drop the compaction entry from usage.ts assistantUsage — the
    // measurement misses the summary, and this fails.
    const measured = await new TranscriptIndex().measure({
      sessionDir: world.sessionDir,
      startedAt: "2000-01-01T00:00:00.000Z",
      finishedAt: "2100-01-01T00:00:00.000Z",
    });
    expect(measured.usage?.cost_usd).toBeCloseTo(0.25 * calls, 9);
  });

  it("is skipped when the spec says so", async () => {
    const { code } = await round("ORDER\n", script([say("ok")]), { compact: false });
    expect(code).toBe(EXIT.ok);
    expect(daemon.of("compacted")).toEqual([]);
    expect(daemon.of("done")[0]!.body["compacted"]).toBe("skipped");
  });
});

describe("a worker that died mid-round", () => {
  it("a fresh worker resumes the JSONL and continues: the order is not sent again, nothing is posted twice", async () => {
    // Worker one posts, then the daemon goes away while the model is still working.
    const dies: Step = async () => {
      await daemon.stop();
      await new Promise((r) => setTimeout(r, 200));
      return fauxAssistantMessage("never read");
    };
    const id = "cmd-crash";
    const first = await round(
      "ROUND ORDER\n",
      script([bash(`scripts/post-review.sh 7 COMMENT ${world.dir}/body.md`), dies]),
      {},
      id,
    );
    expect(first.code).toBe(EXIT.lost);
    expect(world.posts()).toHaveLength(1);
    const file = newestSessionFile(world.sessionDir)!;
    const marker = sessionCommandMarker(id, first.spec.payload_sha256);
    expect(jsonlHasMarker(file, marker)).toBe(true);

    // The daemon is back and requeues the same command.
    await daemon.start();
    daemon.events.length = 0;
    daemon.command(first.spec);
    dispatching(faux, script([say("carried on; the review was already posted")]));
    const second = await work(id);
    expect(second.valueOf()).toBe(EXIT.ok);

    expect(daemon.of("ready")[0]!.body).toMatchObject({ resumed: true, continued: true });
    expect(daemon.of("done")[0]!.body).toMatchObject({ continued: true, posted: 0 });
    // The order is in the JSONL once; the continuation is the second worker's one message.
    const text = readFileSync(file, "utf8");
    expect(text.split("ROUND ORDER").length - 1).toBe(1);
    expect(text).toContain("stopped before the round finished");
    expect(text).toContain(continuationText(marker).split("\n")[0]!.slice(0, 40));
    // Nothing was posted by the continuation.
    expect(world.posts()).toHaveLength(1);
    expect(jsonl()).toHaveLength(1);
  });

  it("a JSONL cut off right after a tool call resumes (the orphaned call is closed, not fatal)", async () => {
    const id = "cmd-cut";
    const first = await round(
      "ROUND ORDER\n",
      script([bash("echo hello"), say("never")]),
      { compact: false },
      id,
    );
    expect(first.code).toBe(EXIT.ok);
    const file = newestSessionFile(world.sessionDir)!;
    // Keep the header, the order and the assistant message holding the tool call.
    const lines = readFileSync(file, "utf8").split("\n").filter(Boolean);
    const cut = lines.findIndex(
      (l) => l.includes('"toolResult"') || l.includes('"role":"toolResult"'),
    );
    expect(cut).toBeGreaterThan(1);
    writeFileSync(file, `${lines.slice(0, cut).join("\n")}\n`);
    daemon.events.length = 0;
    dispatching(faux, script([say("picked up")]));
    daemon.command(first.spec);
    const code = await work(id);
    expect(code).toBe(EXIT.ok);
    expect(daemon.of("ready")[0]!.body).toMatchObject({ resumed: true, continued: true });
  });
});

describe("the borrowed login", () => {
  const writeLogin = (expires: number): string => {
    const file = join(world.agentDir, "auth.json");
    writeFileSync(
      file,
      JSON.stringify({
        "openai-codex": { type: "oauth", access: "A-TOKEN", refresh: "REAL-REFRESH", expires },
      }),
    );
    return file;
  };

  it("carries the disabled refresh token, and the owner's file is never written", async () => {
    const file = writeLogin(Date.now() + 3 * 3_600_000);
    const before = readFileSync(file, "utf8");
    const { code } = await round("ORDER\n", script([say("ok")]));
    expect(code).toBe(EXIT.ok);
    expect(hostOptions).toHaveLength(1);
    const credentials = hostOptions[0]!.credentials!;
    const copy = (await credentials.read("openai-codex")) as unknown as Record<string, unknown>;
    expect(copy["refresh"]).toBe(DISABLED_REFRESH);
    expect(copy["access"]).toBe("A-TOKEN");
    // Read-only: a refresh, a login or a logout would have to write, and may not.
    await expect(credentials.modify("openai-codex", () => undefined as never)).rejects.toThrow();
    expect(readFileSync(file, "utf8")).toBe(before);
    expect(before).toContain("REAL-REFRESH");
  });

  // A login this worker cannot use to the end of its command is left out
  // before the route is chosen. With the review pinned to that provider there
  // is then no route, and the worker says so before any session exists.
  // MUTATION: borrow with `owner: true` in workerRoute whatever the spec says
  // — the short login is kept, the pinned model resolves, and this fails.
  it("refuses, before any session, a pinned provider whose login would expire inside its wall-clock cap", async () => {
    writeLogin(Date.now() + 10 * 60_000);
    const pinned = `openai-codex/${getBuiltinModels("openai-codex")[0]!.id}`;
    const { code } = await round("ORDER\n", script([say("never")]), {
      model: pinned,
      wall_clock_ms: 30 * 60_000,
    });
    expect(code).toBe(EXIT.auth);
    // The host exists (it is what resolves the route); no session does.
    expect(hostOptions).toHaveLength(1);
    expect(await hostOptions[0]!.credentials!.read("openai-codex")).toBeUndefined();
    expect(faux.state.callCount).toBe(0);
    expect(existsSync(world.sessionDir)).toBe(false);
    expect(daemon.kinds()).not.toContain("ready");
    expect(daemon.of("failed")[0]!.body).toMatchObject({ code: EXIT.auth });
    const reason = String(daemon.of("failed")[0]!.body["reason"]);
    expect(reason).toMatch(/login expires at \d\d:\d\d, inside this review's 30-minute budget/);
    expect(reason).toMatch(/nothing here renews it/);
    expect(JSON.stringify(daemon.events)).not.toContain("A-TOKEN");
  });

  // MUTATION: refuse the command when any stored login is short (the old
  // whole-login check) — the first round fails, and this fails.
  it("leaves out a login that cannot last, and runs on what is left", async () => {
    writeFileSync(
      join(world.agentDir, "auth.json"),
      JSON.stringify({
        "openai-codex": {
          type: "oauth",
          access: "A",
          refresh: "R",
          expires: Date.now() + 3 * 3_600_000,
        },
        anthropic: { type: "oauth", access: "OLD", refresh: "R", expires: Date.now() - 60_000 },
        groq: { type: "api_key", key: "not-a-key" },
      }),
    );
    const { code } = await round("ORDER\n", script([say("ok")]));
    expect(code).toBe(EXIT.ok);
    const { credentials, route } = hostOptions[0]!;
    expect((await credentials!.list()).map((c) => c.providerId).sort()).toEqual([
      "groq",
      "openai-codex",
    ]);
    // The route is told which login was left out, so a pin on it is refused
    // as a short login and never as a missing one.
    expect(route && "skipped" in route && route.skipped?.map((l) => l.provider)).toEqual([
      "anthropic",
    ]);
  });

  // MUTATION: treat a login file that does not parse as no login (catch and
  // borrow nothing) — the round runs on the faux provider, and this fails.
  it("refuses a login file it cannot read: an unknown store is never an empty one", async () => {
    writeFileSync(join(world.agentDir, "auth.json"), "{ not json");
    const { code } = await round("ORDER\n", script([say("never")]));
    expect(code).toBe(EXIT.auth);
    expect(hostOptions).toEqual([]);
    expect(existsSync(world.sessionDir)).toBe(false);
    expect(String(daemon.of("failed")[0]!.body["reason"])).toMatch(
      /could not read pi's credentials at .*auth\.json/,
    );
  });
});

describe("the model route, resolved before the first session", () => {
  /** A faux provider with a model the pick rule accepts, beside the one the
   * rig's lens agents name. */
  const useRoutableFaux = (): void => {
    faux = routableFaux({ models: [{ id: "faux-1" }] });
  };
  /** No stored login: the faux provider is the only credential there is. */
  const noLogin = (): void => rmSync(join(world.agentDir, "auth.json"));

  // MUTATION: pass no `route` to the host in runBotWorker — the pinned spec's
  // provider is not what the host resolves, and the route assertion fails.
  it("a pinned spec is the route's pin: the host is given it, as the config's", async () => {
    const { code } = await round("ORDER\n", script([say("ok")]));
    expect(code).toBe(EXIT.ok);
    const { route } = hostOptions[0]!;
    expect(route && "pin" in route && route.pin).toEqual({ text: "faux/faux-1", from: "config" });
    const routed = await hosts[0]!.route();
    expect(routed).toMatchObject({
      ok: true,
      route: { spec: "faux/faux-1", source: "config", pick: "pinned" },
    });
  });

  // The daemon asks pi nothing: what it knows of the model a command runs on
  // is this report.
  // MUTATION: drop `route` from the `ready` body in runBotWorker — the daemon
  // is told nothing, and this fails.
  it("reports the route it resolved in ready: the pinned one, as the config's", async () => {
    const { code } = await round("ORDER\n", script([say("ok")]));
    expect(code).toBe(EXIT.ok);
    const routed = await hosts[0]!.route();
    if (!routed.ok) throw new Error("the host has no route");
    const report = daemon.of("ready")[0]!.body["route"];
    expect(report).toEqual({
      spec: "faux/faux-1",
      source: "config",
      pick: "pinned",
      moved_from: null,
      credential_origin: routed.route.credential.origin,
    });
    // It is one the daemon's own check takes.
    expect(parseRouteReport(JSON.parse(JSON.stringify(report)))).toEqual(report);
    // No value of any credential is in it.
    expect(JSON.stringify(daemon.of("ready")[0]!.body)).not.toContain("A-TOKEN");
  });

  it("reports the route the rule picked when the spec names no model", async () => {
    useRoutableFaux();
    noLogin();
    const { code } = await round("ORDER\n", script([say("routed")]), { model: "" });
    expect(code).toBe(EXIT.ok);
    const routed = await hosts[0]!.route();
    if (!routed.ok) throw new Error("the host has no route");
    expect(daemon.of("ready")[0]!.body["route"]).toEqual({
      spec: `faux/${ROUTABLE_FAUX_MODEL.id}`,
      source: "only-credential",
      pick: routed.route.pick,
      moved_from: null,
      credential_origin: routed.route.credential.origin,
    });
  });

  // The shipped config pins nothing: the spec's model is empty, and the
  // worker runs on what the login it reads has a credential for.
  // MUTATION: skip the route for a spec that names no model and send the
  // session `model: spec.model` on a host with no route inputs — pi refuses
  // an empty model, and this fails.
  it("a spec that names no model runs the round on the route", async () => {
    useRoutableFaux();
    noLogin();
    const lines: string[] = [];
    const { code } = await round("ORDER\n", script([say("routed")]), { model: "" }, undefined, {
      log: (l) => lines.push(l),
    });
    expect(code).toBe(EXIT.ok);
    const { route } = hostOptions[0]!;
    expect(route && "pin" in route).toBe(false);
    const spec = `faux/${ROUTABLE_FAUX_MODEL.id}`;
    expect(await hosts[0]!.route()).toMatchObject({
      ok: true,
      route: { spec, source: "only-credential" },
    });
    // The worker says which model it runs on, once, before the session.
    expect(lines).toContain(`botworker: model ${spec} (only-credential)`);
    expect(daemon.of("done")[0]!.body).toMatchObject({ turns: 1 });
    // The session's own record names the route's model.
    const file = newestSessionFile(world.sessionDir)!;
    expect(readFileSync(file, "utf8")).toContain(ROUTABLE_FAUX_MODEL.id);
  });

  // A bare level is what `[models] effort` makes of an unpinned model.
  it("a spec that names only a level pins nothing, and the session takes the level", async () => {
    useRoutableFaux();
    noLogin();
    const { code } = await round("ORDER\n", script([say("routed")]), { model: ":high" });
    expect(code).toBe(EXIT.ok);
    const { route } = hostOptions[0]!;
    expect(route && "pin" in route).toBe(false);
    expect(await hosts[0]!.route()).toMatchObject({
      ok: true,
      route: { spec: `faux/${ROUTABLE_FAUX_MODEL.id}` },
    });
  });

  // MUTATION: open the session without awaiting host.route() first — the
  // failure is the session's (`could not open the session`, exit 5), not the
  // login's, and this fails.
  it("no route: the worker exits with the login code and the reason, before any session", async () => {
    // The rig's faux model does not reason, so no model passes the pick rule.
    noLogin();
    const { code } = await round("ORDER\n", script([say("never")]), { model: "" });
    expect(code).toBe(EXIT.auth);
    expect(faux.state.callCount).toBe(0);
    expect(existsSync(world.sessionDir)).toBe(false);
    expect(daemon.kinds()).not.toContain("ready");
    expect(daemon.of("failed")[0]!.body).toMatchObject({ code: EXIT.auth });
    expect(String(daemon.of("failed")[0]!.body["reason"])).toMatch(
      /pi has a credential for .*, but none of (its|their) models passes the review's filter/,
    );
  });

  describe("workerRoute: what the worker resolves its model from", () => {
    const base = () => ({ agent_dir: world.agentDir, wall_clock_ms: 30 * 60_000 });

    it("pins the spec's model only when it names one", () => {
      const pinOf = (model: string) => {
        const { route } = workerRoute({ ...base(), model });
        return "pin" in route ? route.pin : undefined;
      };
      expect(pinOf("prov/model-a:high")).toEqual({ text: "prov/model-a:high", from: "config" });
      expect(pinOf("prov/model-a")).toEqual({ text: "prov/model-a", from: "config" });
      expect(pinOf("")).toBeUndefined();
      expect(pinOf(":high")).toBeUndefined();
    });

    // MUTATION: read the choice file and pi's settings from spec.agent_dir
    // when a login_dir is given — the shared login's choice is not found, and
    // this fails.
    it("reads the remembered choice and pi's saved provider where the login is read", async () => {
      const loginDir = join(world.dir, "shared-login");
      mkdirSync(loginDir);
      writeFileSync(
        join(loginDir, "auth.json"),
        JSON.stringify({ groq: { type: "api_key", key: "k" } }),
      );
      expect(writeModelChoice(loginDir, { provider: "groq", model: null, via: "use" })).toEqual({
        ok: true,
      });
      writeFileSync(join(loginDir, "settings.json"), JSON.stringify({ defaultProvider: "groq" }));
      // The agent dir says otherwise; with a login dir it is not asked.
      writeModelChoice(world.agentDir, { provider: "cerebras", model: null, via: "use" });
      writeFileSync(
        join(world.agentDir, "settings.json"),
        JSON.stringify({ defaultProvider: "cerebras" }),
      );
      const shared = workerRoute({ ...base(), login_dir: loginDir, model: "" });
      expect(shared.route).toMatchObject({
        skipped: [],
        choice: { provider: "groq", model: null, via: "use" },
        piProvider: { provider: "groq", from: "pi-settings" },
      });
      expect((await shared.credentials.list()).map((c) => c.providerId)).toEqual(["groq"]);
      const own = workerRoute({ ...base(), model: "" });
      expect(own.route).toMatchObject({
        choice: { provider: "cerebras" },
        piProvider: { provider: "cerebras", from: "pi-settings" },
      });
    });

    it("a choice file it cannot use is said, and is not a refusal", () => {
      writeFileSync(join(world.agentDir, MODEL_CHOICE_FILE), "{ not json");
      const notes: string[] = [];
      const { route } = workerRoute({ ...base(), model: "" }, { note: (l) => notes.push(l) });
      expect("choice" in route).toBe(false);
      expect(notes).toHaveLength(1);
      expect(notes[0]).toMatch(/remembered model choice .* was not used/);
    });

    // The daemon says the refresher is renewing the login: a login shorter
    // than the command is then taken, since the copy re-reads the refresher's
    // file when pi asks for a fresh one. One already inside pi's own refresh
    // window is not: pi would ask at once, before anything renewed it.
    // MUTATION: borrow with `owner: false` in workerRoute whatever the spec
    // says — the short login is left out of a bot whose refresher is healthy,
    // and this fails.
    it("takes a login shorter than the wall clock only on the daemon's word that it is renewed", async () => {
      writeFileSync(
        join(world.agentDir, "auth.json"),
        JSON.stringify({
          short: { type: "oauth", access: "A", refresh: "R", expires: Date.now() + 10 * 60_000 },
          ending: { type: "oauth", access: "E", refresh: "R", expires: Date.now() + 60_000 },
          long: { type: "oauth", access: "B", refresh: "R", expires: Date.now() + 2 * 3_600_000 },
        }),
      );
      const kept = async (login_owner?: boolean): Promise<string[]> => {
        const { credentials } = workerRoute({
          ...base(),
          model: "",
          ...(login_owner !== undefined ? { login_owner } : {}),
        });
        return (await credentials.list()).map((c) => c.providerId).sort();
      };
      expect(await kept(true)).toEqual(["long", "short"]);
      expect(await kept(false)).toEqual(["long"]);
      // A spec that does not say is one where nothing renews the login.
      expect(await kept()).toEqual(["long"]);
      const owned = workerRoute({ ...base(), model: "", login_owner: true });
      expect("skipped" in owned.route && owned.route.skipped?.map((l) => l.provider)).toEqual([
        "ending",
      ]);
    });

    // MUTATION: drop `unrenewed` from workerRoute's borrow (src/botworker.ts)
    // — a short login of a provider the refresher skips is kept on its word,
    // runs out mid-command with nothing to renew it, and this fails.
    it("does not take the refresher's word for a provider it says it leaves alone", async () => {
      writeFileSync(
        join(world.agentDir, "auth.json"),
        JSON.stringify({
          short: { type: "oauth", access: "A", refresh: "R", expires: Date.now() + 10 * 60_000 },
          noflow: { type: "oauth", access: "N", refresh: "R", expires: Date.now() + 10 * 60_000 },
        }),
      );
      const owned = workerRoute({
        ...base(),
        model: "",
        login_owner: true,
        login_unrenewed: ["noflow"],
      });
      expect((await owned.credentials.list()).map((c) => c.providerId)).toEqual(["short"]);
      expect("skipped" in owned.route && owned.route.skipped?.map((l) => l.provider)).toEqual([
        "noflow",
      ]);
    });

    it("leaves out a stored login shorter than the wall clock, and keeps a key", async () => {
      writeFileSync(
        join(world.agentDir, "auth.json"),
        JSON.stringify({
          short: { type: "oauth", access: "A", refresh: "R", expires: Date.now() + 10 * 60_000 },
          long: { type: "oauth", access: "B", refresh: "R", expires: Date.now() + 2 * 3_600_000 },
          keyed: { type: "api_key", key: "k" },
        }),
      );
      const { route, credentials } = workerRoute({ ...base(), model: "" });
      expect("skipped" in route && route.skipped?.map((l) => l.provider)).toEqual(["short"]);
      expect((await credentials.list()).map((c) => c.providerId).sort()).toEqual(["keyed", "long"]);
    });
  });
});

describe("pi's retry policy", () => {
  // MUTATION: pass agentDirSettings(spec.agent_dir) alone to the host — the bot
  // runs pi's two-minute default retry; this fails.
  it("the bot's sessions get BOT_RETRY, about 13 minutes of patience inside the round deadline", async () => {
    const { code } = await round("ORDER\n", script([say("ok")]));
    expect(code).toBe(EXIT.ok);
    expect(hostOptions[0]!.settings?.retry).toEqual(BOT_RETRY);
    let waitMs = 0;
    for (let i = 0; i < BOT_RETRY.maxRetries; i++)
      waitMs += Math.min(BOT_RETRY.baseDelayMs * 2 ** i, BOT_RETRY.maxAgentDelayMs);
    expect(waitMs).toBeGreaterThan(10 * 60_000);
    expect(waitMs).toBeLessThan(15 * 60_000);
    expect(waitMs).toBeLessThan(75 * 60_000);
  });

  it("an operator's retry in the agent dir's settings.json wins", async () => {
    const operator = { enabled: true, maxRetries: 2, baseDelayMs: 1_000 };
    writeFileSync(join(world.agentDir, "settings.json"), JSON.stringify({ retry: operator }));
    const { code } = await round("ORDER\n", script([say("ok")]));
    expect(code).toBe(EXIT.ok);
    expect(hostOptions[0]!.settings?.retry).toEqual(operator);
  });
});

describe("nothing runs on what the daemon did not dispatch", () => {
  it("a payload whose bytes are not the recorded sha256 starts no session", async () => {
    dispatching(faux, script([say("never")]));
    const spec = world.spec("cmd-bad", "THE ORDER\n");
    writeFileSync(spec.payload_path, "A DIFFERENT ORDER\n");
    daemon.command(spec);
    const code = await work("cmd-bad");
    expect(code).toBe(EXIT.handshake);
    expect(hostOptions).toEqual([]);
    expect(existsSync(world.sessionDir)).toBe(false);
    expect(String(daemon.of("failed")[0]!.body["reason"])).toMatch(/hash/);
  });

  it("a spec for another command, mode or PR is refused", async () => {
    dispatching(faux, script([say("never")]));
    for (const over of [{ mode: "answer" as const }, { pr: 8, session: "pr-8" }]) {
      const id = `cmd-${over.pr ?? "mode"}`;
      // The daemon's row says PR 7 whatever the spec claims.
      daemon.command(world.spec(id, "ORDER\n", over), { pr: 7 });
      daemon.events.length = 0;
      const code = await work(id);
      expect(code, JSON.stringify(over)).toBe(EXIT.handshake);
    }
    expect(hostOptions).toEqual([]);
  });

  it("a spec whose env names the IPC variables is refused", async () => {
    dispatching(faux, script([say("never")]));
    const spec = world.spec("cmd-env", "ORDER\n");
    spec.env["QCR_IPC_SOCKET"] = "/elsewhere";
    daemon.command(spec);
    const code = await work("cmd-env");
    expect(code).toBe(EXIT.handshake);
  });

  it("rule 3: a GitHub token in the worker's own env stops it before a session exists", async () => {
    dispatching(faux, script([say("never")]));
    daemon.command(world.spec("cmd-token", "ORDER\n"));
    const base = deps("cmd-token");
    const code = await work("cmd-token", {
      env: { ...base.env, GITHUB_TOKEN: "ghp_secret_value" },
    });
    expect(code).toBe(EXIT.session);
    const reason = String(daemon.of("failed")[0]!.body["reason"]);
    expect(reason).toContain("GITHUB_TOKEN");
    expect(JSON.stringify(daemon.events)).not.toContain("ghp_secret_value");
    expect(existsSync(join(world.sessionDir))).toBe(false);
  });
});

describe("a round that fails", () => {
  it("a failed turn is reported and exits 1, with no wakes taken, no compaction and no done", async () => {
    daemon.wakes.push([{ id: "w1", message: "AUTHOR REPLY\n" }]);
    const failing: Step = fauxAssistantMessage([], {
      stopReason: "error",
      errorMessage: "provider exploded",
    });
    const { code } = await round("ORDER\n", script([failing]));
    expect(code).toBe(EXIT.failed);
    expect(daemon.of("failed")[0]!.body).toMatchObject({ code: EXIT.failed });
    expect(daemon.of("done")).toEqual([]);
    expect(daemon.of("compacted")).toEqual([]);
    expect(daemon.requests.map((r) => r.op)).toEqual(["worker.spec"]);
    expect(daemon.acked).toEqual([]);
  });

  // MUTATION: throw EXIT.failed for every provider failure in botworker's
  // settle — a 429 fails the command instead of being requeued; this fails.
  it("a turn a transient provider failure ended exits EXIT.provider; any other provider error exits 1", async () => {
    const limited: Step = fauxAssistantMessage([], {
      stopReason: "error",
      errorMessage: "429 Too Many Requests",
    });
    const first = await round("ORDER\n", script([limited]));
    expect(first.code).toBe(EXIT.provider);
    expect(daemon.of("failed").at(-1)!.body).toMatchObject({ code: EXIT.provider });
    expect(String(daemon.of("failed").at(-1)!.body["reason"])).toContain(
      "the provider failed the turn: 429",
    );

    const broken: Step = fauxAssistantMessage([], {
      stopReason: "error",
      errorMessage: "invalid request: unknown parameter",
    });
    expect((await round("ORDER\n", script([broken]))).code).toBe(EXIT.failed);
  });

  // MUTATION: cut watch.lastError to 300 characters before botworker's settle
  // classifies it — a 429 after a long preamble exits EXIT.failed; this fails.
  it("a provider failure is classified on its whole message, and its kept words read the same", async () => {
    const late: Step = fauxAssistantMessage([], {
      stopReason: "error",
      errorMessage: `${"the upstream gateway reported a failure while streaming ".repeat(8)}429 Too Many Requests`,
    });
    expect((await round("ORDER\n", script([late]))).code).toBe(EXIT.provider);
    const reason = String(daemon.of("failed").at(-1)!.body["reason"]);
    expect(reason.length).toBeLessThan(500);
    expect(isProviderTransient(reason)).toBe(true);
  });

  // MUTATION: test the auth pattern before anything else in botworker's settle
  // (a pattern of its own, as it once did, instead of the one ordered
  // classifier) - the rate limit that names "401 errors" ends the command as a
  // refused login instead of being requeued; this fails.
  it("a refused credential ends the command as a refused login; a rate limit that carries a status number as a count is still retried", async () => {
    const refused: Step = fauxAssistantMessage([], {
      stopReason: "error",
      errorMessage: "authentication_error: invalid x-api-key",
    });
    expect((await round("ORDER\n", script([refused]))).code).toBe(EXIT.failed);
    const reason = String(daemon.of("failed").at(-1)!.body["reason"]);
    expect(reason).toContain("the provider refused the login: authentication_error");
    expect(isOperatorWorkerFailure(reason)).toBe(true);

    const counted: Step = fauxAssistantMessage([], {
      stopReason: "error",
      errorMessage: "429 Too Many Requests: rate limit reached after 401 errors",
    });
    expect((await round("ORDER\n", script([counted]))).code).toBe(EXIT.provider);
    expect(String(daemon.of("failed").at(-1)!.body["reason"])).not.toContain("refused the login");
  });

  // MUTATION: drop the `model_refused` branch from botworker's settle - the
  // failure reads "the provider failed the turn" and names no model; this fails.
  // MUTATION: word a refused model as "the provider refused the login" - it
  // reads as a dead login and holds for the operator as one; this fails.
  it("a model the provider refused ends the command with the model named, never as a refused login", async () => {
    const denied: Step = fauxAssistantMessage([], {
      stopReason: "error",
      errorMessage: "403 Forbidden: model not available in your region",
    });
    expect((await round("ORDER\n", script([denied]))).code).toBe(EXIT.failed);
    const reason = String(daemon.of("failed").at(-1)!.body["reason"]);
    expect(reason).toMatch(/refused the model \S+\/\S+\. Run on another: qcr model use /);
    expect(reason).toContain("[models] model");
    expect(reason).toContain("The provider said: 403 Forbidden: model not available");
    expect(reason).not.toContain("refused the login");
    // The daemon reads it as the PR's own failure: not the login's, not an outage.
    expect(isOperatorWorkerFailure(reason)).toBe(false);
    expect(providerFailureKind(reason)).toBeUndefined();
    expect(isProviderTransient(reason)).toBe(false);
  });

  it("a wall-clock cap that runs out is a failed round", async () => {
    const hangs: Step = async (_c, options) => {
      await new Promise<void>((resolve) => {
        const s = options?.signal;
        if (!s || s.aborted) return resolve();
        s.addEventListener("abort", () => resolve(), { once: true });
      });
      return fauxAssistantMessage("late");
    };
    const { code } = await round("ORDER\n", script([hangs]), { wall_clock_ms: 5_000 }, undefined, {
      now: (() => {
        // A clock that has nearly spent the cap by the time the turn starts.
        let calls = 0;
        return () => (calls++ < 4 ? Date.now() : Date.now() + 4_500);
      })(),
    });
    expect(code).toBe(EXIT.failed);
    expect(String(daemon.of("failed")[0]!.body["reason"])).toMatch(/wall-clock/);
  });
});

// ---- the operator's controls, on the real SDK over the faux provider ------

async function until(cond: () => boolean, what: string, ms = 10_000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

/** A faux model step that holds the turn open until `release()`, or until the turn is aborted. */
function held(text: string): { step: Step; release: () => void } {
  let release = (): void => {};
  const gate = new Promise<void>((resolve) => (release = resolve));
  const step: Step = async (_c, options) => {
    await new Promise<void>((resolve) => {
      void gate.then(resolve);
      const s = options?.signal;
      if (!s) return;
      if (s.aborted) return resolve();
      s.addEventListener("abort", () => resolve(), { once: true });
    });
    return fauxAssistantMessage(text);
  };
  return { step, release };
}

describe("steer, follow-up and abort reach the running session", () => {
  it("a steer lands after the turn in flight: the model's next request carries it", async () => {
    const first = held("first answer");
    const second: string[] = [];
    const next: Step = (ctx) => {
      second.push(JSON.stringify(ctx.messages));
      return fauxAssistantMessage("after the steer");
    };
    const running = round("ORDER\n", script([first.step, next]), {}, "cmd-s");
    await until(() => daemon.of("accepted").length > 0, "the turn to start");
    expect(daemon.control("cmd-s", "steer", { id: "c1", text: "look at the lock order" })).toBe(1);
    await until(() => daemon.controlAcks.length === 1, "the steer's ack");
    // The session has it; it acts when the turn allows.
    expect(daemon.controlAcks[0]).toEqual({ id: "c1", ack: "queued" });
    first.release();

    const { code } = await running;
    expect(code).toBe(EXIT.ok);
    expect(second).toHaveLength(1);
    expect(second[0]).toContain("look at the lock order");
    const text = readFileSync(newestSessionFile(world.sessionDir)!, "utf8");
    const at = (needle: string): number => text.indexOf(needle);
    expect(at("first answer")).toBeGreaterThan(-1);
    expect(at("first answer")).toBeLessThan(at("look at the lock order"));
    expect(at("look at the lock order")).toBeLessThan(at("after the steer"));
    expect(daemon.of("done")[0]!.body["controls"]).toEqual({ steer: 1, follow_up: 0, abort: 0 });
    // The viewer sees it too: the steer is in the round's LiveEvent log (state/live/).
    const live = readFileSync(join(liveRoundDir(world.root, SESSION, 1), LIVE_MAIN_FILE), "utf8");
    expect(live).toContain("look at the lock order");
  });

  it("a follow-up runs after the run, and the worker waits for it before it compacts and exits", async () => {
    const first = held("run done");
    const followed: Step = fauxAssistantMessage("migration checked");
    const running = round("ORDER\n", script([first.step, followed]), {}, "cmd-f");
    await until(() => daemon.of("accepted").length > 0, "the turn to start");
    daemon.control("cmd-f", "follow_up", { id: "c1", text: "also check the migration" });
    await until(() => daemon.controlAcks.length === 1, "the follow-up's ack");
    expect(daemon.controlAcks[0]).toEqual({ id: "c1", ack: "queued" });
    first.release();

    const { code } = await running;
    expect(code).toBe(EXIT.ok);
    const text = readFileSync(newestSessionFile(world.sessionDir)!, "utf8");
    const at = (needle: string): number => text.indexOf(needle);
    expect(at("run done")).toBeLessThan(at("also check the migration"));
    expect(at("also check the migration")).toBeLessThan(at("migration checked"));
    // The follow-up's turn is part of the round: compaction and done come after it.
    expect(daemon.of("done")[0]!.body).toMatchObject({
      controls: { steer: 0, follow_up: 1, abort: 0 },
      turns: 2,
    });
    expect(daemon.kinds().indexOf("compacted")).toBeLessThan(daemon.kinds().indexOf("done"));
  });

  // MUTATION: settle only `live.stats().last` in settleControls — the first
  // follow-up's failed turn hides behind the second's success, the round exits
  // 0, and this fails.
  it("a follow-up whose turn failed fails the round, even when a later follow-up's turn succeeded", async () => {
    const first = held("run done");
    const broken: Step = fauxAssistantMessage([], {
      stopReason: "error",
      errorMessage: "invalid request: unknown parameter",
    });
    const running = round(
      "ORDER\n",
      script([first.step, broken, say("migration checked")]),
      {},
      "cmd-ff",
    );
    await until(() => daemon.of("accepted").length > 0, "the turn to start");
    daemon.control("cmd-ff", "follow_up", { id: "c1", text: "check the lock order" });
    daemon.control("cmd-ff", "follow_up", { id: "c2", text: "also check the migration" });
    await until(() => daemon.controlAcks.length === 2, "the follow-ups' acks");
    expect(daemon.controlAcks.map((a) => a.ack)).toEqual(["queued", "queued"]);
    first.release();

    const { code } = await running;
    expect(code).toBe(EXIT.failed);
    expect(String(daemon.of("failed")[0]!.body["reason"])).toMatch(/^the operator's message: /);
    expect(daemon.of("done")).toEqual([]);
    // both ran: the later one did succeed
    const text = readFileSync(newestSessionFile(world.sessionDir)!, "utf8");
    expect(text).toContain("migration checked");
  });

  it("an abort settles as aborted: acked handled, the exit is the aborted one, nothing is posted or compacted", async () => {
    const hang = held("never said");
    const running = round("ORDER\n", script([hang.step]), {}, "cmd-a");
    await until(() => daemon.of("accepted").length > 0, "the turn to start");
    daemon.control("cmd-a", "abort", { id: "c1" });

    const { code } = await running;
    expect(code).toBe(EXIT.aborted);
    expect(daemon.controlAcks).toEqual([{ id: "c1", ack: "handled" }]);
    expect(daemon.of("failed")[0]!.body).toMatchObject({
      code: EXIT.aborted,
      reason: expect.stringMatching(/aborted by the operator/),
    });
    for (const kind of ["done", "compacted", "posted"] as const)
      expect(daemon.kinds(), kind).not.toContain(kind);
  });

  it("refuses a steer that arrives before the session is open", async () => {
    let open = (): void => {};
    const gate = new Promise<void>((resolve) => (open = resolve));
    const running = round("ORDER\n", script([say("done")]), {}, "cmd-e", {
      makeHost: async (o) => {
        await gate;
        return fauxHost(o);
      },
    });
    await until(() => daemon.requests.some((r) => r.op === "worker.spec"), "the handshake");
    daemon.control("cmd-e", "steer", { id: "c1", text: "too early" });
    await until(() => daemon.controlAcks.length === 1, "the refusal");
    expect(daemon.controlAcks[0]).toMatchObject({
      id: "c1",
      ack: "refused",
      reason: expect.stringMatching(/not open yet/),
    });
    open();
    expect((await running).code).toBe(EXIT.ok);
  });

  it("refuses a control it cannot read, naming the id when there is one", async () => {
    const hang = held("fine");
    const running = round("ORDER\n", script([hang.step]), {}, "cmd-b");
    await until(() => daemon.of("accepted").length > 0, "the turn to start");
    daemon.control("cmd-b", "steer", { id: "c1" }); // no text
    await until(() => daemon.controlAcks.length === 1, "the refusal");
    expect(daemon.controlAcks[0]).toMatchObject({ id: "c1", ack: "refused" });
    hang.release();
    expect((await running).code).toBe(EXIT.ok);
    expect(daemon.of("done")[0]!.body["controls"]).toEqual({ steer: 0, follow_up: 0, abort: 0 });
  });
});
