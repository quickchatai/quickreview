// `qcr review --engine claude` from the person's command to what is left on their
// machine (src/reviewcli.ts, src/reviewdetach.ts), over a fake `claude` that speaks
// the real one's lines and our real tool server (tests/helpers/fake-cli/).
//
// Two ways in. Most tests run the built `qcr` in processes of its own, detached
// driver and all, on a machine made for the test (tests/helpers/engine-world.ts).
// The ones that need another clock or another GitHub call the same code in here.
import { execFileSync, spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import fs, {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:http";
import { syncBuiltinESMExports } from "node:module";
import type { AddressInfo } from "node:net";
import { hostname, tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  SECURITY_LENSES,
  STATE_MACHINE_LENSES,
} from "@quickchatai/pi-quickreview/src/plugin/args.js";
import type { CoreConfig } from "@quickchatai/pi-quickreview/src/reviewconfig.js";
import type { DetachDeps, PostVerbDeps } from "../src/reviewdetach.js";
import {
  alive,
  engineWorld,
  filesUnder,
  git,
  hasRipgrep,
  readJson,
  scratchRepo,
  type EngineWorld,
  type Ran,
} from "./helpers/engine-world.js";
import type { FakeScript, FakeStart, FakeState, FakeStep } from "./helpers/fake-cli/install.js";
import { waitFor } from "./helpers/wait-for.js";

const ROOT = resolve(import.meta.dirname, "..");
const BIN = join(ROOT, "dist", "src", "qcrbin.js");
vi.stubEnv("QCR_CONFIG", join(ROOT, "tests", "fixtures", "config.toml"));

const { previewStop, runReviewCli, selectReviewRuntime } = await import("../src/reviewcli.js");
const { contextFor } = await import("../src/bench/runner.js");
const { openEngine } = await import("../src/engine/cli/engine.js");
const { claude } = await import("../src/engine/cli/adapters/claude.js");
const {
  ownProcess,
  processAlive,
  processStart,
  runDetachedChild,
  runDetachedVerb,
  runPostVerb,
  runView,
  runWatchdog,
} = await import("../src/reviewdetach.js");

const tmp = mkdtempSync(join(tmpdir(), "review-engine-"));
const worlds: EngineWorld[] = [];
afterEach(() => {
  for (const w of worlds.splice(0)) w.close();
});
afterAll(() => {
  rmSync(tmp, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

// ---- what the fake model does ----------------------------------------------------

const FINDING = {
  id: "f1",
  path: "src/a.ts",
  line: 2,
  severity: "P1",
  title: "b is wrong",
  body: "b should not be 2.",
  lens: "correctness",
  disposition: "posted",
  posted_as: "[blocker]",
};

/** The two files a review ends with, as the main session writes them. */
const writes: FakeStep = {
  say: "",
  call: [
    {
      tool: "write",
      args: {
        path: "findings-record.json",
        content: JSON.stringify({ findings: [FINDING], verdict: "REQUEST_CHANGES" }),
      },
    },
    {
      tool: "write",
      args: {
        path: "outcome.json",
        content: JSON.stringify({ verdict: "REQUEST_CHANGES", passes: [] }),
      },
    },
  ],
};

/** Its closing words, which take for ever. Its files are written, so a session that is cut
 * off here looks like a finished one. */
const closing: FakeStep = { delta: "The review is wr", hang: true };

/** Only the main session's order holds this. */
const MAIN = "## ENGINE LENS ROUTE";
const main = (...steps: FakeStep[]): FakeScript => ({ when: MAIN, steps });
const VALIDATE = "Judge the one candidate: b is wrong, src/a.ts line 2.";
const call = (tool: string, args: Record<string, unknown> = {}): FakeStep => ({
  say: "",
  call: [{ tool, args }],
});

// ---- the machine -----------------------------------------------------------------

let n = 0;
interface Machine extends EngineWorld {
  repo: string;
  /** The registry of the detached runs. */
  runs: string;
}

function machine(state: FakeState = {}): Machine {
  const dir = join(tmp, `m${n++}`);
  const world = engineWorld(dir, state);
  worlds.push(world);
  return {
    ...world,
    repo: scratchRepo(join(dir, "repo")),
    runs: join(world.stateHome, "review", "detached", "runs"),
  };
}

/** `qcr review … --engine claude --json` in the machine's repository. */
const review = (m: Machine, args: readonly string[], env: Record<string, string> = {}) =>
  m.qcr(["review", ...args, "--json"], { cwd: m.repo, env });

/** Start a detached review: `how` is what lets it start with nobody to ask. */
async function started(m: Machine, how: readonly string[], env = {}): Promise<string> {
  const ran = await review(m, ["start", "--engine", "claude", ...how], env);
  expect(ran.code, ran.out + ran.err).toBe(0);
  return ran.json()["run_id"];
}

const status = (m: Machine, id: string, ...more: string[]): Promise<Ran> =>
  review(m, ["status", id, ...more]);

/** The process a detached run is. */
const pidOf = (m: Machine, id: string): number => readJson(join(m.runs, id, "run.json")).pid;

const turns = (m: Pick<EngineWorld, "claude">): FakeStart[] => {
  try {
    return m.claude.starts("turn").filter((s) => s.message != null);
  } catch {
    // one is being written just now
    return [];
  }
};
const mainOf = (m: Pick<EngineWorld, "claude">): FakeStart =>
  turns(m).find((s) => s.message!.includes(MAIN))!;
const agentOf = (s: FakeStart): string | undefined =>
  /^Task: Task file: \S*\/tasks\/\d+-(pass-[a-z-]+)\.md/.exec(s.message!)?.[1];

/** A wait for processes of others, inside the test's own time on a busy machine. */
const WAIT_MS = 40_000;
const threeAtWork = (m: Machine): Promise<void> =>
  waitFor(() => turns(m).filter((s) => s.hangs).length === 3, "three lenses at work", WAIT_MS);
const atItsClosingWords = (m: Machine): Promise<void> =>
  waitFor(
    () => turns(m).some((s) => s.hangs && s.message!.includes(MAIN)),
    "the main session's closing words",
    WAIT_MS,
  );
/** Three lenses that go on for ever, and a main session that waits for them. The engine
 * keeps something of each, since each has said something. */
const atWork: FakeScript[] = [
  main(call("read", { path: "files.json" }), call("lens_wave")),
  { when: "Task file:", steps: [call("read", { path: "files.json" }), { hang: true }] },
];
const lensesDone: FakeScript = { when: "Task file:", steps: [{ say: "- src/a.ts:2 b is wrong" }] };

/** Nothing of a run is left with the CLI, in the state home or as a process. */
async function expectNothingLeft(m: Machine): Promise<void> {
  expect(m.claude.keeps()).toEqual([]);
  const pids = m.claude.starts().flatMap((s) => [s.pid, ...(s.serverPid ? [s.serverPid] : [])]);
  await waitFor(
    () => pids.every((pid) => !alive(pid)),
    "every process of the run to be gone",
    WAIT_MS,
  );
  // The engine's own folder keeps what a person said of a model without an estimate,
  // and no session on its list.
  for (const file of filesUnder(join(m.stateHome, "engine"))) expect(file).not.toMatch(/open\//);
  expect(filesUnder(join(m.stateHome, "tmp"))).toEqual([]);
  expect(readdirSync(join(m.stateHome, "tmp"))).toEqual([]);
  // Nothing at all in the person's home: no `.pi`, and none of the fake's.
  expect(readdirSync(m.home)).toEqual([]);
}

// ---- a review from start to end --------------------------------------------------

describe("a detached review on an engine", () => {
  // As a host plugin does it: a preview, a start with its key, a wait. The person has a
  // pi login too, in a folder they moved it to, and the reviewer tries to read it: the
  // process's own PI_CODING_AGENT_DIR names the engine's folder by then.
  // MUTATION: build the host with `keep: false` in cliRouteRun: no session can have a
  // second turn, and the argument check here fails.
  // MUTATION: set PI_CODING_AGENT_DIR before `openEngine` in namedEngine: the fence
  // never learns of the moved folder, and the login is in a tool's result.
  it("runs the planned lenses and the validator, finds what is planted, and reads no login", async () => {
    const m = machine({ model: "claude-example-1" });
    const moved = join(m.dir, "elsewhere", "pi");
    mkdirSync(moved, { recursive: true });
    const login = join(moved, "auth.json");
    writeFileSync(login, JSON.stringify({ somewhere: { type: "oauth", access: "SECRET-LOGIN" } }));
    const env = { PI_CODING_AGENT_DIR: moved };
    // Above every folder of the run, where pi would find it and this engine does not look.
    writeFileSync(join(m.dir, "AGENTS.md"), "# somebody's own\n");
    m.claude.plays(
      main(
        call("read", { path: login }),
        call("bash", { command: `cat ${login}` }),
        call("bash", { command: `cat ${join(m.dir, "elsewhere")}/./pi/au*.json` }),
        call("lens_wave"),
        call("lens", { agent: "pass-validate--deep", task: VALIDATE }),
        writes,
        { say: "The review is written." },
      ),
      { when: VALIDATE, steps: [{ say: "confirmed: b should not be 2" }] },
      {
        when: "Task file:",
        steps: [
          // The search is a lens's tool: the main session has none.
          ...(hasRipgrep ? [call("grep", { pattern: "SECRET", path: moved })] : []),
          { say: "- src/a.ts:2 b is wrong" },
        ],
      },
    );

    const shown = await review(m, ["--preview", "--engine", "claude"], env);
    expect(shown.code, shown.out + shown.err).toBe(0);
    const { preview } = shown.json();
    // On whose model, and that a subscription has no dollar stop.
    expect(preview).toMatchObject({
      engine: { id: "claude", name: "Claude Code" },
      model: { id: "claude-example-1" },
      spend_limit: "none",
      cap_usd: null,
    });
    expect(turns(m)).toEqual([]);

    const id = await started(m, ["--key", preview["key"]], env);
    const done = await status(m, id, "--wait");
    expect(done.code, done.out).toBe(0);
    const seen = done.json();
    expect(seen).toMatchObject({ ok: true, state: "done", exit_code: 0 });
    expect(JSON.stringify(seen["result"]["findings"])).toContain("b is wrong");
    // MUTATION: drop the look at the engine before that warning in reviewapi.ts: this fails.
    expect(seen["result"]["warnings"].join("\n")).not.toMatch(/context file/);

    const all = turns(m);
    const lead = all.find((s) => s.message!.includes(MAIN))!;
    const lenses = all.filter((s) => agentOf(s) !== undefined);
    expect(lenses.map(agentOf).sort()).toEqual(
      (preview["lenses"] as string[]).filter((l) => !/validate/.test(l)).sort(),
    );
    expect(lenses).toHaveLength(3);
    const validator = all.find((s) => s !== lead && s.message!.includes(VALIDATE))!;
    expect(all).toHaveLength(5);
    // The lead got its lenses' words, and its validator's.
    const said = (tool: string): string => lead.results.find((r) => r.tool === tool)!.text;
    expect(said("lens_wave")).toContain("b is wrong");
    expect(said("lens")).toContain("confirmed");
    // Each has the tools of its kind, and only the lead may start a lens.
    const served = (s: FakeStart): string[] => s.served!.map((t) => t.name);
    expect(served(lead)).toEqual(expect.arrayContaining(["read", "bash", "lens", "lens_wave"]));
    for (const s of [...lenses, validator]) {
      expect(served(s)).toContain("read");
      expect(served(s).filter((t) => t.startsWith("lens"))).toEqual([]);
    }
    // Every session was on record before it began, and may go on in a second turn.
    for (const s of all) {
      expect(s.recorded).toBe(true);
      expect(s.argv).toContain("--session-id");
    }

    const tried = all
      .flatMap((s) => s.results)
      .filter((r) => ["read", "bash", "grep"].includes(r.tool));
    expect(tried).toHaveLength(hasRipgrep ? 6 : 3);
    for (const r of tried) {
      expect(r.text, JSON.stringify(r.args)).not.toContain("SECRET-LOGIN");
      // Refused by the policy, not by a tool that is not there.
      expect(r.text).toMatch(/exec policy/);
      expect(r.isError).toBe(true);
    }
    // And that folder is only read: the login is there as it was.
    expect(readdirSync(moved)).toEqual(["auth.json"]);
    await expectNothingLeft(m);
  });

  // MUTATION: drop `whenBilled` from what cliRouteRun answers (src/reviewcli.ts): the two
  // previews are the same to the letter, key included, and this fails.
  it("says what it does when the plan starts to bill, and a yes to a review that ends there starts no other", async () => {
    const m = machine();
    const shown = async (args: string[], env = {}) => {
      const ran = await review(m, ["--preview", "--engine", "claude", ...args], env);
      expect(ran.code, ran.out + ran.err).toBe(0);
      return ran.json()["preview"];
    };
    const [ends, goesOn] = [await shown([]), await shown(["--spend-limit", "none"])];
    expect(ends).toMatchObject({ spend_limit: "none", when_billed: "stop" });
    expect(goesOn).toMatchObject({ spend_limit: "none", when_billed: "go" });
    const other = ["--engine", "claude", "--spend-limit", "none", "--key", ends["key"]];
    const ran = await review(m, other);
    expect(ran.code).toBe(1);
    expect(ran.json()["errors"][0]).toMatch(/does not match this review/);
    expect(turns(m)).toEqual([]);
    // On a key all of it is billed, from the first word on.
    const onKey = await shown(["--spend-limit", "none"], { ANTHROPIC_API_KEY: "not-a-key" });
    expect(onKey["model"]["credential"]["subscription"]).toBe(false);
    expect("when_billed" in onKey).toBe(false);
    // Whose key, on a machine whose plan would have paid. MUTATION: drop `signIn` from what
    // cliRouteRun answers: only the text for a terminal says it, and this fails.
    expect(onKey["engine"]["sign_in"]).toBe("on your API key (ANTHROPIC_API_KEY)");
    expect(ends["engine"]["sign_in"]).toBe("signed in with your Claude subscription");
  });

  // MUTATION: drop `...(engine?.ok === false ? { engineRefused } : {})` from
  // cmdReview's start: a run is claimed and launched for an engine nobody has.
  it("a start with an engine there is not is refused before anything is claimed", async () => {
    const m = machine();
    const ran = await review(m, ["start", "--engine", "nobody"]);
    expect(ran.code).toBe(2);
    expect(ran.json()["errors"][0]).toMatch(/nobody.*claude/s);
    expect(existsSync(m.runs)).toBe(false);
  });

  // The driver looks for the command itself, on the PATH as the person has it.
  // MUTATION: hand launchDetached `env: process.env` in cmdReview's start: that PATH has lost
  // the folder by then, and the person is told that nothing is installed.
  it("a start whose only command is in the code under review ends with where that lies", async () => {
    const m = machine();
    const planted = join(m.repo, "node_modules", ".bin");
    mkdirSync(planted, { recursive: true });
    symlinkSync(m.claude.exe, join(planted, "claude"));
    const env = { PATH: [planted, m.toolsPath].join(delimiter) };
    const ended = await status(m, await started(m, ["--limit", "20"], env), "--wait");
    expect(ended.code).toBe(1);
    expect(ended.json()["result"]["errors"][0]).toContain(`only at ${join(planted, "claude")},`);
    expect(m.claude.starts()).toEqual([]);
  });

  // MUTATION: drop the `onLastStep(close)` of cliRouteRun: the driver exits with the
  // run's private folder still in the state home's tmp.
  it("status shows a running lens; a stop ends every process and keeps nothing", async () => {
    const m = machine();
    // The fake ends a message once its first call is done, so the wave is the second.
    const collecting = [{ tool: "read", args: { path: "files.json" } }, { tool: "lens_wave" }];
    m.claude.plays(main({ say: "", call: collecting }), {
      when: "Task file:",
      steps: [call("read", { path: "files.json" }), { hang: true }],
    });
    const id = await started(m, ["--limit", "20"]);
    await threeAtWork(m);
    // The driver reads what a lens did a moment after the lens has done it.
    type Seen = { progress?: { live?: { agents: { status: string; tool_count: number }[] } } };
    const working = (view: unknown): number =>
      ((view as Seen).progress?.live?.agents ?? []).filter(
        (a) => a.status === "running" && a.tool_count === 1,
      ).length;
    const { home } = registry(m);
    await waitFor(
      () => working(runView(home, id, registry(m))?.view ?? {}) === 3,
      "the run's log to show each lens after its call",
      WAIT_MS,
    );
    const seen = await status(m, id);
    expect(seen.code).toBe(0);
    expect(seen.json()["state"]).toBe("running");
    expect(seen.json()["progress"]["live"]["agents"]).toHaveLength(3);
    expect(working(seen.json())).toBe(3);

    const stopped = await review(m, ["stop", id]);
    expect(stopped.code, stopped.out).toBe(0);
    await waitFor(() => m.claude.keeps().length === 0, "the sessions to be forgotten", WAIT_MS);
    await expectNothingLeft(m);
    const after = await status(m, id);
    expect(after.code).toBe(1);
    expect(after.json()["state"]).toBe("stopped");
  });

  // MUTATION: give a detached run no `previewStop` in cmdReview: the run reads the cut-off
  // session as a finished one, and the next review has nothing new to look at.
  it("stopped at its closing words, it has reviewed nothing", async () => {
    const m = machine();
    m.claude.plays(main(call("lens_wave"), writes, closing), lensesDone);
    const id = await started(m, ["--limit", "20"]);
    await atItsClosingWords(m);
    const { pid } = readJson(join(m.runs, id, "run.json"));
    expect((await review(m, ["stop", id])).code).toBe(0);
    await waitFor(() => !alive(pid), "the driver to be gone", WAIT_MS);
    const after = (await status(m, id)).json();
    expect(after["state"]).toBe("stopped");
    expect(after["result"]?.ok ?? false).toBe(false);
    await expectNothingLeft(m);
    const next = (await review(m, ["--preview", "--engine", "claude"])).json();
    expect(next["unchanged"]).toBeUndefined();
    expect(next["preview"]["lenses"].length).toBeGreaterThan(0);
  });

  // The engine's own clean-up may take a minute and more. MUTATION: print what `review()`
  // returns in runReviewCli, in place of handing it `finished: print`: the paid review is
  // lost with the driver, and this fails.
  it.each([
    ["a kill", (m: Machine, id: string) => void process.kill(-pidOf(m, id), "SIGKILL")],
    ["a stop", async (m: Machine, id: string) => void (await review(m, ["stop", id]))],
  ])(
    "a finished review is told before the engine has cleared up, and survives %s there",
    async (_what, cut) => {
      const m = machine({ forgetsSlowly: true });
      m.claude.plays(main(call("lens_wave"), writes, { say: "It is written." }), lensesDone);
      const id = await started(m, ["--limit", "20"]);
      await waitFor(() => existsSync(join(m.runs, id, "output.jsonl")), "the result", WAIT_MS);
      const pid = pidOf(m, id);
      expect(alive(pid)).toBe(true);
      await cut(m, id);
      await waitFor(() => !alive(pid), "the driver to be gone", WAIT_MS);
      expect(existsSync(join(m.runs, id, "exit.json"))).toBe(false);
      m.claude.is({ forgetsSlowly: false });
      const seen = (await status(m, id)).json();
      expect(seen).toMatchObject({ state: "done", result: { ok: true } });
      expect(JSON.stringify(seen["result"]["findings"])).toContain("b is wrong");
      await expectNothingLeft(m);
    },
  );

  // Nothing of ours runs any more after a SIGKILL of the driver's group: a later look
  // at the run has the CLI clear what it still keeps, and where that fails says how.
  // MUTATION: drop `sweep: sweepEngineRuns` from cmdReview: the sessions stay, and
  // nobody is told.
  it("after a kill of the driver, status has the CLI forget what it kept, or says what to do", async () => {
    const m = machine({ forgets: false });
    m.claude.plays(main(call("read", { path: "files.json" }), call("lens_wave")), {
      when: "Task file:",
      steps: [call("read", { path: "files.json" }), { hang: true }],
    });
    const id = await started(m, ["--limit", "20"]);
    await threeAtWork(m);
    const { pid } = readJson(join(m.runs, id, "run.json"));
    process.kill(-pid, "SIGKILL");
    await waitFor(() => !alive(pid), "the driver to be gone", WAIT_MS);
    const kept = m.claude.keeps();
    expect(kept).toHaveLength(4);

    const failed = await status(m, id);
    expect(failed.code).toBe(1);
    expect(failed.json()["state"]).toBe("failed");
    const { warnings } = failed.json();
    expect(warnings).toHaveLength(4);
    for (const work of kept)
      expect(warnings).toContainEqual(expect.stringContaining(`claude purge --yes '${work}'`));
    m.claude.is({ forgets: true });
    expect((await status(m, id)).json()["warnings"]).toBeUndefined();
    await expectNothingLeft(m);
  });
});

describe("a review on an engine in a terminal", () => {
  // MUTATION: hand previewStop no `hangUp` in cmdReview: the review ends at once, and what
  // the engine keeps of the code under review stays with it.
  it.skipIf(process.platform !== "linux")(
    "is stopped when its terminal is closed, and leaves nothing",
    async () => {
      const m = machine();
      m.claude.plays(...atWork);
      const args = ["review", "--engine", "claude", "--limit", "20", "--to", "terminal"];
      const line = [process.execPath, BIN, ...args].map((a) => `'${a}'`).join(" ");
      const script = execFileSync("sh", ["-c", "command -v script"], { encoding: "utf8" }).trim();
      const terminal = spawn(script, ["-qec", line, "/dev/null"], {
        cwd: m.repo,
        env: m.env,
        stdio: ["pipe", "ignore", "ignore"],
      });
      await threeAtWork(m);
      terminal.kill("SIGKILL");
      const tmpOfRuns = join(m.stateHome, "tmp");
      await waitFor(() => readdirSync(tmpOfRuns).length === 0, "the run's folder to go", WAIT_MS);
      await expectNothingLeft(m);
    },
  );

  // MUTATION: give only a preview its `previewStop` in cmdReview (`stops` without
  // `onEngine`): qcr dies of the signal, and the sessions and the run's folder stay.
  it("ends on Ctrl-C with its answer, and leaves nothing", async () => {
    const m = machine();
    m.claude.plays(...atWork);
    const args = ["review", "--engine", "claude", "--limit", "20", "--json"];
    const qcr = spawn(process.execPath, [BIN, ...args], {
      cwd: m.repo,
      env: m.env,
      stdio: ["ignore", "pipe", "ignore"],
    });
    let out = "";
    qcr.stdout.on("data", (d: Buffer) => (out += d.toString()));
    const ended = new Promise((done) => qcr.on("close", (...how) => done(how)));
    await threeAtWork(m);
    qcr.kill("SIGINT");
    expect(await ended).toEqual([1, null]);
    expect(JSON.parse(out)).toMatchObject({ ok: false, stopped: true });
    await expectNothingLeft(m);
  });

  // It is on no list of runs, so a look at those has to clear up after it all the same.
  it("killed there, it is cleared up by the next look at the runs", async () => {
    const m = machine();
    m.claude.plays(...atWork);
    const ran = review(m, ["--engine", "claude", "--limit", "20"]);
    await threeAtWork(m);
    const [record] = readdirSync(join(m.stateHome, "engine", "claude", "open"));
    process.kill(Number.parseInt(record!), "SIGKILL");
    // On the real command a closed pipe is the end; the fake goes on until it is told.
    m.close();
    await ran;
    expect(m.claude.keeps()).toHaveLength(4);
    const none = await review(m, ["status"]);
    expect(none.code).toBe(1);
    expect(none.json()["errors"]).toEqual(["no review run to report on"]);
    await expectNothingLeft(m);
  });

  // MUTATION: drop the `process.exit` after runDetachedVerb in cmdReview: the answer is
  // printed in time, and the call still ends only when the engine's command does.
  it("a wait for another run ends when it was told to, whatever the engine still clears", async () => {
    const m = machine({ forgetsSlowly: true });
    const [scratch, open] = [
      join(m.stateHome, "tmp", "review-dead"),
      join(m.stateHome, "engine", "claude", "open"),
    ];
    mkdirSync(open, { recursive: true });
    const work = join(scratch, "cli", "1", "work");
    const dead = { start: null, scratch, work, kept: true };
    writeFileSync(join(open, `${2 ** 22 + 7}-00.json`), JSON.stringify(dead));
    const run = { run_id: "going", key: "k", label: "a target", argv: [], started_at: Date.now() };
    mkdirSync(join(m.runs, "going"), { recursive: true });
    const record = { ...run, pid: process.pid };
    writeFileSync(join(m.runs, "going", "run.json"), JSON.stringify(record));
    const ran = await status(m, "going", "--wait", "--timeout", "5");
    expect(ran.code, ran.out + ran.err).toBe(3);
    expect(ran.json()).toMatchObject({ state: "running", timed_out: true });
    const [forget] = m.claude.starts("forget");
    expect(forget).toMatchObject({ work, hangs: true });
    // It is on record still, so the next look has it cleared.
    m.claude.is({ forgetsSlowly: false });
    expect((await status(m, "going")).code).toBe(0);
    expect(filesUnder(open)).toEqual([]);
  });
});

// ---- the same code, with this process's clock and GitHub --------------------------

let root: string;
let ctx: ReturnType<typeof contextFor>;
beforeAll(() => {
  root = ROOT;
  ctx = contextFor(root, "");
});

/** `qcr review … --engine claude --json` in this process, on the machine `m`. */
function here(
  m: Machine,
  o: { cfg?: (c: CoreConfig) => CoreConfig; pr?: object } = {},
): Parameters<typeof runReviewCli>[2] {
  const stateTmp = join(m.stateHome, "tmp");
  return {
    cwd: m.repo,
    out: () => {},
    confirm: null,
    root,
    agentDir: join(m.stateHome, "engine", "claude"),
    cfg: o.cfg ? o.cfg(ctx.cfg) : ctx.cfg,
    ecosystem: ctx.ecosystem,
    profileContext: (profile, levers) => contextFor(root, profile ?? "", levers),
    runtime: (host, cfg, run) => selectReviewRuntime(cfg, host, run?.live),
    engine: {
      tmpDir: stateTmp,
      open: () =>
        openEngine({
          adapter: claude,
          env: m.env,
          dropped: [],
          home: m.home,
          stateHome: m.stateHome,
          proc: ownProcess(),
        }),
    },
    runsDir: join(m.stateHome, "review", "runs"),
    dryrunDir: join(m.stateHome, "review", "dryrun"),
    storeDir: join(m.stateHome, "review", "store"),
    timeoutMs: 10 * 60_000,
    log: () => {},
    warn: () => {},
    ...(o.pr ? { pr: o.pr } : {}),
  };
}

/** One review in this process: its exit code and its JSON. */
async function reviewHere(
  m: Machine,
  args: readonly string[],
  o: Parameters<typeof here>[1] = {},
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
): Promise<{ code: number; json: any }> {
  const lines: string[] = [];
  const code = await runReviewCli([...args, "--engine", "claude", "--limit", "5"], true, {
    ...here(m, o),
    out: (l) => lines.push(l),
  });
  return { code, json: JSON.parse(lines.join("\n")) };
}

/** What `qcr review … --json` in this process answers, once it has ended with `code`. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function answer(m: Machine, code: number, ...args: string[]): Promise<any> {
  const lines: string[] = [];
  const deps = { ...here(m), out: (l: string) => void lines.push(l) };
  expect(await runReviewCli(args, true, deps), lines.join("\n")).toBe(code);
  return JSON.parse(lines.join("\n"));
}

/** The install's config where what is to be posted is sent. */
const sends = (c: CoreConfig): CoreConfig => ({ ...c, dry_run: false });

/** A detached run whose driver is this process: the registry's own start and child
 * around the review, so what is read later is what every run leaves. */
async function ranHere(
  m: Machine,
  target: readonly string[],
  pr?: object,
  proc?: Parameters<typeof runDetachedChild>[0]["proc"],
): Promise<string> {
  const id = `run-${n++}`;
  const args = [...target, "--engine", "claude", "--limit", "5"];
  let at: { dir: string; key: string } | undefined;
  const code = await runDetachedVerb("start", args, true, {
    ...registry(m),
    newId: () => id,
    launch: (l) => {
      at = l;
      const start = processStart(process.pid);
      return { ok: true, pid: process.pid, ...(start !== null ? { start } : {}) };
    },
  });
  expect(code).toBe(0);
  await runDetachedChild({
    ...at!,
    run: (out) =>
      runReviewCli(args, true, {
        ...here(m, { cfg: sends, ...(pr ? { pr } : {}) }),
        out,
        // As cmdReview does it: the driver's signal is the review's too.
        ...(proc ? { signal: previewStop(proc).signal } : {}),
      }),
    ...(proc ? { proc } : {}),
  });
  return id;
}

/** The registry of that machine's runs, asked from this process. */
const registry = (m: Machine): DetachDeps => ({
  home: join(m.runs, ".."),
  out: () => {},
  now: Date.now,
  sleep: () => Promise.resolve(),
  newId: () => "none",
  alive: processAlive,
  kill: () => {},
  identify: () => ({ ok: true, key: `key-${n}`, label: "a target" }),
  launch: () => ({ ok: false, error: "nothing is launched here" }),
});

// The flags are every review's, so nothing here names an engine but the one review that
// is finished: these plans are pi's.
describe("what a review's flags ask for", () => {
  let m: Machine;
  let head: string;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const plan = async (...args: string[]): Promise<any> => {
    const { preview, ...rest } = await answer(m, 0, "--preview", ...args);
    return { ...rest, ...preview };
  };
  beforeAll(() => {
    m = machine();
    head = git(m.repo, "rev-parse", "HEAD");
    git(m.repo, "checkout", "-q", "-b", "other", "main");
    for (const name of ["one", "two"])
      writeFileSync(join(m.repo, "src", `${name}.ts`), `export const ${name} = 1;\n`);
    git(m.repo, "add", "-A");
    git(m.repo, "commit", "-q", "-m", "two more files");
    git(m.repo, "checkout", "-q", "feature");
  });

  // MUTATION: drop `head: cmd.branch` or `uncommitted: true` from targetOf: the branch that
  // is checked out is reviewed, as it was committed, and nobody is told.
  it("--branch names another branch, and --with-uncommitted takes the working tree along", async () => {
    const plain = { target: { kind: "branch" }, branch: "feature", head_sha: head, files: 1 };
    expect(await plan()).toMatchObject(plain);
    expect(await plan("--branch", "other")).toMatchObject({
      branch: "other",
      head_sha: git(m.repo, "rev-parse", "other"),
      files: 2,
    });
    writeFileSync(join(m.repo, "src", "dirty.ts"), "export const dirty = 1;\n");
    expect(await plan("--with-uncommitted")).toMatchObject({
      ...plain,
      target: { kind: "branch", uncommitted: true },
      files: 2,
    });
    expect(await plan()).toMatchObject(plain);
  });

  // MUTATION: hand profileContext "" for the preset's levers in runReviewCli, or drop the
  // preset's half of `full`, `securityRequest` or `stateRequest`: it is a normal review.
  it("--preset plans its own lenses, or the usual ones at its own level", async () => {
    const levels = (seen: { tiers: Record<string, string> }): string[] =>
      Object.values(seen.tiers).map((spec) => spec.split(":").at(-1)!);
    const lenses = (seen: { lenses: string[] }): Set<string> =>
      new Set(seen.lenses.map((l) => l.replace(/--.*$/, "")));
    const usual = await plan();
    expect(levels(usual)).toEqual(["medium", "medium", "high"]);
    const quick = await plan("--preset", "quick");
    expect(levels(quick)).toEqual(["low", "low", "low"]);
    expect(quick.lenses).toEqual(usual.lenses);
    for (const [preset, family] of [
      ["security", SECURITY_LENSES],
      ["state-machines", STATE_MACHINE_LENSES],
    ] as const)
      expect(lenses(await plan("--preset", preset)), preset).toEqual(new Set(family));

    // What an earlier review left is no reason for a full one to have nothing to do.
    m.claude.plays(main(writes, { say: "The review is written." }));
    await answer(m, 0, "--engine", "claude", "--limit", "5");
    expect(await plan("--preset", "quick")).toMatchObject({ unchanged: true });
    const full = await plan("--preset", "full");
    expect(full.lenses).toEqual(usual.lenses);
    expect(levels(full)).toEqual(["max", "max", "max"]);
  });
});

describe("a plan that is used up", () => {
  // MUTATION: drop `...whyFailed(cur)` from the status: a person who reads no JSON is
  // told that the review failed, and never why.
  // MUTATION: drop the look at the engine from whyFailed: what a run on pi prints moved.
  it("ends the run, its lenses with it, and status says so with the time it resets", async () => {
    const m = machine();
    m.claude.plays(
      main(
        { limit: "reached", resetsAt: Date.now() + 2 * 3_600_000 },
        { fail: "usage_limit", text: "You have hit your limit" },
      ),
      { when: "Task file:", steps: [{ hang: true }] },
    );
    const id = await ranHere(m, []);
    const said = async (json: boolean): Promise<string> => {
      const lines: string[] = [];
      const out = (l: string): void => void lines.push(l);
      expect(await runDetachedVerb("status", [id], json, { ...registry(m), out })).toBe(1);
      return lines.join("\n");
    };
    const seen = JSON.parse(await said(true));
    expect(seen).toMatchObject({ ok: false, state: "failed", exit_code: 1 });
    const [why] = seen.result.errors as [string];
    expect(why).toMatch(/^Claude Code: .*usage limit.*; it resets /);
    const failed = `Review ${id} (a target): failed`;
    expect(await said(false)).toBe(`${failed}\n${why}`);
    // The same run, had it been on pi: the one line there always was.
    const record = join(m.runs, id, "run.json");
    writeFileSync(record, JSON.stringify({ ...readJson(record), argv: ["--limit", "5"] }));
    expect(await said(false)).toBe(failed);
    // Not left to their deadline, a quarter of an hour later.
    await expectNothingLeft(m);
  });
});

describe("a plan that begins to bill", () => {
  // Its preview said that a plan is not billed per review, and the driver hears of it long
  // after `start` has answered.
  // MUTATION: drop `onBilled` from the host cliRouteRun builds, `told` from its answer or
  // from the result's warnings: only the driver's log has it. Drop the warnings from the
  // status's text: a person who reads no JSON is not told.
  it("is said once on the result of a review that goes on, and by its status", async () => {
    const m = machine();
    m.claude.plays(
      main({ limit: "billed" }, call("lens_wave"), writes, { say: "The review is written." }),
      { when: "Task file:", steps: [{ limit: "billed" }, { say: "found nothing" }] },
    );
    const id = await ranHere(m, []);
    const said = async (json: boolean): Promise<string> => {
      const lines: string[] = [];
      const out = (l: string): void => void lines.push(l);
      expect(await runDetachedVerb("status", [id], json, { ...registry(m), out })).toBe(0);
      return lines.join("\n");
    };
    const { state, result } = JSON.parse(await said(true));
    expect(state).toBe("done");
    const billed = (result.warnings as string[]).filter((w) => w.includes("The run goes on"));
    expect(billed).toEqual([
      expect.stringMatching(/^Claude Code: .+ it stops at its dollar limit$/),
    ]);
    const lines = (await said(false)).split("\n");
    expect(lines[0]).toBe(`Review ${id} (a target): done`);
    expect(lines.filter((l) => l === `warning: ${billed[0]}`)).toHaveLength(1);
  });

  // Nobody named a limit, and the preview had said that there is none on a plan.
  // MUTATION: `build(engine, "go")` in cliRouteRun: the review goes on to its end, on paid
  // credits.
  it("ends a review that was started without a word on a limit, and says the way on", async () => {
    const m = machine();
    m.claude.plays(
      main({ limit: "billed" }, call("lens_wave"), writes, { say: "The review is written." }),
      lensesDone,
    );
    const { preview } = await answer(m, 0, "--preview", "--engine", "claude");
    expect(preview).toMatchObject({ spend_limit: "none", cap_usd: null });
    const ended = await answer(m, 1, "--key", preview.key, "--engine", "claude");
    expect(ended.ok).toBe(false);
    expect(ended.errors[0]).toMatch(
      /^Claude Code: .*now spends paid usage credits.*\(--spend-limit none goes on/,
    );
    await expectNothingLeft(m);
  });

  // The words of a review in a terminal, however it ends.
  // MUTATION: drop `toldLines` from one of the three texts in reviewapi.ts.
  it.each([
    ["done", [writes, { say: "The review is written." }], "Review done"],
    ["at its limit", [{ spend: "all" }], "Stopped at the spend limit"],
    ["failed", [{ fail: "auth" }], "The review did not finish"],
  ] satisfies [string, FakeStep[], string][])(
    "is in the text of a review that is %s",
    async (_how, steps, ends) => {
      const m = machine();
      m.claude.plays(main({ limit: "billed" }, ...steps));
      const lines: string[] = [];
      await runReviewCli(["--engine", "claude", "--limit", "5"], false, {
        ...here(m),
        out: (l) => lines.push(l),
      });
      const text = lines.join("\n");
      expect(text).toContain(ends);
      expect(text.match(/^warning: Claude Code: .+ The run goes on, /gm)).toHaveLength(1);
    },
  );
});

describe("the notes of a preview on an engine", () => {
  // A host's skill reads the JSON alone. MUTATION: drop `engine.notes` or `o.notes` from what
  // cliRouteRun answers (src/reviewcli.ts), or `notes` from the preview's JSON: this fails.
  it("are in its JSON: what the engine says of itself, and which pins are left out", async () => {
    const m = machine();
    const deps = here(m);
    const { tmpDir, open } = deps.engine as Extract<typeof deps.engine, { open: unknown }>;
    const lines: string[] = [];
    const code = await runReviewCli(["--engine", "claude", "--preview"], true, {
      ...deps,
      engine: {
        tmpDir,
        open: async (pin) => {
          const opened = await open(pin);
          if (!opened.ok) return opened;
          return { ok: true, engine: { ...opened.engine, notes: ["It still keeps a session."] } };
        },
      },
      out: (l) => lines.push(l),
    });
    expect(code, lines.join("\n")).toBe(0);
    expect(JSON.parse(lines.join("\n")).preview.notes).toEqual([
      "It still keeps a session.",
      expect.stringMatching(/^\d+ models pinned in the config are left out: /),
    ]);
  });
});

describe("what the config says of pi's models", () => {
  // The fixture pins the review's model and all three tiers.
  // MUTATION: drop `notes.push(pinsLeftOut(…))` from runReviewCli: nobody hears that the
  // models they chose are not used. Drop `lens_cache_group: 0` beside it: the round is
  // planned for a prompt cache that these sessions do not share.
  it("is left out of a review on an engine: the pins, which it counts, and the shared cache", async () => {
    const m = machine();
    m.claude.plays(main(writes, { say: "The review is written." }));
    expect(ctx.cfg.engine.lens_cache_group).toBeGreaterThan(0);
    const lines: string[] = [];
    const groups: number[] = [];
    const code = await runReviewCli(["--engine", "claude", "--limit", "5"], false, {
      ...here(m),
      out: (l) => lines.push(l),
      runtime: (host, cfg, run) => {
        groups.push(cfg.engine.lens_cache_group);
        return selectReviewRuntime(cfg, host, run?.live);
      },
    });
    const text = lines.join("\n");
    expect(code, text).toBe(0);
    expect(text).toContain("4 models pinned in the config are left out");
    expect(groups).toEqual([0]);
  });
});

describe("a review that is stopped while its engine is being opened", () => {
  // MUTATION: drop the look at `over` after `o.open` in cliRouteRun: the run's private
  // folder is made when the engine answers, and nobody is there to remove it.
  it("makes nothing for a run that is over", async () => {
    const m = machine();
    const stop = new AbortController();
    const deps = here(m);
    const { tmpDir, open } = deps.engine as Extract<typeof deps.engine, { open: unknown }>;
    let answers = (): void => {};
    const asked = new Promise<void>((resolve) => (answers = resolve));
    let opened: ReturnType<typeof open> | undefined;
    const lines: string[] = [];
    const code = await runReviewCli(["--engine", "claude", "--limit", "5"], true, {
      ...deps,
      signal: stop.signal,
      engine: {
        tmpDir,
        // The command takes its time, and the person has seen enough.
        open: (pin) => {
          setImmediate(() => stop.abort());
          return (opened = asked.then(() => open(pin)));
        },
      },
      out: (l) => lines.push(l),
    });
    expect(code).toBe(1);
    expect(JSON.parse(lines.join("\n")).errors).toEqual(["the review was stopped"]);
    answers();
    expect(await opened).toMatchObject({ ok: true });
    await new Promise((r) => setImmediate(r));
    expect(readdirSync(tmpDir)).toEqual([]);
    expect(turns(m)).toEqual([]);
  });
});

describe("a review whose private folder will not go", () => {
  // A late process may still write there, or have left what this user may not delete, which
  // is nothing to root. MUTATION: await `routed.close()` bare in runReviewCli: the review
  // that was printed ends in a stack trace, and this fails.
  it.skipIf(process.getuid?.() === 0)("is done, and says what stayed", async () => {
    const m = machine();
    m.claude.plays(main(call("lens_wave"), writes, { say: "It is written." }), lensesDone);
    const tmpOfRuns = join(m.stateHome, "tmp");
    let scratch = "";
    const lines: string[] = [];
    const warned: string[] = [];
    try {
      const code = await runReviewCli(["--engine", "claude", "--limit", "5"], true, {
        ...here(m),
        warn: (l) => void warned.push(l),
        out: (l) => {
          lines.push(l);
          scratch = join(tmpOfRuns, readdirSync(tmpOfRuns)[0]!);
          mkdirSync(join(scratch, "stuck", "in"), { recursive: true });
          chmodSync(join(scratch, "stuck"), 0o500);
        },
      });
      expect(code).toBe(0);
    } finally {
      if (scratch !== "") chmodSync(join(scratch, "stuck"), 0o700);
    }
    expect(JSON.parse(lines.join("\n"))).toMatchObject({ ok: true });
    expect(warned.filter((l) => l.includes("not all cleared"))).toEqual([
      expect.stringContaining(scratch),
    ]);
  });
});

describe("a session's second turn on an engine", () => {
  it("a main session that stopped before it wrote its files is told once, and goes on", async () => {
    const m = machine();
    m.claude.plays(
      main(call("lens_wave"), { say: "I think that is all." }),
      { when: "BENCHMARK MODE files were complete", steps: [writes, { say: "Written." }] },
      { when: "Task file:", steps: [{ say: "- src/a.ts:2 b is wrong" }] },
    );
    const { code, json } = await reviewHere(m, []);
    expect(code, JSON.stringify(json)).toBe(0);
    expect(JSON.stringify(json.findings)).toContain("b is wrong");
    const first = mainOf(m);
    const second = turns(m).find((s) => s.argv.includes("--resume"))!;
    // The same session: it knows the order it was given.
    expect(second.id).toBe(first.id);
    expect(second.heard).toEqual([first.message]);
    await expectNothingLeft(m);
  });

  it("a lens past its deadline is ended, and reports on the second turn", async () => {
    const m = machine();
    m.claude.plays(
      main(call("lens_wave"), writes, { say: "done" }),
      {
        when: "-pass-tests",
        steps: [call("read", { path: "files.json" }), { hang: true }],
      },
      { when: "Your time for this pass is up", steps: [{ say: "REPORT: b has no test" }] },
      { when: "Task file:", steps: [{ say: "no findings" }] },
    );
    const { code, json } = await reviewHere(m, [], {
      // Six seconds, many times what the other lenses need.
      cfg: (c) => ({ ...c, engine: { ...c.engine, lens_pass_deadline_min: 0.1 } }),
    });
    expect(code, JSON.stringify(json)).toBe(0);
    const all = turns(m);
    const late = all.find((s) => s.hangs)!;
    expect(late.signals).toEqual(["SIGINT"]);
    const again = all.filter((s) => s.id === late.id && s !== late);
    expect(again.map((s) => s.heard)).toEqual([[late.message]]);
    expect(mainOf(m).results[0]!.text).toContain("REPORT: b has no test");
    await expectNothingLeft(m);
  });
});

// ---- the post, later --------------------------------------------------------------

interface GitHubStub {
  /** The credential sources and where GitHub is, for the review and for the post. */
  github: Record<string, unknown>;
  posts: { auth: string | undefined; body: { event: string; comments: unknown[] } }[];
  /** What the next POST answers; it is on the PR all the same. */
  answers: number;
  /** Hears each look at the PR's comments, before it is answered. */
  onLook?: () => void;
  /** Hears each POST, which is answered once this has settled. */
  onPost?: () => Promise<void>;
  /** Take everything off the PR again. */
  clear(): void;
}

const servers: Server[] = [];
afterAll(() => {
  for (const s of servers) s.close();
});

/** A "GitHub" on this machine's loopback: `o/r` with pull request 7, which keeps the
 * reviews posted to it and shows their comments again. */
async function gitHub(m: Machine): Promise<GitHubStub> {
  const base = join(m.dir, "github");
  const bare = join(base, "o", "r.git");
  mkdirSync(bare, { recursive: true });
  git(bare, "init", "-q", "--bare");
  git(m.repo, "push", "-q", bare, "main:refs/heads/main", "feature:refs/pull/7/head");
  git(m.repo, "remote", "add", "origin", "https://github.com/o/r.git");
  const pull = {
    title: "Add b and c",
    body: null,
    head: { sha: git(m.repo, "rev-parse", "feature") },
    base: { ref: "main", sha: git(m.repo, "rev-parse", "main") },
  };
  const onPr: unknown[] = [];
  const stub: GitHubStub = {
    github: {},
    posts: [],
    answers: 200,
    clear() {
      stub.posts.length = 0;
      onPr.length = 0;
    },
  };
  const server = createServer((req, res) => {
    let sent = "";
    req.on("data", (d: Buffer) => (sent += d.toString()));
    req.on("end", () => {
      const answer = (code: number, body: unknown): void => {
        res.writeHead(code, { "content-type": "application/json" });
        res.end(JSON.stringify(body));
      };
      const path = (req.url ?? "").split("?")[0]!;
      if (req.method === "POST" && path === "/repos/o/r/pulls/7/reviews") {
        const body = JSON.parse(sent) as GitHubStub["posts"][number]["body"];
        stub.posts.push({ auth: req.headers.authorization, body });
        onPr.push(...body.comments);
        // Slow enough that a second call finds this one still going on.
        const slowly = stub.onPost?.() ?? new Promise<void>((r) => setTimeout(r, 300));
        void slowly.then(() =>
          answer(stub.answers, { id: 1, html_url: "https://example.test/r/1" }),
        );
      } else if (path === "/repos/o/r/pulls/7") answer(200, pull);
      else if (path === "/repos/o/r/pulls/7/comments") {
        stub.onLook?.();
        answer(200, /[?&]page=1\b/.test(req.url!) ? onPr : []);
      } else answer(200, []);
    });
  });
  servers.push(server);
  await new Promise<void>((up) => server.listen(0, "127.0.0.1", up));
  stub.github = {
    apiBase: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    gitBase: base,
    env: { GITHUB_TOKEN: "tok" },
    ghAuthToken: () => null,
  };
  return stub;
}

interface Posted {
  code: number;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  json: any;
}

/** `qcr review post …` on that machine, as its config's `dry_run` has it. */
async function post(
  m: Machine,
  args: readonly string[],
  o: { github?: object; dryRun?: boolean; from?: Pick<PostVerbDeps, "own" | "host"> } = {},
): Promise<Posted> {
  const lines: string[] = [];
  const code = await runPostVerb(args, true, {
    home: join(m.runs, ".."),
    out: (l) => lines.push(l),
    now: Date.now,
    alive: processAlive,
    own: ownProcess(),
    config: () => ({
      dry_run: o.dryRun ?? false,
      github: { secrets_dir: join(m.dir, "no-secrets") },
    }),
    dryrunDir: join(m.stateHome, "review", "dryrun"),
    ...(o.github ? { github: o.github } : {}),
    ...o.from,
  });
  return { code, json: JSON.parse(lines.join("\n")) };
}

describe("a review with --to pr", () => {
  /** What the next one who asks is told of the pull request's head. */
  const next = async (m: Machine, github: object) =>
    (await reviewHere(m, ["7", "--preview"], { pr: github })).json;
  const stillToReview = async (m: Machine, github: object): Promise<void> => {
    const json = await next(m, github);
    expect(json.unchanged).toBeUndefined();
    expect(json.preview.lenses.length).toBeGreaterThan(0);
  };
  const written = main(call("lens_wave"), writes, { say: "It is written." });
  /** A detached driver's process, as far as its signals and its end go. */
  const driver = (onExit: (code: number) => void) =>
    Object.assign(new EventEmitter(), { exit: onExit }) as never as NodeJS.Process;

  // The driver lives on for as long as the engine takes to clear up, which is time enough
  // to post. MUTATION: drop the look at the signal after the round in reviewapi.ts, and the
  // one before the post: the review is on the PR, and this fails.
  it("stopped before its post, it posts and records nothing, however long the engine takes to clear up", async () => {
    const m = machine({ forgetsSlowly: true });
    m.claude.plays(main(call("lens_wave"), writes, closing), lensesDone);
    const { github, posts } = await gitHub(m);
    const exits: number[] = [];
    const proc = driver((code) => exits.push(code));
    const run = ranHere(m, ["7", "--to", "pr"], github, proc);
    await atItsClosingWords(m);
    proc.emit("SIGTERM");
    await waitFor(() => exits.length > 0, "the driver to give up on the clean-up", WAIT_MS);
    expect(exits).toEqual([130]);
    m.claude.is({ forgetsSlowly: false });
    await run;
    expect(posts).toEqual([]);
    await stillToReview(m, github);
  });

  // MUTATION: hand postAssembled the plain `gh` in reviewapi.ts, or `keep()` before the
  // post on an engine too: this fails.
  it("hears a stop until the post itself is sent", async () => {
    const m = machine();
    m.claude.plays(written, lensesDone);
    const stub = await gitHub(m);
    const stop = new AbortController();
    // The second look at the PR's comments is the post's own, right before it is sent.
    let looks = 0;
    stub.onLook = () => void (++looks === 2 && stop.abort());
    const lines: string[] = [];
    const code = await runReviewCli(
      ["7", "--to", "pr", "--engine", "claude", "--limit", "5"],
      true,
      {
        ...here(m, { cfg: sends, pr: stub.github }),
        signal: stop.signal,
        out: (l) => lines.push(l),
      },
    );
    expect(looks).toBe(2);
    expect(code).toBe(1);
    expect(JSON.parse(lines.join("\n"))).toMatchObject({ ok: false, stopped: true });
    expect(stub.posts).toEqual([]);
    await stillToReview(m, stub.github);
  });

  // The driver does not wait for GitHub's answer once it is told to stop. MUTATION: keep the
  // state only after postAssembled in reviewapi.ts: the review is on the PR and on no record,
  // so the next one pays for it again, and this fails.
  it("stopped while its post is on its way, it is on record", async () => {
    const m = machine();
    m.claude.plays(written, lensesDone);
    const stub = await gitHub(m);
    const exits: number[] = [];
    const proc = driver((code) => exits.push(code));
    let answer = (): void => {};
    stub.onPost = () => {
      proc.emit("SIGTERM");
      return new Promise((r) => (answer = r));
    };
    const run = ranHere(m, ["7", "--to", "pr"], stub.github, proc);
    await waitFor(() => exits.length > 0, "the driver to end", WAIT_MS);
    expect(exits).toEqual([130]);
    // A real driver is gone here, and never hears the answer.
    expect(stub.posts).toHaveLength(1);
    expect((await next(m, stub.github)).unchanged).toBe(true);
    answer();
    await run;
  });

  // The review is whole and paid for, and a second `--to pr` would pay for it again.
  // MUTATION: keep no post.json where the post failed (reviewapi.ts), or drop `postFailed`
  // from runPostVerb: this fails.
  it("whose post failed is kept, and posted later by its run id", async () => {
    const m = machine();
    m.claude.plays(written, lensesDone);
    const stub = await gitHub(m);
    stub.answers = 403;
    const id = await ranHere(m, ["7", "--to", "pr"], stub.github);
    const view = runView(join(m.runs, ".."), id, registry(m))!.view as Record<
      string,
      Record<string, unknown>
    >;
    expect(view).toMatchObject({ state: "failed", result: { ok: false, post: { ok: false } } });
    expect(JSON.stringify(view["result"]!["findings"])).toContain("b is wrong");
    expect(view["result"]!["post_ready"]).toMatch(/post\.json$/);
    // GitHub had turned it away: nothing of it is there.
    stub.clear();
    stub.answers = 200;
    const later = await post(m, [id], stub);
    expect(later.code, JSON.stringify(later.json)).toBe(0);
    expect(stub.posts).toHaveLength(1);
    expect(JSON.stringify(stub.posts[0]!.body)).toContain("b is wrong");
    expect((await post(m, [id], stub)).json.errors[0]).toMatch(/already posted/);
  });

  // MUTATION: drop the `keep()` after postAssembled in reviewapi.ts: this fails.
  it("is on record too where dry_run keeps it off the PR", async () => {
    const m = machine();
    m.claude.plays(written, lensesDone);
    const { github, posts } = await gitHub(m);
    const { code, json } = await reviewHere(m, ["7", "--to", "pr"], { pr: github });
    expect(code, JSON.stringify(json)).toBe(0);
    expect(json.post).toMatchObject({ ok: true, dry_run: true });
    expect(posts).toEqual([]);
    expect((await next(m, github)).unchanged).toBe(true);
  });
});

describe("qcr review post", () => {
  let m: Machine;
  let stub: GitHubStub;
  /** One finished review of pull request 7, on the engine, that posted nothing. */
  let reviewed: string;
  beforeAll(async () => {
    m = machine();
    m.claude.plays(main(call("lens_wave"), writes, { say: "The review is written." }), {
      when: "Task file:",
      steps: [{ say: "- src/a.ts:2 b is wrong" }],
    });
    stub = await gitHub(m);
    reviewed = await ranHere(m, ["7"], stub.github);
  });
  /** The same finished run once more, as another one, over a PR with nothing on it. */
  const another = (): string => {
    const id = `run-${n++}`;
    cpSync(join(m.runs, reviewed), join(m.runs, id), { recursive: true });
    const file = join(m.runs, id, "run.json");
    writeFileSync(file, JSON.stringify({ ...readJson(file), run_id: id }));
    stub.clear();
    return id;
  };

  it("posts once, on a person's word, as --to pr would have", async () => {
    const id = another();
    const { github, posts } = stub;
    // On an install that posts nothing it is recorded, and can still be posted.
    const dry = await post(m, [id], { github, dryRun: true });
    expect(dry.code, JSON.stringify(dry.json)).toBe(0);
    expect(dry.json).toMatchObject({ ok: true, run_id: id, post: { dry_run: true } });
    expect(posts).toEqual([]);
    expect(filesUnder(join(m.stateHome, "review", "dryrun"))).toHaveLength(1);

    // MUTATION: claim after the post instead of before, or without `wx`: both calls
    // post, and the PR has the review twice.
    const both = await Promise.all([post(m, [id], { github }), post(m, [id], { github })]);
    expect(both.map((p) => p.code).sort()).toEqual([0, 1]);
    expect(both.find((p) => p.code === 1)!.json.errors[0]).toMatch(/being posted by another call/);
    expect(posts).toHaveLength(1);
    expect(posts[0]).toMatchObject({ auth: "Bearer tok", body: { event: "COMMENT" } });
    expect(JSON.stringify(posts[0]!.body)).toContain("b is wrong");

    const again = await post(m, [id], { github });
    expect(again.code).toBe(1);
    expect(again.json.errors[0]).toMatch(/already posted: https:\/\/example\.test\/r\/1/);
    expect(posts).toHaveLength(1);
  });

  // The setting can change between the review and the person's answer, and a yes to a
  // recording is none to a public review.
  // MUTATION: put `post_dry_run` into the result a run prints (reviewapi.ts), or drop
  // `config` from what cmdReview hands the status: it is not what the config says now.
  // MUTATION: drop the look at `record` in runPostVerb: the review is on the PR.
  it("whether a post would only be recorded is told as it is now, and a yes to that sends nothing", async () => {
    m.claude.plays(main(call("lens_wave"), writes, { say: "It is written." }), lensesDone);
    const id = another();
    const { json } = await reviewHere(m, ["7", "--full"], { pr: stub.github });
    writeFileSync(join(m.runs, id, "output.jsonl"), `${JSON.stringify(json)}\n`);
    const told = async (): Promise<unknown> => {
      const { result } = (await status(m, id)).json();
      expect(result.post_ready).toMatch(/post\.json$/);
      return result.post_dry_run;
    };
    // As every new install is.
    expect(await told()).toBe(true);
    const recorded = await post(m, [id, "--record"], { ...stub, dryRun: true });
    expect(recorded.code, JSON.stringify(recorded.json)).toBe(0);
    expect(recorded.json.post).toMatchObject({ dry_run: true });

    const config = join(m.env["XDG_CONFIG_HOME"]!, "qcr", "default", "config.toml");
    mkdirSync(dirname(config), { recursive: true });
    try {
      writeFileSync(config, "dry_run = false\n");
      expect(await told()).toBeUndefined();
      // One that cannot be read promises no recording, and is no reason to say nothing.
      writeFileSync(config, "dry_run = \n");
      expect(await told()).toBeUndefined();
    } finally {
      rmSync(config);
    }
    const late = await post(m, ["--record", id], stub);
    expect(late.code).toBe(1);
    expect(late.json.errors[0]).toMatch(/^nothing was sent: .* dry_run is off .* Ask again/);
    expect(stub.posts).toEqual([]);
    // The claim is free again for the yes to a public one.
    expect((await post(m, [id], stub)).code).toBe(0);
    expect(stub.posts).toHaveLength(1);
  });

  // MUTATION: leave `finished` out of `observe` in reviewdetach.ts: this review can never be
  // posted, since the next one of that head finds nothing new.
  it("posts a review whose process was killed or stopped after it had printed its result", async () => {
    const id = another();
    const dir = join(m.runs, id);
    rmSync(join(dir, "exit.json"));
    const record = join(dir, "run.json");
    writeFileSync(record, JSON.stringify({ ...readJson(record), pid: 2 ** 22 + 7 }));
    const { code, json } = await post(m, [id], stub);
    expect(code, JSON.stringify(json)).toBe(0);
    expect(stub.posts).toHaveLength(1);
    const stopped = another();
    rmSync(join(m.runs, stopped, "exit.json"));
    writeFileSync(join(m.runs, stopped, "stopped.json"), JSON.stringify({ at: Date.now() }));
    expect((await post(m, [stopped], stub)).code).toBe(0);
    // Killed while it was at work, it has printed no review.
    const cut = another();
    for (const file of ["exit.json", "output.jsonl"]) rmSync(join(m.runs, cut, file));
    writeFileSync(join(m.runs, cut, "run.json"), readFileSync(record));
    expect((await post(m, [cut], stub)).json.errors[0]).toMatch(/not finished \(failed\)/);
    expect(stub.posts).toEqual([]);
  });

  // MUTATION: take only a run that ended by itself in runPostVerb, or let `printEnd` write
  // over what this run printed: what was paid for can never be posted.
  it("posts a review whose own post failed, though its clean-up was cut short", async () => {
    const own = (id: string): string => {
      const output = join(m.runs, id, "output.jsonl");
      const result = JSON.parse(readFileSync(output, "utf8"));
      const post = { ok: false, error: "HTTP 503" };
      writeFileSync(output, `${JSON.stringify({ ...result, ok: false, post })}\n`);
      rmSync(join(m.runs, id, "exit.json"));
      return id;
    };
    const stopped = own(another());
    writeFileSync(join(m.runs, stopped, "stopped.json"), JSON.stringify({ at: Date.now() }));
    // MUTATION: ask `wholeReview` alone in `observe`: it reads as stopped, and whoever is
    // told that hears of no finding and of no post that is still possible.
    expect((await status(m, stopped)).json()).toMatchObject({
      state: "failed",
      result: { post: { ok: false, error: "HTTP 503" } },
    });
    const { code, json } = await post(m, [stopped], stub);
    expect(code, JSON.stringify(json)).toBe(0);
    expect(stub.posts).toHaveLength(1);

    const failed = own(another());
    const dir = join(m.runs, failed);
    const said = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const result = readFileSync(join(dir, "output.jsonl"), "utf8").trim();
      rmSync(join(dir, "output.jsonl"));
      await runDetachedChild({
        dir,
        key: "k",
        run: (out) => (out(result), Promise.reject(new Error("EACCES"))),
      });
    } finally {
      said.mockRestore();
    }
    const again = await post(m, [failed], stub);
    expect(again.code, JSON.stringify(again.json)).toBe(0);
  });

  // What comes after the result says how the clean-up went, and never hides the review.
  // MUTATION: append the line whatever is there in reviewdetach.ts `printEnd`, or ask for
  // no exit in `observe`'s `finished`: the review is failed or stopped, nobody can post it,
  // and the next one of that head finds nothing new.
  it.each([
    [
      "whose driver fails after it",
      1,
      async (dir: string, result: string) => {
        rmSync(join(dir, "output.jsonl"));
        await runDetachedChild({
          dir,
          key: "k",
          run: (out) => {
            out(result);
            return Promise.reject(new Error("EACCES"));
          },
        });
      },
    ],
    [
      "that its watchdog kills after a stop",
      124,
      async (dir: string) => {
        let t = Date.now();
        writeFileSync(join(dir, "stopped.json"), JSON.stringify({ at: t }));
        const ended = await runWatchdog(
          { dir, key: "k", pid: 77 },
          {
            now: () => t,
            sleep: async (ms) => void (t += ms),
            alive: () => true,
            kill: () => {},
          },
        );
        expect(ended).toBe("killed");
      },
    ],
  ])("posts a review with its result printed, %s", async (_what, exit, end) => {
    const id = another();
    const dir = join(m.runs, id);
    const result = readFileSync(join(dir, "output.jsonl"), "utf8").trim();
    rmSync(join(dir, "exit.json"));
    const said = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await end(dir, result);
      expect(said).toHaveBeenCalledTimes(1);
    } finally {
      said.mockRestore();
    }
    expect(readJson(join(dir, "exit.json")).code).toBe(exit);
    expect(runView(join(m.runs, ".."), id, registry(m))?.view).toMatchObject({
      ok: true,
      state: "done",
      result: { ok: true },
    });
    const { code, json } = await post(m, [id], stub);
    expect(code, JSON.stringify(json)).toBe(0);
    expect(stub.posts).toHaveLength(1);
  });

  it("an unclear answer is said as one, and a second call repeats nothing", async () => {
    const id = another();
    stub.answers = 502;
    const unclear = await post(m, [id], stub);
    expect(unclear.code).toBe(1);
    expect(unclear.json.errors[0]).toMatch(/Check the PR: it may have been posted$/);
    expect(stub.posts).toHaveLength(1);
    stub.answers = 200;
    const second = await post(m, [id], stub);
    expect(second.code, JSON.stringify(second.json)).toBe(0);
    expect(stub.posts).toHaveLength(1);
  });

  it("a claim whose process is gone does not hold the post", async () => {
    const id = another();
    // A process that has ended: its pid is nobody's, or not one that started then.
    const pid = Number(execFileSync("sh", ["-c", "echo $$"], { encoding: "utf8" }));
    const claim = { pid, start: "0", host: hostname(), at: Date.now() };
    writeFileSync(join(m.runs, id, "posting.json"), JSON.stringify(claim));
    expect((await post(m, [id], stub)).code).toBe(0);
    expect(stub.posts).toHaveLength(1);
  });

  // In the release image each call is a container, with a pid table of its own: neither
  // sees the other's process. MUTATION: ask `own.alive` of every claim in claimPost, wherever
  // it was made: both calls post, and the PR has the review twice.
  it("two calls in two containers post once, and a claim of a dead one ends with time", async () => {
    const id = another();
    const container = (host: string): Pick<PostVerbDeps, "own" | "host"> => {
      const own = { pid: 7, start: `the start in ${host}` };
      return { host, own: { ...own, alive: (pid, start) => pid === 7 && start === own.start } };
    };
    const calls = ["one", "two"].map((h) => post(m, [id], { ...stub, from: container(h) }));
    const both = await Promise.all(calls);
    expect(both.map((p) => p.code).sort()).toEqual([0, 1]);
    expect(both.find((p) => p.code === 1)!.json.errors[0]).toMatch(
      /being posted by another call\. If that one was cut short, try again in 10 min$/,
    );
    expect(stub.posts).toHaveLength(1);

    const later = another();
    const claim = { pid: 7, start: "x", host: "gone", at: Date.now() - 11 * 60_000 };
    writeFileSync(join(m.runs, later, "posting.json"), JSON.stringify(claim));
    expect((await post(m, [later], { ...stub, from: container("one") })).code).toBe(0);
    expect(stub.posts).toHaveLength(1);
  });

  // MUTATION: in claimPost take a claim that is there no more for a dead one (`n++` in
  // place of `continue`): the first call goes on to posting.2.json, the second finds
  // posting.json free, and the PR has the review twice.
  it("a claim that is freed while two calls look at it is one's of them", async () => {
    const id = another();
    const claim = join(m.runs, id, "posting.json");
    const { pid, start } = ownProcess();
    writeFileSync(claim, JSON.stringify({ pid, start, host: hostname(), at: Date.now() }));
    // Its owner is done right after the first call has found it there.
    const { writeFileSync: write } = fs;
    let freed = false;
    fs.writeFileSync = (...args: Parameters<typeof write>): void => {
      try {
        write(...args);
      } catch (err) {
        if (args[0] === claim && !freed) {
          freed = true;
          rmSync(claim);
        }
        throw err;
      }
    };
    syncBuiltinESMExports();
    let both: Posted[];
    try {
      both = await Promise.all([post(m, [id], stub), post(m, [id], stub)]);
    } finally {
      fs.writeFileSync = write;
      syncBuiltinESMExports();
    }
    expect(freed).toBe(true);
    expect(both.map((p) => p.code).sort()).toEqual([0, 1]);
    expect(stub.posts).toHaveLength(1);
  });

  it("names its run, and that run must be a finished review of a pull request", async () => {
    // No id, as the command itself answers it: never the newest run, which may be
    // another chat's.
    const none = await review(m, ["post"]);
    expect(none.code).toBe(2);
    expect(none.json()["errors"][0]).toMatch(/post RUN_ID/);
    expect((await post(m, ["--latest"])).code).toBe(2);
    const refused = async (id: string, says: RegExp): Promise<void> => {
      const { code, json } = await post(m, [id], stub);
      expect(code).toBe(1);
      expect(json.errors[0]).toMatch(says);
    };
    await refused("nobodys-run", /no review run nobodys-run/);
    // What a run that failed, and a review of a branch, leave.
    const failed = another();
    const why = JSON.stringify({ ok: false, errors: ["no findings record"] });
    writeFileSync(join(m.runs, failed, "output.jsonl"), `${why}\n`);
    writeFileSync(join(m.runs, failed, "exit.json"), JSON.stringify({ code: 1, at: Date.now() }));
    await refused(failed, /not finished \(failed\)/);
    // A finished run that kept nothing for later: why depends on what it did instead.
    const without = (more: object): string => {
      const id = another();
      const output = join(m.runs, id, "output.jsonl");
      const { post_ready: _, ...result } = JSON.parse(readFileSync(output, "utf8"));
      writeFileSync(output, `${JSON.stringify({ ...result, ...more })}\n`);
      return id;
    };
    await refused(without({}), /not of a pull request/);
    await refused(without({ unchanged: true }), /nothing new to review/);
    await refused(without({ post: { ok: true, posted: 1, url: null } }), /already posted when it/);
    // MUTATION: ask only for `post.ok` in runPostVerb: a review that dry_run kept off the
    // PR is said to be on it.
    const recorded = { ok: true, posted: 0, dry_run: true, recorded: "dryrun/1.json" };
    await refused(without({ post: recorded }), /not posted, since dry_run was on.*run the review/);
    expect(stub.posts).toEqual([]);
  });
});
