// `qcr scan --engine claude` from the unit cut to the findings (src/scancli.ts), over
// a fake `claude` that speaks the real one's lines and our real tool server
// (tests/helpers/fake-cli/). The built `qcr` runs in processes of its own, detached
// driver and all, on a machine made for the test (tests/helpers/engine-world.ts).
// What is held here: the scan's plan, ledger and findings are the ones every scan
// has, whatever runs its cases; a plan that is used up ends the run with its reason
// and the next start goes on from the ledger; and where cases cost money, they never
// spend more than the limit in sum.
import { execFileSync } from "node:child_process";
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
import { delimiter, join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { socketDirFor } from "../src/engine/cli/leftovers.js";
import {
  alive,
  engineWorld,
  FAKE_VERSION,
  git,
  type EngineWorld,
  type Ran,
} from "./helpers/engine-world.js";
import type { FakeScript, FakeStart, FakeStep } from "./helpers/fake-cli/install.js";
import { validate } from "./helpers/json-schema-lite.js";
import { waitFor } from "./helpers/wait-for.js";

const SCHEMA = JSON.parse(
  readFileSync(join(import.meta.dirname, "..", "schemas", "scan-result.v2.json"), "utf8"),
) as Record<string, unknown>;

const tmp = mkdtempSync(join(tmpdir(), "scan-engine-"));
const UNITS = ["app", "lib", "web"] as const;
type Unit = (typeof UNITS)[number];

/** One unit's only file: four lines, the third of them wrong. */
const source = (unit: Unit, version: number): string =>
  `export const ${unit} = ${version};\nexport function f_${unit}(x: number) {\n  return x / 0;\n}\n`;

interface Machine extends EngineWorld {
  repo: string;
  /** `qcr scan … --json` in the repository, held to its schema. */
  asked(...args: readonly string[]): Promise<Ran>;
  /** The same with `--engine claude`. */
  scan(...args: readonly string[]): Promise<Ran>;
  /** Commit another text of these units: nothing has read that yet. */
  write(...units: Unit[]): void;
  /** Where the scanned tree of HEAD lies once a plan was made. */
  tree(): string;
  /** The install's config, for the calls that follow. */
  config(toml: string): void;
}

let m: Machine;
let versions = 0;
/** One machine for the file: a repository of three units, whose cut is saved. The tests
 * run on it one after another, each on texts no scan has read. */
beforeAll(async () => {
  const world = engineWorld(join(tmp, "m"));
  const repo = join(world.dir, "repo");
  mkdirSync(repo);
  git(repo, "init", "-q", "-b", "main");
  writeFileSync(join(repo, "README.md"), "# three units\n");
  m = {
    ...world,
    repo,
    async asked(...args) {
      const ran = await world.qcr(["scan", ...args, "--json"], { cwd: repo });
      expect(validate(SCHEMA, ran.json()), ran.out).toEqual([]);
      return ran;
    },
    scan: (...args) => m.asked(...args, "--engine", "claude"),
    write(...units) {
      versions++;
      for (const unit of units) {
        mkdirSync(join(repo, unit), { recursive: true });
        writeFileSync(join(repo, unit, "index.ts"), source(unit, versions));
      }
      git(repo, "add", "-A");
      git(repo, "commit", "-q", "-m", `version ${versions}`);
    },
    tree() {
      const repos = join(world.stateHome, "repos");
      const [mine] = readdirSync(repos);
      return join(repos, mine!, "scan", "tree", git(repo, "rev-parse", "HEAD"));
    },
    config(toml) {
      const at = join(world.env["XDG_CONFIG_HOME"]!, "qcr", "default");
      mkdirSync(at, { recursive: true });
      writeFileSync(join(at, "config.toml"), toml);
    },
  };
  m.write(...UNITS);
  for (const step of ["propose", "save"]) expect((await m.scan("units", step)).code, step).toBe(0);
});
afterEach(() => m.close());
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

/** What a plan said, and the start that is that very plan: from the list it gives, and
 * nothing beside it, as a host's skill starts it. */
async function planned(...args: string[]) {
  const ran = await m.scan("preview", ...args);
  expect(ran.code, ran.out + ran.err).toBe(0);
  const { preview, start } = ran.json();
  return {
    preview,
    cases: (preview["cases"] as { id: string }[]).map((c) => c.id),
    list: start as string[],
    start: () => m.asked("start", ...(start as string[])),
  };
}

const read = (unit: Unit): FakeStep => ({
  say: "",
  call: [{ tool: "read", args: { path: join(m.tree(), unit, "index.ts") } }],
});
const found = (unit: Unit, lens = "pass-scan"): string =>
  [
    `FINDINGS ${lens} SCAN ${unit} @sha`,
    `- path: ${unit}/index.ts`,
    "  line: 3",
    "  kind: bug",
    "  severity: P2",
    `  claim: ${unit} divides by zero`,
  ].join("\n");
const caseOf = (unit: Unit): string => `stage 1, unit ${unit}`;
/** A unit read and answered for; its skeptic, when it has one, agrees. */
const reads = (unit: Unit, ...steps: FakeStep[]): FakeScript => ({
  when: caseOf(unit),
  steps: [read(unit), ...(steps.length > 0 ? steps : [{ say: found(unit) }])],
});
const agrees = (unit: Unit): FakeScript => ({
  // What only the skeptic's own message says of the unit.
  when: `lens read these files:\n- ${unit}/index.ts`,
  steps: [read(unit), { say: found(unit, "pass-validate") }],
});

/** The cases that ran since `from`, in order: by which unit, and what the start saw. */
function cases(from = 0): { unit: string; start: FakeStart }[] {
  let starts: FakeStart[];
  try {
    starts = m.claude.starts("turn");
  } catch {
    // one is being written just now
    return [];
  }
  return starts
    .flatMap((start) => {
      const said = /^Task: SCAN CASE \S+ — stage 1, unit (\S+)\.$/m.exec(start.message ?? "");
      return said === null ? [] : [{ unit: said[1]!, start }];
    })
    .slice(from);
}

/** A wait for processes of others, inside the test's own time on a busy machine. */
const WAIT_MS = 40_000;

/** No process of a scan is left, no session kept, and its private folder is gone. */
async function expectNothingLeft(): Promise<void> {
  // The driver ends its host as its last step, once the run is on record as over.
  await waitFor(() => readdirSync(join(m.stateHome, "tmp")).length === 0, "the driver", WAIT_MS);
  for (const s of m.claude.starts())
    for (const pid of [s.pid, s.serverPid]) if (pid !== undefined) expect(alive(pid)).toBe(false);
  expect(m.claude.keeps()).toEqual([]);
  expect(readdirSync(m.home)).toEqual([]);
}

/** The scans' private folders that are on disk now. */
const folders = (): string[] => {
  const at = join(m.stateHome, "tmp");
  return readdirSync(at).map((name) => join(at, name));
};

describe("qcr scan on an engine", () => {
  // MUTATION: drop `startFlags` from cmdScan's ports: the list starts another scan, on pi,
  // and the line a person copies names no engine.
  it("plans, reads a case per unit, keeps the findings, and a delta reads only what moved", async () => {
    const first = await planned();
    expect(first.cases).toEqual([...UNITS]);
    // A subscription has no dollar stop, and the plan says on what it would run.
    expect(first.preview).toMatchObject({
      engine: {
        id: "claude",
        name: "Claude Code",
        sign_in: "signed in with your Claude subscription",
      },
      // MUTATION: drop `notes` from what engineScan's route answers: this fails.
      notes: [expect.stringContaining("this scan runs on this machine, not in a container")],
      spend_limit: "none",
      when_billed: "stop",
      cap_usd: null,
    });
    // MUTATION: drop `whenBilled` from what engineScan's route answers (src/scancli.ts): the
    // yes to this plan starts one that goes on when it is billed, and this fails.
    const other = await m.scan("start", "--key", first.preview["key"], "--spend-limit", "none");
    expect(other.code).toBe(1);
    expect(other.json()["errors"][0]).toMatch(/^the plan changed since that preview/);
    expect(cases()).toEqual([]);
    // What starts it says on what, once: in the list, and in the line for a person.
    const sha = git(m.repo, "rev-parse", "HEAD");
    const key = first.preview["key"] as string;
    expect(first.list).toEqual(["--key", key, "--sha", sha, "--engine", "claude"]);
    const words = ["scan", "preview", "--engine", "claude", "--spend-limit", "none"];
    const { out } = await m.qcr(words, { cwd: m.repo });
    expect(out).toContain(` --sha ${sha} --engine claude --spend-limit none `);
    expect(out.match(/--engine/g)).toHaveLength(1);

    m.claude.plays(
      reads("app"),
      reads("lib"),
      reads("web", { say: "FINDINGS pass-scan SCAN web @sha\nNONE" }),
      agrees("app"),
      agrees("lib"),
    );
    expect((await first.start()).code).toBe(0);
    const done = await m.scan("status", "--wait");
    expect(done.code, done.out).toBe(0);
    expect(done.json()["run"]).toMatchObject({ state: "complete", cases_done: 3, findings: 2 });
    const list = (await m.scan("findings")).json();
    expect((list["findings"] as { file: string }[]).map((f) => f.file).sort()).toEqual([
      "app/index.ts",
      "lib/index.ts",
    ]);
    const ran = cases();
    expect(ran.map((c) => c.unit).sort()).toEqual([...UNITS]);
    for (const { start } of ran) {
      // It reads and nothing else, has no second turn, and so leaves no session.
      const served = start.served!.map((t) => t.name);
      expect(served).toContain("read");
      for (const tool of ["bash", "write", "edit"]) expect(served).not.toContain(tool);
      expect(start.argv).toContain("--no-session-persistence");
      expect(start.capUsd).toBeNull();
    }

    m.write("lib");
    const delta = await planned("--delta");
    expect(delta.cases).toEqual(["lib"]);
    m.claude.plays(reads("lib"), agrees("lib"));
    expect((await delta.start()).code).toBe(0);
    expect((await m.scan("status", "--wait")).code).toBe(0);
    expect(cases(ran.length).map((c) => c.unit)).toEqual(["lib"]);
    await expectNothingLeft();
  });

  // The shipped config asks for the scan sandbox, which holds pi only.
  // MUTATION: drop the note from engineScan's route: whoever relies on the container is
  // read outside it, and nothing says so. Drop its test of the flag: it is said to the
  // person who asked for this machine, too.
  it("the plan says that there is no container, where the config asks for one", async () => {
    const says = /this scan runs on this machine, not in a container: .*holds pi only/;
    const preview = async (toml: string, ...args: string[]): Promise<string> => {
      m.config(toml);
      const at = ["scan", "preview", "--engine", "claude", ...args];
      return (await m.qcr(at, { cwd: m.repo })).out;
    };
    const docker = '[scan]\nsandbox = "docker"\n';
    expect(await preview(docker)).toMatch(says);
    expect(await preview(docker, "--sandbox", "host")).not.toMatch(says);
  });

  // The driver looks for the command itself, on the PATH as the person has it.
  // MUTATION: drop `driverEnv["PATH"] = here.ownPath` from enginePorts (src/scancli.ts): that
  // PATH has lost the folder by then, and the person is told that nothing is installed.
  it("a start whose only command is in the code under review says where that lies", async () => {
    const before = m.claude.starts().length;
    // As in most repositories, git does not see the folder.
    writeFileSync(join(m.repo, ".git", "info", "exclude"), "node_modules/\n");
    const planted = join(m.repo, "node_modules", ".bin");
    mkdirSync(planted, { recursive: true });
    symlinkSync(m.claude.exe, join(planted, "claude"));
    const ran = await m.qcr(["scan", "start", "--key", "k", "--engine", "claude", "--json"], {
      cwd: m.repo,
      env: { PATH: [planted, m.toolsPath].join(delimiter) },
    });
    expect(ran.code, ran.out).toBe(1);
    expect(validate(SCHEMA, ran.json())).toEqual([]);
    expect(ran.json()["errors"][0]).toContain(`only at ${join(planted, "claude")},`);
    expect(m.claude.starts()).toHaveLength(before);
  });

  // The driver stands in qcr's own folder, where npm may have put the command, too.
  // MUTATION: drop ENGINE_STARTED_IN_ENV from enginePorts' `driverEnv` in src/scancli.ts:
  // what lies beside qcr is lost, and what the checkout of the call brings is run.
  it("the driver cleans PATH as the call that launched it did", async () => {
    const theirs = join(m.repo, "tools");
    const beside = join(import.meta.dirname, "..", "node_modules", ".bin");
    const env = { PATH: [theirs, beside, m.env["PATH"]].join(delimiter) };
    m.write(...UNITS);
    const before = cases().length;
    const first = await planned();
    m.claude.plays(
      ...UNITS.map((u) => reads(u, { say: `FINDINGS pass-scan SCAN ${u} @sha\nNONE` })),
    );
    const args = ["scan", "start", ...first.list, "--json"];
    const ran = await m.qcr(args, { cwd: m.repo, env });
    expect(ran.code, ran.out).toBe(0);
    expect((await m.scan("status", "--wait")).code).toBe(0);
    const path = cases(before)[0]!.start.env["PATH"]!.split(delimiter);
    expect(path).toContain(beside);
    expect(path).not.toContain(theirs);
  });

  // MUTATION: drop `{ record: true }` from engineScan's `onStop`: the run ends as one a
  // person stopped, without the reason.
  it("a plan that is used up stops the run with its reason, and the next start goes on", async () => {
    // One case at a time, so that what was read by then is known.
    m.config("[scan]\nconcurrency = 1\nvalidator = false\n");
    m.write(...UNITS);
    const before = cases().length;
    const first = await planned();
    // The order of a plan is its own: what is longest unread comes first.
    const [one, two, three] = first.cases as [Unit, Unit, Unit];
    m.claude.plays(reads(one), {
      when: caseOf(two),
      steps: [
        { limit: "reached", resetsAt: Date.now() + 3_600_000 },
        { fail: "usage_limit", text: "You have hit your limit" },
      ],
    });
    expect((await first.start()).code).toBe(0);
    const ended = await m.scan("status", "--wait");
    expect(ended.code).toBe(1);
    expect(JSON.stringify(ended.json()["run"])).toMatch(
      /Claude Code: [^"]*usage limit[^"]*; it resets /,
    );
    expect(ended.json()["run"]).toMatchObject({ cases_done: 1, cases_total: 3 });
    // No other case was sent into a plan that has nothing left.
    expect(cases(before).map((c) => c.unit)).toEqual([one, two]);

    // What was read is not read again.
    const rest = await planned();
    expect([...rest.cases].sort()).toEqual([two, three].sort());
    m.claude.plays(reads(two), reads(three));
    expect((await rest.start()).code).toBe(0);
    const done = await m.scan("status", "--wait");
    expect(done.code, done.out).toBe(0);
    expect(cases(before + 2).map((c) => c.unit)).toEqual(rest.cases);
    await expectNothingLeft();
  });

  // Nobody said a word on a limit, and the plan had said that a subscription has none.
  // MUTATION: `billed: "go"` in what engineScan's route keeps of a start: the scan reads on,
  // on paid credits.
  it("a plan that begins to bill stops the run, and its record says the way on", async () => {
    m.config("[scan]\nconcurrency = 1\nvalidator = false\n");
    m.write(...UNITS);
    const plan = await planned();
    expect(plan.preview).toMatchObject({ spend_limit: "none", cap_usd: null });
    m.claude.plays(...UNITS.map((unit) => reads(unit, { limit: "billed" }, { say: found(unit) })));
    expect((await plan.start()).code).toBe(0);
    const ended = await m.scan("status", "--wait");
    expect(ended.code, ended.out).toBe(1);
    expect(ended.json()["run"]).toMatchObject({ cases_done: 0, cases_total: 3 });
    expect(JSON.stringify(ended.json()["run"])).toMatch(
      /Claude Code: [^"]*now spends paid usage credits[^"]*--spend-limit none goes on/,
    );
    await expectNothingLeft();
  });

  // On a login that may be billed by use, and on a model nothing was measured on, the
  // first scan stops at three dollars, and only what a case left of them is another's to
  // spend.
  // MUTATION: hand the runner `caseCap: false` in engineScan: no session is told a limit.
  // MUTATION: drop `holdsCap` from scanLeafRunner: the lanes start side by side, each with
  // the whole of it.
  it("a metered first scan runs its cases one after another, inside its limit", async () => {
    m.config("[scan]\nvalidator = false\n");
    m.claude.is({ login: { in: true, subscriptionType: "team" }, model: "claude-example-9" });
    m.write(...UNITS);
    const before = cases().length;
    const plan = await planned();
    expect(plan.preview).toMatchObject({ cap_usd: 3 });
    expect(plan.preview["spend_limit"]).toBeUndefined();
    // Each takes most of a dollar, and long enough for another to start beside it.
    const costly = (unit: Unit): FakeScript =>
      reads(unit, { wait: 1_500, say: `FINDINGS pass-scan SCAN ${unit} @sha\nNONE`, usd: 0.9 });
    m.claude.plays(...UNITS.map(costly));
    expect((await plan.start()).code).toBe(0);
    let most = 0;
    const watch = setInterval(() => {
      const now = cases(before).filter((c) => alive(c.start.pid)).length;
      most = Math.max(most, now);
    }, 50);
    const done = await m.scan("status", "--wait");
    clearInterval(watch);
    expect(done.code, done.out).toBe(0);
    expect(most).toBe(1);
    const ran = cases(before);
    expect(ran.map((c) => c.unit).sort()).toEqual([...UNITS]);
    let left = 3;
    for (const { start } of ran) {
      expect(start.capUsd!).toBeGreaterThan(0);
      expect(start.capUsd!).toBeLessThanOrEqual(left + 1e-6);
      left -= start.spent!;
    }
    expect(left).toBeGreaterThanOrEqual(-1e-6);
  });

  // MUTATION: drop `run.finally(onEngine.close)` at the end of cmdScan: the scan's private
  // folder stays in the state home's tmp.
  it("a stop ends the cases that run, and leaves nothing behind", async () => {
    m.config("[scan]\nvalidator = false\n");
    m.claude.is({ login: { in: true } });
    m.write(...UNITS);
    const before = cases().length;
    const plan = await planned();
    m.claude.plays(...UNITS.map((unit) => reads(unit, { hang: true })));
    expect((await plan.start()).code).toBe(0);
    await waitFor(
      () => cases(before).filter((c) => c.start.hangs).length === 3,
      "three cases at work",
      WAIT_MS,
    );
    const stopped = await m.scan("stop");
    expect(stopped.code, stopped.out).toBe(0);
    expect((await m.scan("status")).json()).toMatchObject({ active: false });
    await expectNothingLeft();
  });
});

// Before the killed driver below: for half a minute its lease refuses every plan here.
describe("a scan on pi", () => {
  // What scanRoutePort makes of the word is held in tests/json-contract.test.ts; here it is
  // typed. A plan is shown without a login too, with that as its blocker.
  // MUTATION: drop `spendLimit: flags.spendLimit` from what cmdScan gives `routes.port`
  // (src/scancli.ts): the plan stops at three dollars, and nothing says that the flag was lost.
  it("has no limit when --spend-limit none is typed", async () => {
    m.config("");
    const ran = await m.asked("preview", "--sandbox", "host", "--spend-limit", "none");
    expect(ran.json()["preview"], ran.out).toMatchObject({ spend_limit: "none", cap_usd: null });
  });
});

describe("a scan whose driver was killed", () => {
  // Its folder holds what the cases were told, and tool results that were cut: the code
  // under review. No session of a scan is kept, so there is nothing to have forgotten.
  // MUTATION: in CliHost's `willRun` put only sessions that are kept on record: nobody
  // finds the folder again.
  it("is cleared away by the next call that opens the engine", async () => {
    m.config("[scan]\nvalidator = false\n");
    m.write(...UNITS);
    const before = cases().length;
    const plan = await planned("--spend-limit", "none");
    // Their plan begins to bill, and with that flag they go on. MUTATION: `billed: "stop"`
    // in what engineScan's route keeps of a start: the run ends, and nothing is at work.
    m.claude.plays(...UNITS.map((unit) => reads(unit, { limit: "billed" }, { hang: true })));
    expect((await plan.start()).code).toBe(0);
    const working = () => cases(before).filter((c) => c.start.hangs);
    await waitFor(() => working().length === 3, "three cases at work", WAIT_MS);
    const pids = working().map((c) => c.start.pid);
    // The driver leads the group that its cases run in.
    const [driver] = pids.map((pid) =>
      Number(execFileSync("ps", ["-o", "pgid=", "-p", String(pid)], { encoding: "utf8" })),
    );
    expect(pids).not.toContain(driver);
    process.kill(-driver!, "SIGKILL");
    await waitFor(() => ![driver!, ...pids].some(alive), "the driver to be gone", WAIT_MS);
    const [scratch, ...others] = folders();
    expect(others).toEqual([]);
    const sockets = socketDirFor(realpathSync(scratch!));
    expect(existsSync(sockets)).toBe(true);

    // A look at the machine is enough. (A plan would do it too, and be refused itself for
    // as long as the dead driver's lease on the repository still counts, half a minute.)
    const check = await m.qcr(["setup", "check", "--engine", "claude"], { cwd: m.repo });
    expect(check.out).toContain(`Claude Code ${FAKE_VERSION}`);
    expect(folders()).toEqual([]);
    expect(existsSync(sockets)).toBe(false);
    expect(m.claude.starts("forget")).toEqual([]);
  });
});

describe("the scan's other verbs on an engine", () => {
  it("the doctor asks the engine, and login and rebuild say whose they are", async () => {
    const doctor = await m.scan("doctor");
    expect(doctor.code, doctor.out).toBe(0);
    expect(JSON.stringify(doctor.json())).toContain(`Claude Code ${FAKE_VERSION}`);
    // MUTATION: `here.open()` without the model in enginePorts, or hand the flag on to the
    // verbs, which know no model for a doctor: this fails.
    const named = await m.scan("doctor", "--model", "claude-example-2");
    expect(named.code, named.out).toBe(0);
    expect(JSON.stringify(named.json())).toContain("claude-cli/claude-example-2");
    for (const [verb, says] of [
      ["login", /sign in there/],
      ["rebuild", /no image/],
    ] as const) {
      const ran = await m.qcr(["scan", verb, "--engine", "claude"], { cwd: m.repo });
      expect(ran.code, verb).toBe(1);
      expect(ran.out).toMatch(says);
    }
  });

  // The machine has no login of pi's: a start that looked for one would say so.
  // MUTATION: drop `noLimit` from cmdScan's ports: the driver is started, and what it
  // says of pi's login stands in place of the refusal.
  it("a scan with no limit on pi is refused under an older contract by the setting alone", async () => {
    const start = ["--schema", "2", "scan", "start", "--key", "k", "--sandbox", "host", "--json"];
    m.config('[engine]\nspend_limit = "none"\n');
    const byConfig = await m.qcr(start, { cwd: m.repo });
    m.config("");
    const byFlag = await m.qcr([...start, "--spend-limit", "none"], { cwd: m.repo });
    for (const ran of [byConfig, byFlag]) {
      expect(ran.code, ran.out).toBe(1);
      expect(ran.json()["errors"][0]).toMatch(/with no dollar limit, and contract 2 cannot say so/);
    }
  });

  it("an engine that cannot run the scan is refused before anything is asked of it", async () => {
    const before = m.claude.starts().length;
    for (const [args, says] of [
      [["--engine", "nobody"], /nobody/],
      [["--engine", "claude", "--sandbox", "docker"], /sandbox holds pi/],
      [["--spend-limit", "maybe"], /--spend-limit/],
    ] as const) {
      const ran = await m.qcr(["scan", "preview", ...args, "--json"], { cwd: m.repo });
      expect(ran.code, args.join(" ")).toBe(2);
      expect(validate(SCHEMA, ran.json())).toEqual([]);
      expect(ran.json()["errors"][0]).toMatch(says);
    }
    expect(m.claude.starts()).toHaveLength(before);
  });
});
