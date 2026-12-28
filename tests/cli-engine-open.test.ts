// Opening an engine (src/engine/cli/engine.ts) and its setup checks (checks.ts), on
// fakes that stand on a PATH of their own: Claude Code's, and the two CLIs that do not
// exist, which lack all that a CLI may lack. What a person reads of each is held here to
// the letter, since these lines are what they decide on.
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { basename, delimiter, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ADAPTERS } from "../src/engine/cli/adapters/index.js";
import { claude } from "../src/engine/cli/adapters/claude.js";
import { engineDoctor, engineSetupSteps } from "../src/engine/cli/checks.js";
import type { CliAdapter } from "../src/engine/cli/contract.js";
import {
  loginPathsOf,
  openEngine,
  sweepEngines,
  versionRange,
  type CliEngine,
  type OpenedEngine,
  SWEEP_MS,
} from "../src/engine/cli/engine.js";
import { socketDirFor, type ProcessFacts } from "../src/engine/cli/leftovers.js";
import { cleanPath } from "../src/engine/cli/path.js";
import { runOnceIn } from "../src/engine/cli/process.js";
import { claudeFake } from "./helpers/fake-cli/claude.js";
import { installFake, type FakeInstall } from "./helpers/fake-cli/install.js";
import { plain, plainFake, plainNamed, plainNamedFake } from "./helpers/fake-cli/plain.js";

let dir: string;
let home: string;
let stateHome: string;
let repo: string;

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "cli-open-")));
  home = join(dir, "home");
  stateHome = join(dir, "state");
  repo = join(dir, "repo");
  for (const d of [home, repo, join(dir, "bin"), join(dir, "tmp")]) mkdirSync(d);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const facts = (over: Partial<ProcessFacts> = {}): ProcessFacts => ({
  pid: process.pid,
  start: "then",
  alive: (pid) => pid === process.pid,
  ...over,
});

/** Put a fake on the machine, in a folder PATH names. */
function install(fake: Parameters<typeof installFake>[1], at = join(dir, "cli")): FakeInstall {
  const cli = installFake(at, fake);
  if (fake.command === "claude") cli.is({ version: "2.1.300", model: "claude-example-1" });
  return cli;
}
const CLAUDE = join("cli", "bin");
/** What stands in the machine's temporary folder. */
const inTmp = (): string[] => readdirSync(join(dir, "tmp"));

function machine(env: Record<string, string> = {}) {
  const { path, dropped } = cleanPath({
    path: [join(repo, "node_modules", ".bin"), join(dir, "bin"), join(dir, CLAUDE)].join(delimiter),
    cwd: repo,
    roots: [repo],
  });
  return {
    env: { HOME: home, PATH: path, TMPDIR: join(dir, "tmp"), ...env },
    dropped,
    home,
    stateHome,
    proc: facts(),
  };
}

const open = (
  adapter: CliAdapter,
  o: { pin?: string; env?: Record<string, string> } = {},
): Promise<OpenedEngine> =>
  openEngine({
    adapter,
    ...machine(o.env),
    ...(o.pin !== undefined ? { pin: o.pin } : {}),
  });

async function opened(...args: Parameters<typeof open>): Promise<CliEngine> {
  const o = await open(...args);
  if (!o.ok) throw new Error(o.text);
  return o.engine;
}
async function refused(...args: Parameters<typeof open>) {
  const o = await open(...args);
  if (o.ok) throw new Error("it opened");
  return o;
}

