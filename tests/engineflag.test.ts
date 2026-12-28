// `--engine` and `--spend-limit` (src/engineflag.ts): how they are read, where an
// engine is refused, whether a run has a dollar limit, and the order in which a
// process gets ready for an engine. Pure but for a few folders in a temp dir; the
// engine is a fake.
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  checkoutAbove,
  engineArgv,
  engineRefused,
  namedEngine,
  spendLimitFor,
  takeEngineFlags,
  type EngineModules,
} from "../src/engineflag.js";
import { ADAPTERS } from "../src/engine/cli/index.js";
import { parseReviewArgs, REVIEW_USAGE } from "../src/reviewargs.js";
import { reviewHelp } from "../src/reviewcli.js";
import { SETUP_CHECK_USAGE } from "../src/setupcli.js";
import { SCAN_USAGE } from "@quickchatai/pi-quickreview/src/scan/scanverbs.js";

const tmp = realpathSync(mkdtempSync(join(tmpdir(), "engineflag-")));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

describe("the flags", () => {
  it("are taken off any arguments, in any place, and the rest keeps its order", () => {
    expect(
      takeEngineFlags(["start", "--engine", "acme", "--key", "k", "--spend-limit", "none", "x"]),
    ).toEqual({
      rest: ["start", "--key", "k", "x"],
      flags: { engine: "acme", spendLimit: "none" },
    });
    expect(takeEngineFlags(["status"])).toEqual({ rest: ["status"], flags: {} });
  });

  // MUTATION: keep pi in `engineFlagsOf` — an absent engine and pi would be two
  // things, and a run on pi would go through the engine's own steps.
  it("pi named is no engine named", () => {
    expect(takeEngineFlags(["--engine", "pi"])).toEqual({ rest: [], flags: {} });
    expect(parseReviewArgs(["--engine", "pi"])).not.toHaveProperty("engine");
  });

  it("refuse a missing value, a wrong one, and two different ones", () => {
    for (const bad of [
      ["--engine"],
      ["--engine", "--json"],
      ["--engine", " "],
      ["--spend-limit"],
      ["--spend-limit", "off"],
      ["--engine", "acme", "--engine", "pi"],
      ["--engine", "pi", "--engine", "acme"],
      ["--spend-limit", "on", "--spend-limit", "none"],
    ]) {
      expect(() => takeEngineFlags(bad), bad.join(" ")).toThrow(/^--(engine|spend-limit) /);
      expect(() => parseReviewArgs(bad), bad.join(" ")).toThrow(/usage: qcr review/);
    }
    expect(takeEngineFlags(["--engine", "acme", "--engine", "acme"]).flags).toEqual({
      engine: "acme",
    });
  });

  it("go on to another process as they came", () => {
    for (const flags of [
      {},
      { engine: "acme" },
      { spendLimit: "on" as const },
      { engine: "acme", spendLimit: "none" as const },
    ])
      expect(takeEngineFlags(engineArgv(flags))).toEqual({ rest: [], flags });
  });
});

describe("qcr review's newer arguments", () => {
  it("parse, and are absent when not given", () => {
    expect(
      parseReviewArgs(["--branch", "feat/x", "--preset", "quick", "--engine", "acme"]),
    ).toMatchObject({ branch: "feat/x", preset: "quick", engine: "acme", uncommitted: false });
    expect(parseReviewArgs(["--with-uncommitted", "--base", "dev"])).toMatchObject({
      withUncommitted: true,
      base: "dev",
    });
    const plain = parseReviewArgs([]);
    for (const key of ["branch", "withUncommitted", "preset", "engine", "spendLimit"])
      expect(plain).not.toHaveProperty(key);
  });

  it("refuse two targets, a preset there is none of, and a branch git would read as an option", () => {
    for (const [args, why] of [
      [["--branch", "a", "12"], /choose one target/],
      [["--branch", "a", "--uncommitted"], /choose one target/],
      [["--branch", "a", "branch"], /choose one target/],
      [["--branch", "a", "--with-uncommitted"], /its commits alone/],
      [["--with-uncommitted", "--diff", "x.patch"], /choose one target/],
      [["--with-uncommitted", "12"], /choose one target/],
      [["--branch", "-x"], /not a branch name/],
      [["--preset", "fast"], /--preset is one of quick, full, security, state-machines/],
      [["--limit", "5", "--spend-limit", "none"], /contradict each other/],
    ] as Array<[string[], RegExp]>)
      expect(() => parseReviewArgs(args), args.join(" ")).toThrow(why);
  });

  it("are in the usage", () => {
    for (const flag of [
      "--branch NAME",
      "--with-uncommitted",
      "--preset quick|full|security|state-machines",
      "--engine NAME",
      "--spend-limit on|none",
      "qcr review post RUN_ID [--record]",
    ])
      expect(REVIEW_USAGE).toContain(flag);
  });
});