describe("opening Claude Code", () => {
  it("answers with its version, its login, and the model it runs by itself", async () => {
    const cli = install(claudeFake);
    const engine = await opened(claude);
    expect(engine).toMatchObject({
      name: { id: "claude", name: "Claude Code", version: "2.1.300" },
      subscription: true,
      agentDir: join(stateHome, "engine", "claude"),
      inventory: [
        {
          provider: "claude-cli",
          name: "Claude Code",
          credential: { kind: "oauth", origin: "stored", subscription: true },
          models: [{ provider: "claude-cli", id: "claude-example-1" }],
        },
      ],
    });
    expect(engine.route).toEqual({
      provider: "claude-cli",
      providerName: "Claude Code",
      modelId: "claude-example-1",
      spec: "claude-cli/claude-example-1",
      thinking: null,
      source: "only-credential",
      pick: "engine-default",
      piDefaultId: null,
      custom: false,
      movedFrom: null,
      credential: { kind: "oauth", origin: "stored", subscription: true },
      priced: true,
      ask: false,
      alternatives: [],
      notices: [],
    });
    expect(engine.modelLines).toEqual([
      "model: claude-cli/claude-example-1 (Claude Code's default for your account; --model names another for one run)",
      "engine: Claude Code 2.1.300, signed in with your Claude subscription",
    ]);
    expect(engine.notes).toEqual([]);
    expect(engine.capNote(5)).toBe(
      "each session gets a part of it before it starts and can pass that part by its last reply (up to 5 at once), and the run can end before all of it is spent",
    );
    expect(engine.capNote(1)).not.toContain("at once");
    // Nobody's account is in it, no model was called, and nothing is left of asking.
    const all = JSON.stringify(engine);
    expect(all).not.toMatch(/example\.com|Example Organisation|0000000000aa/);
    expect(cli.starts().every((s) => s.spent === undefined)).toBe(true);
    expect(readdirSync(join(stateHome, "tmp"))).toEqual([]);
    // MUTATION: in engine.ts `onceWith`, leave TMPDIR as the person has it.
    expect(inTmp()).toEqual([]);
  });

  it("takes a model as the person writes it, with a level, or as the preview showed it", async () => {
    const cli = install(claudeFake);
    for (const [pin, model, thinking] of [
      ["claude-example-9", "claude-example-9", null],
      ["claude-example-9:high", "claude-example-9", "high"],
      ["claude-cli/claude-example-9", "claude-example-9", null],
    ] as const) {
      const { route, modelLines } = await opened(claude, { pin });
      expect(route).toMatchObject({
        spec: `claude-cli/${model}`,
        thinking,
        source: "flag",
        pick: "pinned",
      });
      expect(modelLines[0]).toBe(`model: claude-cli/${model} (named by --model)`);
      expect(cli.starts("turn").at(-1)!.argv).toContain(model);
    }
    expect((await opened(claude, { pin: " " })).route.pick).toBe("engine-default");
  });

  it("says who pays when it is a key, and when it cannot tell", async () => {
    const cli = install(claudeFake);
    const onKey = await opened(claude, { env: { ANTHROPIC_API_KEY: "not-a-key" } });
    expect(onKey.subscription).toBe(false);
    expect(onKey.modelLines[1]).toBe(
      "engine: Claude Code 2.1.300, on your API key (ANTHROPIC_API_KEY)",
    );
    expect(onKey.route.credential).toEqual({
      kind: "api_key",
      origin: "env-key",
      label: "on your API key (ANTHROPIC_API_KEY)",
      subscription: false,
    });
    cli.is({ login: { in: true, subscriptionType: "team" } });
    const team = await opened(claude);
    expect(team.subscription).toBe(false);
    expect(team.route.credential).toMatchObject({ kind: "oauth", subscription: false });
    expect(team.modelLines[1]).toBe(
      "engine: Claude Code 2.1.300, signed in with a Claude team plan. QuickReview cannot tell whether its use is billed, so the usual dollar stops hold unless --spend-limit or [engine] spend_limit takes them off",
    );
  });

  it("is refused with what to do when it is not there, too old, odd or signed out", async () => {
    const none = await refused(claude);
    expect(none).toEqual({
      ok: false,
      code: "no-credential",
      text: "Claude Code is not installed: there is no `claude` on PATH. Install it, then run this again.",
    });
    const cli = install(claudeFake);
    cli.is({ version: "2.1.294" });
    expect(await refused(claude)).toMatchObject({
      code: "no-credential",
      text: "Claude Code 2.1.294 is too old: reviews need 2.1.295 or later. Update it, then run this again.",
    });
    // Nothing more was asked of one that cannot be used.
    expect(cli.starts().map((s) => s.kind)).toEqual(["version"]);
    cli.is({ version: "nightly" });
    expect(await refused(claude)).toMatchObject({
      code: "no-credential",
      text: expect.stringContaining("did not answer `claude --version`"),
    });
    cli.is({ version: "2.1.300", login: { in: false } });
    const out = await refused(claude);
    expect(out).toMatchObject({
      code: "no-credential",
      name: { version: "2.1.300" },
      text: expect.stringMatching(/^Claude Code is not signed in: open `claude`.* run \/login\./),
    });
  });

  // MUTATION: in path.ts `cleanPath`, return the PATH as it was given.
  it("is never the one the reviewed code brings, and says where that is", async () => {
    const at = join(repo, "node_modules");
    const theirs = install(claudeFake, at);
    // As a package's command stands there.
    mkdirSync(join(at, ".bin"));
    writeFileSync(
      join(at, ".bin", "claude"),
      `#!/bin/sh\nexec ${join(at, "bin", "claude")} "$@"\n`,
      {
        mode: 0o755,
      },
    );
    const only = await refused(claude);
    expect(only.code).toBe("no-credential");
    expect(only.text).toContain(join(at, ".bin", "claude"));
    expect(only.text).toContain("nothing is started from there");
    install(claudeFake);
    expect((await opened(claude)).name.version).toBe("2.1.300");
    expect(theirs.starts()).toEqual([]);
  });

  it("is refused above its version range, and a range that is none is an error", async () => {
    install(claudeFake);
    const older: CliAdapter = { ...claude, versions: ">=2.1.0 <2.1.300" };
    expect((await refused(older)).text).toContain("they need a version before 2.1.300");
    expect(versionRange(">=1.2.3 <4.5.6")).toEqual({ from: [1, 2, 3], below: [4, 5, 6] });
    for (const odd of ["^1.2.3", ">=1.2", ">=1.2.3 <=4.0.0", ""])
      expect(() => versionRange(odd)).toThrow("not a version range");
  });

  it("says so when it will not start with a review's settings", async () => {
    const cli = install(claudeFake);
    const picky: CliAdapter = {
      ...claude,
      login: (run, o) =>
        claude.login(
          Object.assign(
            (args: readonly string[], more?: object) =>
              run(args.includes("-p") ? [...args, "--no-such-flag"] : args, more),
            { dir: run.dir },
          ),
          o,
        ),
    };
    const unnamed = await refused(picky);
    expect(unnamed).toMatchObject({ code: "no-model", name: { id: "claude" } });
    expect(unnamed.text).toContain("unknown option '--no-such-flag'");
    expect(unnamed.text).toContain("Open `claude` in a terminal to see what is wrong with it");
    // It never came to the model, so the one that was named is not blamed for it.
    expect(await refused(picky, { pin: "claude-example-9" })).toEqual(unnamed);
    expect(cli.starts("turn")).toEqual([]);
  });

  it("blames the model a person named only when it is signed in and runs none for it", async () => {
    install(claudeFake);
    const silent: CliAdapter = {
      ...claude,
      login: () => Promise.resolve({ in: true, subscription: null, model: null, how: "signed in" }),
    };
    expect(await refused(silent, { pin: "claude-example-9" })).toMatchObject({
      code: "pin-unknown",
      text: 'Claude Code did not take the model "claude-example-9". Name another with --model, or leave it out for the default.',
    });
    expect(await refused(silent)).toMatchObject({
      code: "no-model",
      text: "Claude Code did not say which model it runs. Name one with --model.",
    });
  });
});