describe("the help", () => {
  // A person with another coding agent must read what there is, and not find it out by a
  // refusal. MUTATION: add an adapter and leave the texts as they are: this fails.
  it("names every engine there is, in each verb that takes one", () => {
    const engines = ["pi (the default)", ...ADAPTERS.map((a) => `${a.id} (${a.name})`)];
    const there = engines.join(" or ");
    for (const text of [reviewHelp(), SCAN_USAGE, SETUP_CHECK_USAGE]) expect(text).toContain(there);
  });
});

describe("where an engine is refused", () => {
  const fine = {
    engine: "acme",
    known: ["acme"],
    contract: 3,
    installKind: "global",
    route: "laptop" as const,
    platform: "linux" as const,
  };
  it("not where everything fits, with or without a contract named", () => {
    expect(engineRefused(fine)).toBeNull();
    const { contract: _contract, ...plain } = fine;
    expect(engineRefused({ ...plain, sandbox: "host" })).toBeNull();
  });

  // MUTATION: drop any one of the cases in `engineRefused` — its line fails.
  it.each([
    ["an engine there is none of", { engine: "nope" }, /no such engine. This qcr has pi and acme/],
    ["a debug round", { debugPi: true }, /--debug-pi/],
    ["the scan sandbox", { sandbox: "docker" as const }, /--sandbox docker/],
    ["the release image", { installKind: "image" }, /release image/],
    ["the Action", { route: "action" as const }, /GitHub Action/],
    ["Windows", { platform: "win32" as const }, /Windows/],
    ["an environment that wants the split it cannot make", { toolUid: true }, /QCR_TOOL_UID/],
    ["a contract that cannot say it", { contract: 2 }, /needs contract 3.*qcr plugin update/],
  ])("%s", (_what, change, says) => {
    const why = engineRefused({ ...fine, ...change });
    expect(why).toMatch(says);
    expect(why).toMatch(/^--engine /);
  });
});