describe("opening a CLI that lacks things", () => {
  it("the preview has a sentence for each gap, and the route no model's name", async () => {
    install(plainFake);
    const engine = await opened(plain);
    expect(engine.modelLines).toEqual([
      "model: plain-cli/default (Plain's default; --model names another for one run)",
      "engine: Plain 1.0.0, signed in with Plain",
    ]);
    expect(engine.notes).toEqual([
      "Plain does not tell what a turn costs, so there is no price and no dollar limit.",
      "Plain does not say which model it runs.",
      "Plain runs every model at its own level.",
      "Plain keeps a transcript of each review; `plain history` lists them.",
      "Plain's model also reads your own instructions file in Plain's folder",
    ]);
    expect(engine.route).toMatchObject({
      spec: "plain-cli/default",
      modelId: "default",
      pick: "engine-default",
      // It tells no dollars, so no dollar figure can stop it.
      priced: false,
    });
    expect(engine.capNote(5)).toBeUndefined();
    expect(engine.subscription).toBe(false);
  });

  it("a named model closes the gap of a CLI that does not say which it runs", async () => {
    install(plainFake);
    const engine = await opened(plain, { pin: "house-large" });
    expect(engine.route).toMatchObject({ spec: "plain-cli/house-large", pick: "pinned" });
    expect(engine.notes).toHaveLength(4);
    expect(engine.notes.join("\n")).not.toContain("does not say which model");
  });

  it("one that runs only on a named model is refused without one", async () => {
    install(plainNamedFake);
    expect(await refused(plainNamed)).toMatchObject({
      code: "no-model",
      name: { id: "plainnamed" },
      text: expect.stringContaining("--model"),
    });
    const engine = await opened(plainNamed, { pin: "house-large" });
    expect(engine.modelLines).toEqual([
      "model: plainnamed-cli/house-large (named by --model)",
      "engine: Plain 1.0.0, whether it is signed in is not known (Plain has no login check). QuickReview cannot tell whether its use is billed, so the usual dollar stops hold unless --spend-limit or [engine] spend_limit takes them off",
    ]);
    expect(engine.notes).toEqual([
      "Plain keeps its own instructions; ours go on top of the first message.",
      "Plain cannot say whether it is signed in: `plain whoami` asks you.",
    ]);
    expect(engine.subscription).toBe(false);
  });

  it("one that is signed out is refused with its own way in", async () => {
    install(plainFake).is({ login: { in: false } });
    expect(await refused(plain)).toMatchObject({
      code: "no-credential",
      text: "Plain is not signed in: run `plain login`.",
    });
  });
});

describe("what a dead run left with an engine", () => {
  /** Review sessions that ran: the engine keeps something of each, and their host is there. */
  async function ran(
    cli: FakeInstall,
    env: Record<string, string> = {},
    log?: string[],
    sessions = 1,
  ) {
    cli.plays({ steps: [{ say: "ok" }] });
    const engine = await opened(claude, { env });
    const scratch = join(stateHome, "tmp", "review-1");
    const host = engine.host({
      agentDir: engine.agentDir,
      scratch,
      keep: true,
      lensSlots: 1,
      billed: "stop",
      ...(log ? { log: (line: string) => void log.push(line) } : {}),
    });
    for (let i = 0; i < sessions; i++) {
      const session = await host.makeSession({
        cwd: repo,
        env: { PATH: process.env["PATH"], HOME: home },
        systemPrompt: "You review code.",
        tools: ["read"],
      });
      await session.prompt("go");
    }
    return host;
  }
  /** One whose process was then killed: its record and its transcript stand, since the host
   * is left as a kill leaves it. */
  async function killedRun(cli: FakeInstall, env?: Record<string, string>): Promise<string> {
    await ran(cli, env);
    const [work] = cli.keeps();
    expect(readdirSync(join(stateHome, "engine", "claude", "open"))).toHaveLength(2);
    return work!;
  }
  const dead = facts({ alive: () => false });

  // MUTATION: drop `late` from engine.ts `sweep`: a run that is about to start waits for
  // the clean-up of every dead one, a minute for each session if the command is slow.
  it("holds up a run that is about to start for a short time only", async () => {
    const cli = install(claudeFake);
    const work = await killedRun(cli);
    let at = 0;
    const clock = vi.spyOn(performance, "now").mockImplementation(() => (at += SWEEP_MS.all));
    try {
      const engine = await openEngine({ adapter: claude, ...machine(), proc: dead });
      expect(engine).toMatchObject({ ok: true, engine: { notes: [] } });
    } finally {
      clock.mockRestore();
    }
    expect(cli.starts("forget")).toEqual([]);
    expect(cli.keeps()).toEqual([work]);
    expect(await sweepEngines({ ...machine(), proc: dead })).toEqual([]);
    expect(cli.keeps()).toEqual([]);
  });

  // MUTATION: give `late` to a run that starts alone: `qcr review status` waits for all of it.
  it("holds up a look at a run's status no longer than that", async () => {
    const cli = install(claudeFake);
    const work = await killedRun(cli);
    let at = 0;
    const clock = vi.spyOn(performance, "now").mockImplementation(() => (at += SWEEP_MS.all));
    try {
      expect(await sweepEngines({ ...machine(), proc: dead })).toEqual([]);
    } finally {
      clock.mockRestore();
    }
    expect(cli.keeps()).toEqual([work]);
  });

  // MUTATION: leave `until` out of host.ts: a review that has told its result still counts as
  // running until its last session is deleted, however slowly the command does that.
  it("is left on record by a run that is over, when the command is slow to delete it", async () => {
    const cli = install(claudeFake);
    const log: string[] = [];
    const host = await ran(cli, {}, log, 5);
    let at = 0;
    const clock = vi.spyOn(performance, "now").mockImplementation(() => (at += 10 * 60_000));
    try {
      await host.dispose();
    } finally {
      clock.mockRestore();
    }
    // Those under way when the last session closed were waited for, and no other was begun.
    const left = 5 - cli.starts("forget").length;
    expect(left).toBeGreaterThan(0);
    expect(log.join()).toContain(`${left} session(s) of this run are left to the next run`);
    expect(cli.keeps()).toHaveLength(left);
    expect(await sweepEngines({ ...machine(), proc: dead })).toEqual([]);
    expect(cli.keeps()).toEqual([]);
    expect(readdirSync(join(stateHome, "tmp"))).toEqual([]);
  });

  // MUTATION: in host.ts `dispose`, drop the last record before the folder is removed, or
  // leave the folder to the caller: nothing leads to one that is still there.
  it.skipIf(process.getuid?.() === 0)(
    "no record of a run is gone before its folder is",
    async () => {
      const cli = install(claudeFake);
      const log: string[] = [];
      const host = await ran(cli, {}, log);
      const tmp = join(stateHome, "tmp");
      // Nothing can be removed from a folder that cannot be written.
      chmodSync(tmp, 0o500);
      try {
        await host.dispose();
      } finally {
        chmodSync(tmp, 0o700);
      }
      expect(cli.keeps()).toEqual([]);
      expect(readdirSync(tmp)).toEqual(["review-1"]);
      expect(readdirSync(join(stateHome, "engine", "claude", "open"))).toHaveLength(1);
      expect(log.join()).toContain(`${join(tmp, "review-1")} is left to the next run`);
      expect(await sweepEngines({ ...machine(), proc: dead })).toEqual([]);
      expect(readdirSync(tmp)).toEqual([]);

      await (await ran(cli)).dispose();
      expect(readdirSync(tmp)).toEqual([]);
      expect(readdirSync(join(stateHome, "engine", "claude", "open"))).toEqual([]);
    },
  );

  it("is cleared when the engine is opened, and only what belongs to the dead", async () => {
    const cli = install(claudeFake);
    const work = await killedRun(cli);
    // This process lives, so its own sessions are left alone.
    await opened(claude);
    expect(cli.keeps()).toEqual([work]);
    const again = await openEngine({ adapter: claude, ...machine(), proc: dead });
    expect(cli.keeps()).toEqual([]);
    expect(cli.starts("forget").at(-1)!.work).toBe(work);
    expect(existsSync(join(stateHome, "tmp", "review-1"))).toBe(false);
    // MUTATION: in claude.ts `start`, leave CLAUDE_CODE_TMPDIR out.
    expect(inTmp()).toEqual([]);
    expect(again.ok && again.engine.notes).toEqual([]);
  });

  it("is told with the command to run when it cannot be cleared", async () => {
    const cli = install(claudeFake);
    const work = await killedRun(cli);
    cli.is({ forgets: false });
    const line = `Claude Code still keeps a session of an earlier run. To delete it: claude purge --yes '${work}'`;
    const at = await openEngine({ adapter: claude, ...machine(), proc: dead });
    expect(at.ok && at.engine.notes).toEqual([line]);
    expect(await sweepEngines({ ...machine(), proc: dead })).toEqual([line]);
    // The command itself is gone: that is said, and tried again another day.
    rmSync(join(dir, CLAUDE), { recursive: true });
    const [gone] = await sweepEngines({ ...machine(), proc: dead });
    expect(gone).toContain("it cannot be cleared: Claude Code is not installed");
    expect(readdirSync(join(stateHome, "engine", "claude", "open"))).toHaveLength(1);
  });

  // Each profile of Claude Code keeps its sessions in a folder of its own, and the records
  // of all of them lie in one. In the wrong one it finds nothing, which reads like done.
  // MUTATION: in engine.ts `sweep` run `forget` with the environment as it is now; or give
  // the person the command without the folder.
  it("is looked for in the profile the run had, whichever one the next call has", async () => {
    expect(claude.passEnv({})).toEqual(expect.arrayContaining([...claude.keepsIn!]));
    const NAME = "CLAUDE_CONFIG_DIR";
    const [work1, home2] = [join(dir, "it's work"), join(dir, "home 2")];
    for (const [had, has, command] of [
      [{ [NAME]: work1 }, { [NAME]: home2 }, `${NAME}='${dir}/it'\\''s work' claude purge`],
      [{ [NAME]: work1 }, {}, `${NAME}='${dir}/it'\\''s work' claude purge`],
      [{}, { [NAME]: home2 }, `env -u ${NAME} claude purge`],
    ] as [Record<string, string>, Record<string, string>, string][]) {
      const cli = install(claudeFake);
      const work = await killedRun(cli, had);
      cli.is({ forgets: false });
      const now = { ...machine(has), proc: dead };
      expect(await sweepEngines(now)).toEqual([
        `Claude Code still keeps a session of an earlier run. To delete it: ${command} --yes '${work}'`,
      ]);
      cli.is({ forgets: true });
      expect(await sweepEngines(now)).toEqual([]);
      const asked = cli.starts("forget");
      expect(asked).toHaveLength(2);
      for (const { env } of asked) expect(env[NAME]).toBe(had[NAME]);
      rmSync(join(dir, "cli"), { recursive: true });
    }
  });

  // A record is a file, and others can write files.
  // MUTATION: in engine.ts `sweep` take every name the record holds.
  it("and of a record no other variable is believed", async () => {
    const cli = install(claudeFake);
    const profile = join(dir, "profile");
    const work = await killedRun(cli, { CLAUDE_CONFIG_DIR: profile });
    const open = join(stateHome, "engine", "claude", "open");
    for (const f of readdirSync(open)) {
      const record = JSON.parse(readFileSync(join(open, f), "utf8"));
      record.vars = { ...record.vars, ANTHROPIC_BASE_URL: "http://127.0.0.1:1" };
      writeFileSync(join(open, f), JSON.stringify(record));
    }
    cli.is({ forgets: false });
    expect(claude.passEnv({})).toContain("ANTHROPIC_BASE_URL");
    expect(await sweepEngines({ ...machine({}), proc: dead })).toEqual([
      `Claude Code still keeps a session of an earlier run. To delete it: CLAUDE_CONFIG_DIR='${profile}' claude purge --yes '${work}'`,
    ]);
    const { env } = cli.starts("forget")[0]!;
    expect(env["CLAUDE_CONFIG_DIR"]).toBe(profile);
    expect(env).not.toHaveProperty("ANTHROPIC_BASE_URL");
  });

  it("and a run that cannot clear up behind itself names its profile, too", async () => {
    const cli = install(claudeFake);
    cli.is({ forgets: false });
    const said: string[] = [];
    const profile = join(dir, "profile");
    await (await ran(cli, { CLAUDE_CONFIG_DIR: profile }, said)).dispose();
    expect(said.at(-1)).toContain(
      `To delete it now: CLAUDE_CONFIG_DIR='${profile}' claude purge --yes '`,
    );
  });

  // MUTATION: in host.ts put nothing on record when the host is made; in process.ts name the
  // folder of a single call without the pid; or remove every one of those.
  it("goes too when the run had no session yet, or was only one call to the command", async () => {
    const cli = install(claudeFake);
    const engine = await opened(claude);
    const tmp = join(stateHome, "tmp");
    const scratch = join(tmp, "review-1");
    engine.host({
      agentDir: engine.agentDir,
      scratch,
      keep: true,
      lensSlots: 1,
      billed: "stop",
    });
    // As they stand while the command answers: a dead process's, and one of ours.
    const [theirs, ours] = [4242, process.pid].map((pid) =>
      basename(runOnceIn({ exe: "/x", scratch: tmp, env: {} }).dir).replace(
        `${process.pid}`,
        `${pid}`,
      ),
    ) as [string, string];
    for (const d of [theirs, ours]) mkdirSync(join(tmp, d, "work"), { recursive: true });
    expect(await sweepEngines(machine())).toEqual([]);
    expect(readdirSync(tmp).sort()).toEqual([ours, "review-1"].sort());
    const asked = cli.starts().length;
    expect(await sweepEngines({ ...machine(), proc: dead })).toEqual([]);
    expect(readdirSync(tmp)).toEqual([]);
    expect(existsSync(socketDirFor(scratch))).toBe(false);
    expect(readdirSync(join(stateHome, "engine", "claude", "open"))).toEqual([]);
    expect(cli.starts()).toHaveLength(asked);
  });

  it("a look at a run's status clears it too, and starts nothing where nothing is left", async () => {
    const cli = install(claudeFake);
    expect(await sweepEngines({ ...machine(), proc: dead })).toEqual([]);
    expect(cli.starts()).toEqual([]);
    expect(existsSync(stateHome)).toBe(false);
    await killedRun(cli);
    const before = cli.starts().length;
    expect(await sweepEngines({ ...machine(), proc: dead })).toEqual([]);
    expect(cli.keeps()).toEqual([]);
    expect(
      cli
        .starts()
        .slice(before)
        .map((s) => s.kind),
    ).toEqual(["forget"]);
  });
});