describe("the dollar limit", () => {
  const flat = { subscription: true, hasCost: true };
  const metered = { subscription: false, hasCost: true };
  const blind = { subscription: true, hasCost: false };

  it.each([
    ["pi, as shipped", { setting: "auto", limitNamed: false }, { none: false }],
    ["pi, `on`", { setting: "on", limitNamed: false }, { none: false }],
    ["pi, `none` in the config", { setting: "none", limitNamed: false }, { none: true }],
    ["pi, the flag", { flag: "none", setting: "auto", limitNamed: false }, { none: true }],
    [
      "the flag beats the config",
      { flag: "on", setting: "none", limitNamed: false },
      { none: false },
    ],
    ["--limit beats the config", { setting: "none", limitNamed: true }, { none: false }],
    [
      "a flat plan, as shipped",
      { setting: "auto", limitNamed: false, engine: flat },
      { none: true, billed: "stop" },
    ],
    [
      "a flat plan, by the person's own word",
      { flag: "none", setting: "auto", limitNamed: false, engine: flat },
      { none: true, billed: "go" },
    ],
    [
      "a flat plan under --limit",
      { setting: "auto", limitNamed: true, engine: flat },
      { none: false, billed: "go" },
    ],
    [
      "a flat plan, `on`",
      { setting: "on", limitNamed: false, engine: flat },
      { none: false, billed: "go" },
    ],
    // MUTATION: test `engine !== undefined` in place of its subscription in
    // `spendLimitFor` — a key would run with no stop at all, and this fails.
    [
      "a login that is billed, as shipped",
      { setting: "auto", limitNamed: false, engine: metered },
      { none: false },
    ],
    [
      "an engine that tells no cost, as shipped",
      { setting: "auto", limitNamed: false, engine: blind },
      { none: true, billed: "stop" },
    ],
    [
      "an engine that tells no cost, by the person's own word",
      { setting: "none", limitNamed: false, engine: blind },
      { none: true, billed: "go" },
    ],
  ] as Array<[string, Parameters<typeof spendLimitFor>[0], object]>)("%s", (_what, o, want) => {
    expect(spendLimitFor(o)).toMatchObject(want);
  });

  it("a limit nothing can hold is refused, and so are a limit and none at once", () => {
    for (const [o, says] of [
      [{ setting: "auto", limitNamed: true, engine: blind }, /^--limit cannot be held/],
      [{ flag: "on", setting: "auto", limitNamed: false, engine: blind }, /^--spend-limit on /],
      [{ setting: "on", limitNamed: false, engine: blind }, /^\[engine\] spend_limit/],
      [{ flag: "none", setting: "auto", limitNamed: true }, /contradict/],
    ] as Array<[Parameters<typeof spendLimitFor>[0], RegExp]>)
      expect(spendLimitFor(o)).toEqual({ refused: expect.stringMatching(says) });
  });
});