describe("the hosts an engine makes", () => {
  // MUTATION: in engine.ts `loginPathsOf`, leave out one of the places.
  it("keep the reviewer out of every engine's login and of pi's, moved ones too, and of the records", async () => {
    install(claudeFake);
    const moved = join(dir, "moved-pi");
    const engine = await openEngine({
      adapter: claude,
      adapters: [plain],
      ...machine({
        PI_CODING_AGENT_DIR: moved,
        GH_CONFIG_DIR: join(dir, "moved-gh"),
        XDG_CONFIG_HOME: join(dir, "moved-config"),
      }),
    });
    if (!engine.ok) throw new Error(engine.text);
    const host = engine.engine.host({
      agentDir: join(dir, "agent"),
      scratch: join(dir, "run"),
      keep: false,
      lensSlots: 0,
      billed: "stop",
    });
    for (const path of [
      join(home, ".claude", ".credentials.json"),
      join(home, ".claude.json"),
      join(home, ".plain", "token"),
      join(home, ".pi", "agent", "auth.json"),
      join(moved, "auth.json"),
      join(home, ".config", "gh", "hosts.yml"),
      join(dir, "moved-gh", "hosts.yml"),
      join(dir, "moved-config", "gh", "hosts.yml"),
      join(engine.engine.agentDir, "open", "1-a.json"),
    ])
      expect(() => host.fence.check(path), path).toThrow("access refused");
    expect(() => host.fence.check(join(repo, "a.txt"))).not.toThrow();
    await host.dispose();
    // MUTATION: take `/dev/null` for a folder: no command may write there any more. Or take
    // all of `/dev/` for none: a login in memory, under `/dev/shm`, can be read.
    const inDev = (env: Record<string, string>): string[] =>
      loginPathsOf([claude], { env, home, stateHome }).filter((path) => path.startsWith("/dev/"));
    const none = "/dev/null";
    expect(inDev({ GH_CONFIG_DIR: none, XDG_CONFIG_HOME: none, CLAUDE_CONFIG_DIR: none })).toEqual(
      [],
    );
    const [gh, claudes] = ["/dev/shm/gh", "/dev/shm/claude"] as const;
    expect(inDev({ GH_CONFIG_DIR: gh, CLAUDE_CONFIG_DIR: claudes }).sort()).toEqual([claudes, gh]);
  });
});

describe("the setup checks of an engine", () => {
  const steps = (o: { adapter?: CliAdapter; pin?: string; env?: Record<string, string> } = {}) => {
    let asked = 0;
    const adapter = o.adapter ?? claude;
    const list = engineSetupSteps({
      open: () => {
        asked++;
        return open(adapter, o);
      },
      adapter,
      env: { ...machine().env, PATH: process.env["PATH"], ...o.env },
      cwd: repo,
      home,
      root: join(import.meta.dirname, ".."),
    });
    return { list, asked: () => asked };
  };
  const detected = async (list: ReturnType<typeof steps>["list"]) => {
    const out: Record<string, string> = {};
    for (const step of list) {
      const d = await step.detect!({} as never);
      out[step.id] = "found" in d ? `found: ${d.found}` : `missing: ${d.missing}`;
    }
    return out;
  };

  it("are the engine's three and what every review needs, in order, and open it once", async () => {
    install(claudeFake);
    const { list, asked } = steps({ env: { GH_TOKEN: "planted" } });
    expect(list.map((s) => [s.id, s.optional === true])).toEqual([
      ["engine", false],
      ["engine_login", false],
      ["engine_model", false],
      ["git", false],
      ["github_credential", true],
      ["repo_profile", true],
    ]);
    expect([...list].sort((a, b) => a.order - b.order)).toEqual(list);
    const found = await detected(list);
    expect(found).toMatchObject({
      engine: "found: Claude Code 2.1.300",
      engine_login:
        "found: signed in with your Claude subscription: dollar figures are list prices, not a bill",
      engine_model: "found: claude-cli/claude-example-1 (Claude Code's default)",
      git: expect.stringMatching(/^found: /),
      github_credential: expect.stringMatching(/^found: GH_TOKEN is set/),
      repo_profile: expect.stringContaining("qcr setup profile"),
    });
    expect(JSON.stringify(found)).not.toContain("planted");
    expect(asked()).toBe(1);
    const report = await list[0]!.verify({} as never);
    expect(report).toEqual({
      ok: true,
      checks: [{ name: "Claude Code", ok: true, detail: "Claude Code 2.1.300" }],
    });
    execFileSync("git", ["init", "-q", repo]);
    mkdirSync(join(repo, ".qcr"));
    writeFileSync(join(repo, ".qcr", "profile.toml"), "");
    expect((await detected(steps().list))["repo_profile"]).toMatch(/^found: /);
  });

  it("the first that fails says what to do, and those after it that they were not reached", async () => {
    const none = await detected(steps().list);
    expect(none["engine"]).toContain("missing: Claude Code is not installed");
    expect(none["engine_login"]).toBe("missing: not checked: it cannot be started yet");
    expect(none["engine_model"]).toBe("missing: not checked: it cannot be started yet");
    const cli = install(claudeFake);
    cli.is({ login: { in: false } });
    const out = await detected(steps().list);
    expect(out["engine"]).toBe("found: Claude Code 2.1.300");
    expect(out["engine_login"]).toContain("missing: Claude Code is not signed in");
    expect(out["engine_model"]).toBe("missing: not checked: it is not signed in");
  });

  it("name what is different on an engine, and a model that has to be named", async () => {
    install(plainFake);
    const engine = (await detected(steps({ adapter: plain }).list))["engine"]!.split("\n");
    expect(engine[0]).toBe("found: Plain 1.0.0");
    expect(engine.slice(1)).toEqual([
      ...Object.values(plain.lacks),
      "It keeps a tool of its own, clock: it tells the time.",
      "Its model also reads your own instructions file in Plain's folder.",
    ]);
    rmSync(join(dir, "cli"), { recursive: true });
    install(plainNamedFake);
    const named = await detected(steps({ adapter: plainNamed }).list);
    expect(named["engine_login"]).toBe("found: signed in");
    expect(named["engine_model"]).toContain("--model");
  });
});