describe("a process made ready for an engine", () => {
  const repo = join(tmp, "repo");
  mkdirSync(join(repo, ".git"), { recursive: true });
  mkdirSync(join(repo, "packages", "a"), { recursive: true });

  type Opened = { ok: true; saw: Record<string, string | undefined>; pin?: string };
  /** One run of `namedEngine` over a fake engine; `log` is what happened, in order. */
  const ready = (
    env: Record<string, string | undefined>,
    more: { contract?: number; inOwnFolder?: boolean; reviewed?: string[] } = {},
  ) => {
    const log: string[] = [];
    const modules: EngineModules<{ id: string }, Opened> = {
      ADAPTERS: [{ id: "acme" }],
      cleanPath: ({ path, roots }) => {
        log.push(`clean ${path} without ${roots.join(",")}`);
        const kept = path.split(":").filter((p) => !roots.some((r) => p.startsWith(r)));
        return { path: kept.join(":"), dropped: path.split(":").filter((p) => !kept.includes(p)) };
      },
      openEngine: async (o) => {
        log.push(`open, dropped ${o.dropped.join(",")}`);
        return { ok: true, saw: { ...o.env }, ...(o.pin ? { pin: o.pin } : {}) };
      },
    };
    const named = namedEngine({
      engine: "acme",
      installKind: "global",
      ...more,
      load: async () => modules,
      env,
      platform: "linux",
      cwd: join(repo, "packages", "a"),
      home: join(tmp, "home"),
      stateHome: join(tmp, "state"),
      proc: () => ({ pid: 1, start: null, alive: () => false }),
    });
    return { named, log };
  };

  // MUTATION: return the PATH as given (`env["PATH"] = ownPath`) — the first
  // expectation fails: the review's own `git` could be the repository's.
  it("cleans PATH at once, for this process and what it starts, and opens nothing yet", async () => {
    const env = { PATH: `${repo}/node_modules/.bin:/usr/bin` };
    const { named, log } = ready(env);
    const got = await named;
    expect(env.PATH).toBe("/usr/bin");
    expect(log).toEqual([`clean ${repo}/node_modules/.bin:/usr/bin without ${repo}`]);
    expect(got).toMatchObject({
      ok: true,
      here: { agentDir: join(tmp, "state", "engine", "acme"), ownPath: expect.any(String) },
    });
  });

  // The driver of a scan stands in qcr's own folder, which npm may have put into the same
  // tree as the command. MUTATION: count `cwd` as reviewed whatever `inOwnFolder` says.
  it("keeps what lies beside qcr's own folder, and nothing of the reviewed code", async () => {
    const other = join(tmp, "other");
    mkdirSync(join(other, ".git"), { recursive: true });
    const env = { PATH: `${repo}/node_modules/.bin:${other}/bin:/usr/bin` };
    await ready(env, { inOwnFolder: true, reviewed: [other] }).named;
    expect(env.PATH).toBe(`${repo}/node_modules/.bin:/usr/bin`);
  });

  // A pi login the person moved is learned from this variable alone.
  // MUTATION: set PI_CODING_AGENT_DIR before `openEngine` is called — the engine
  // no longer hears where the login is, the reviewer could read it, and this fails.
  it("opens the engine with the person's own environment, and moves pi's folder only then", async () => {
    const env: Record<string, string | undefined> = {
      PATH: "/usr/bin",
      PI_CODING_AGENT_DIR: "/moved/pi",
    };
    const got = await ready(env).named;
    if (!got.ok) throw new Error(got.why);
    expect(env["PI_CODING_AGENT_DIR"]).toBe("/moved/pi");
    const opened = await got.here.open("big");
    expect(opened.saw).toEqual({ PATH: "/usr/bin", PI_CODING_AGENT_DIR: "/moved/pi" });
    expect(opened.pin).toBe("big");
    expect(env["PI_CODING_AGENT_DIR"]).toBe(join(tmp, "state", "engine", "acme"));
  });

  it("opens it once, whoever asks", async () => {
    const { named, log } = ready({ PATH: "/usr/bin" });
    const got = await named;
    if (!got.ok) throw new Error(got.why);
    const [a, b] = await Promise.all([got.here.open(), got.here.open()]);
    expect(a).toBe(b);
    expect(log.filter((l) => l.startsWith("open"))).toHaveLength(1);
  });

  // An empty PATH is the working folder to the system, so it must not stay.
  it("leaves no PATH at all when nothing of it may stay", async () => {
    const env: Record<string, string | undefined> = { PATH: `${repo}/bin` };
    await ready(env).named;
    expect(env).not.toHaveProperty("PATH");
  });

  // MUTATION: call `cleanPath` before `engineRefused` — the PATH moves although
  // nothing runs, and this fails.
  it("touches nothing for an engine that is refused", async () => {
    const env = { PATH: `${repo}/bin:/usr/bin` };
    const { named, log } = ready(env, { contract: 1 });
    expect(await named).toMatchObject({ ok: false, why: expect.stringMatching(/contract/) });
    expect(env.PATH).toBe(`${repo}/bin:/usr/bin`);
    expect(log).toEqual([]);
  });

  // MUTATION: leave `toolUid` out of what `namedEngine` asks: the model's commands run as
  // the user who holds the login, though the environment asks for another, unsaid.
  it("is refused where the model's commands shall run as another user, unless that is waived", async () => {
    for (const name of ["QCR_TOOL_UID", "QCR_TOOL_GID", "QCR_TOOL_UID_REQUIRED"]) {
      const env = { PATH: "/usr/bin", [name]: "1234" };
      expect(await ready(env).named, name).toMatchObject({
        ok: false,
        why: expect.stringMatching(/QCR_ALLOW_SHARED_TOOL_UID=1/),
      });
      const waived = ready({ ...env, QCR_ALLOW_SHARED_TOOL_UID: "1" });
      expect(await waived.named, name).toMatchObject({ ok: true });
    }
  });

  it("finds the checkout without git: the nearest one, as spelled and as resolved", () => {
    const link = join(tmp, "link");
    symlinkSync(repo, link);
    expect(checkoutAbove(join(repo, "packages", "a"))).toEqual([repo]);
    expect(checkoutAbove(join(link, "packages"))).toEqual([link, repo]);
    expect(checkoutAbove(tmp).filter((d) => d.startsWith(tmp))).toEqual([]);
  });
});