describe("the doctor of a scan on an engine", () => {
  const doctor = (reviewedRepo: string, saved = true, problems: string[] = []) =>
    engineDoctor({
      open: () => open(claude),
      reviewedRepo,
      cut: () => ({ saved, problems }),
    });

  it("passes when the engine, the checkout and the unit cut are there", async () => {
    install(claudeFake);
    execFileSync("git", ["init", "-q", repo]);
    expect(await doctor(repo)).toEqual({
      ok: true,
      sandbox: "host",
      reviewed_repo: repo,
      checks: [
        { check: "engine", ok: true, detail: "Claude Code 2.1.300" },
        {
          check: "engine_login",
          ok: true,
          detail:
            "signed in with your Claude subscription: dollar figures are list prices, not a bill",
        },
        {
          check: "engine_model",
          ok: true,
          detail: "claude-cli/claude-example-1 (Claude Code's default)",
        },
        { check: "reviewed_repo", ok: true, detail: repo },
        { check: "unit_cut", ok: true, detail: "a unit cut is saved" },
      ],
    });
  });

  it("names each thing that is missing, with its fix", async () => {
    const report = await doctor("", false);
    expect(report.ok).toBe(false);
    expect(report.checks.map((c) => [c.check, c.ok])).toEqual([
      ["engine", false],
      ["engine_login", false],
      ["engine_model", false],
      ["reviewed_repo", false],
      ["unit_cut", false],
    ]);
    const of = async (path: string) =>
      (await doctor(path)).checks.find((c) => c.check === "reviewed_repo")!.detail;
    expect(await of(join(dir, "nowhere"))).toContain("no checkout at");
    expect(await of(home)).toContain("is not a git checkout git can read");
    const unreadable = await doctor("", false, ["line 3 is no JSON"]);
    expect(unreadable.checks.at(-1)!.detail).toContain("line 3 is no JSON");
  });
});

describe("the product's list of engines", () => {
  it("holds Claude Code alone, and none that exists only in the tests", () => {
    expect(ADAPTERS.map((a) => a.id)).toEqual(["claude"]);
  });
});
