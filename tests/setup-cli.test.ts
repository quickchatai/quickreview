// `qcr setup check` and `qcr setup profile` (src/setupcli.ts), run as a person or a
// host plugin runs them: a process of their own, on a machine made for the test
// (tests/helpers/engine-world.ts) whose `claude` is a fake. What is held here: each
// check finds what is there and says what is missing and how to fix it; no check
// calls a model or changes anything; and nothing of the person's account is shown.
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import type { SetupCheck } from "../src/setupcli.js";
import {
  engineWorld,
  FAKE_VERSION,
  PRIVATE,
  scratchRepo,
  type EngineWorld,
  type Ran,
} from "./helpers/engine-world.js";
import type { FakeState } from "./helpers/fake-cli/install.js";
import { validate } from "./helpers/json-schema-lite.js";

const tmp = mkdtempSync(join(tmpdir(), "setup-cli-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

const SCHEMA = JSON.parse(
  readFileSync(join(import.meta.dirname, "..", "schemas", "setup-result.v1.json"), "utf8"),
) as Record<string, unknown>;

/** What the fake's own login check answers beside the plan: never to be seen again. */
const ACCOUNT = { email: PRIVATE.email, orgId: PRIVATE.org, orgName: "Private Organisation" };

let n = 0;
interface Machine extends EngineWorld {
  repo: string;
  /** `qcr setup …` in the repository: every call is held to showing nothing of the
   * account, whatever it is called for. */
  setup(args: readonly string[], o?: { cwd?: string; env?: Record<string, string> }): Promise<Ran>;
}

function machine(state: FakeState = {}): Machine {
  const dir = join(tmp, `m${n++}`);
  const world = engineWorld(dir, {
    ...state,
    login: { in: true, ...ACCOUNT, ...state.login },
  });
  const repo = scratchRepo(join(dir, "repo"));
  return {
    ...world,
    repo,
    async setup(args, o = {}) {
      const ran = await world.qcr(args[0] === "--schema" ? args : ["setup", ...args], {
        cwd: repo,
        ...o,
      });
      for (const secret of Object.values(ACCOUNT)) expect(ran.out + ran.err).not.toContain(secret);
      return ran;
    },
  };
}

/** The checks of a `--json` answer, by id, the answer held to its schema. */
function checksOf(ran: Ran): Record<string, SetupCheck> {
  const answer = ran.json();
  expect(validate(SCHEMA, answer)).toEqual([]);
  return Object.fromEntries((answer["checks"] as SetupCheck[]).map((c) => [c.id, c]));
}

const CHECK = ["check", "--engine", "claude", "--json"];

describe("qcr setup check --engine", () => {
  // MUTATION: print the login answer's own text in a check: the account is on
  // stdout, and `setup` above fails.
  it("finds a machine that is ready, in the order to fix things, and calls no model", async () => {
    const m = machine({ model: "claude-example-1" });
    const ran = await m.setup(CHECK, { env: { GH_TOKEN: "not-a-real-token" } });
    expect(ran.code, ran.err).toBe(0);
    const checks = checksOf(ran);
    expect(ran.json()).toMatchObject({ schema_version: 1, ok: true, engine: "claude" });
    expect(Object.keys(checks)).toEqual([
      "engine",
      "engine_login",
      "engine_model",
      "git",
      "github_credential",
      "repo_profile",
    ]);
    expect(checks["engine"]).toMatchObject({ ok: true, optional: false });
    expect(checks["engine"]!.detail).toContain(`Claude Code ${FAKE_VERSION}`);
    expect(checks["engine_login"]!.detail).toMatch(/subscription/);
    expect(checks["engine_model"]!.detail).toContain("claude-example-1");
    expect(checks["git"]!.ok).toBe(true);
    expect(checks["github_credential"]).toMatchObject({ ok: true, optional: true });
    expect(ran.out).not.toContain("not-a-real-token");
    // A review works without a profile, so its absence is said and fails nothing.
    expect(checks["repo_profile"]).toMatchObject({ ok: false, optional: true });
    expect(checks["repo_profile"]!.detail).toMatch(/qcr setup profile/);
    // Every start was a question the command answers by itself, and none is kept.
    expect(m.claude.starts("turn").map((s) => s.message)).toEqual([null]);
    expect(m.claude.keeps()).toEqual([]);
    // Nothing is left in the person's home.
    expect(readdirSync(m.home)).toEqual([]);
  });

  // An engine may answer that it runs only on a model that is named, and its check could
  // then never pass. MUTATION: `here.open()` without the model in src/setupcli.ts: this fails.
  it("asks for the model a person names", async () => {
    const m = machine({ model: "claude-example-1" });
    const ran = await m.setup([...CHECK, "--model", "claude-example-2"]);
    expect(ran.code, ran.err).toBe(0);
    expect(checksOf(ran)["engine_model"]).toMatchObject({
      ok: true,
      detail: "claude-cli/claude-example-2",
    });
  });

  it("finds the repository's own profile", async () => {
    const m = machine();
    mkdirSync(join(m.repo, ".qcr"));
    writeFileSync(join(m.repo, ".qcr", "profile.toml"), "");
    // From a folder inside it too: the profile is the repository's.
    const checks = checksOf(await m.setup(CHECK, { cwd: join(m.repo, "src") }));
    expect(checks["repo_profile"]!.ok).toBe(true);
  });

  it("says that the command is not installed, and checks nothing that rests on it", async () => {
    const m = machine();
    const ran = await m.setup(CHECK, { env: { PATH: m.toolsPath } });
    expect(ran.code).toBe(1);
    const checks = checksOf(ran);
    expect(ran.json()["ok"]).toBe(false);
    expect(checks["engine"]!.detail).toMatch(/not installed.*`claude`.*Install it/s);
    for (const id of ["engine_login", "engine_model"])
      expect(checks[id]).toMatchObject({ ok: false, detail: expect.stringMatching(/not checked/) });
    // The rest is looked at all the same: a person fixes it all in one go.
    expect(checks["git"]!.ok).toBe(true);
  });

  it.each([
    ["too old", { version: "2.1.200" }, "engine", /2\.1\.200 is too old.*Update/s],
    ["signed out", { login: { in: false } }, "engine_login", /not signed in.*\/login/s],
    ["naming no model", { model: "" }, "engine_model", /did not say which model/],
  ] as const)("says that the command is %s, and how to fix it", async (_what, state, id, says) => {
    const m = machine(state);
    const ran = await m.setup(CHECK);
    expect(ran.code).toBe(1);
    const check = checksOf(ran)[id]!;
    expect(check.ok).toBe(false);
    expect(check.detail).toMatch(says);
  });

  it("says that git is missing, and that a GitHub credential is, which fails nothing", async () => {
    const m = machine();
    const noGit = join(m.dir, "no-git");
    mkdirSync(noGit);
    symlinkSync(process.execPath, join(noGit, "node"));
    const without = await m.setup(CHECK, {
      env: { PATH: [dirname(m.claude.exe), noGit].join(delimiter) },
    });
    expect(without.code).toBe(1);
    expect(checksOf(without)["git"]).toMatchObject({ ok: false, optional: false });
    const ready = await m.setup(CHECK);
    expect(ready.code).toBe(0);
    expect(checksOf(ready)["github_credential"]).toMatchObject({ ok: false, optional: true });
  });

  // The code under review may carry a command of the same name: `npx` even puts
  // its folder first on PATH.
  // MUTATION: hand `cleanPath` no roots in src/engineflag.ts namedEngine: the
  // repository's own `claude` answers, and this fails.
  it("never starts a command the repository supplies, and says where it was found", async () => {
    const m = machine();
    const planted = join(m.repo, "node_modules", ".bin");
    mkdirSync(planted, { recursive: true });
    symlinkSync(m.claude.exe, join(planted, "claude"));
    const ran = await m.setup(CHECK, { env: { PATH: [planted, m.toolsPath].join(delimiter) } });
    expect(ran.code).toBe(1);
    expect(checksOf(ran)["engine"]!.detail).toContain(join(planted, "claude"));
    expect(m.claude.starts()).toEqual([]);
  });

  it("reads as a list for a person", async () => {
    const m = machine();
    const ran = await m.setup(CHECK.slice(0, -1));
    expect(ran.code).toBe(0);
    const lines = ran.out.trim().split("\n");
    expect(lines[0]).toBe("QuickReview on Claude Code");
    expect(lines).toContainEqual(expect.stringMatching(/^ {2}✓ Claude Code: /));
    expect(lines).toContainEqual(expect.stringMatching(/^ {2}! GitHub: /));
    expect(lines.at(-1)).toBe("Ready.");
    const bad = await m.setup(CHECK.slice(0, -1), { env: { PATH: m.toolsPath } });
    expect(bad.out).toMatch(/^ {2}✗ Claude Code: /m);
    expect(bad.out.trim().split("\n").at(-1)).toBe("3 checks failed.");
  });
});

describe("where no engine may run", () => {
  // What refuses it is held in tests/fences-cli-engine.test.ts. Here: each command that takes
  // an engine asks with the place it really runs in.
  // MUTATION: hand engineRefused `route: "laptop"` in namedEngine (src/engineflag.ts), or
  // namedEngine another `installKind` in src/reviewcli.ts, src/scancli.ts or src/setupcli.ts:
  // the command starts Claude Code there.
  it.each([
    ["the GitHub Action", "QCR_ROUTE", "action", /GitHub Action/],
    ["the release image", "QCR_IMAGE_TOOL_UID", "65534", /release image/],
  ])("%s refuses it, whichever command names it", async (_where, name, value, says) => {
    const m = machine();
    const verbs = [
      ["review", "--preview"],
      ["review", "start", "--limit", "5"],
      ["scan", "preview"],
      ["setup", "check"],
    ];
    const ran = await Promise.all(
      verbs.map((verb) =>
        m.qcr([...verb, "--engine", "claude", "--json"], { cwd: m.repo, env: { [name]: value } }),
      ),
    );
    for (const [i, { code, json }] of ran.entries()) {
      expect(code, verbs[i]!.join(" ")).toBe(2);
      expect(json()["errors"][0], verbs[i]!.join(" ")).toMatch(says);
    }
    expect(m.claude.starts()).toEqual([]);
  });
});

describe("qcr setup check without an engine", () => {
  it("asks about pi: its login, the model a review would run on, and the rest", async () => {
    const m = machine();
    const none = await m.setup(["check", "--json"]);
    expect(none.code).toBe(1);
    const missing = checksOf(none);
    expect(none.json()).toMatchObject({ ok: false, engine: "pi" });
    expect(Object.keys(missing)).toEqual([
      "pi_login",
      "review_model",
      "git",
      "github_credential",
      "repo_profile",
    ]);
    expect(missing["pi_login"]).toMatchObject({ ok: false, optional: false });
    expect(missing["pi_login"]!.detail).toMatch(/qcr login/);
    // A key in the environment is a credential, and only its place is named.
    const found = await m.setup(["check", "--json"], { env: { OPENAI_API_KEY: "not-a-real-key" } });
    expect(found.code, found.out).toBe(0);
    expect(checksOf(found)["pi_login"]!.ok).toBe(true);
    expect(found.out).not.toContain("not-a-real-key");
    // The other agent is never asked.
    expect(m.claude.starts()).toEqual([]);
  });
});

describe("qcr setup profile", () => {
  it("prints the brief for the repository it is called in, and starts nothing", async () => {
    const m = machine();
    const ran = await m.setup(["profile", "--json"], { cwd: join(m.repo, "src") });
    expect(ran.code).toBe(0);
    const answer = ran.json();
    expect(validate(SCHEMA, answer)).toEqual([]);
    const brief = answer["brief"] as string;
    expect(brief).toContain(m.repo);
    expect(brief).toMatch(/Survey[\s\S]*Review history[\s\S]*Interview[\s\S]*\.qcr\/profile\.toml/);
    expect((await m.setup(["profile"])).out.trim()).toBe(brief.trim());
    expect(m.claude.starts()).toEqual([]);
    expect(readdirSync(m.repo).sort()).toEqual([".git", "src"]);
  });

  it("is refused outside a repository", async () => {
    const m = machine();
    const ran = await m.setup(["profile", "--json"], { cwd: m.home });
    expect(ran.code).toBe(1);
    expect(validate(SCHEMA, ran.json())).toEqual([]);
    expect(ran.json()["errors"][0]).toMatch(/not inside a git repository/);
  });
});

describe("the setup verbs' arguments", () => {
  it("a wrong call is usage (2), and says so in JSON too", async () => {
    const m = machine();
    for (const [args, says, env] of [
      [["check", "--engine", "nobody", "--json"], /nobody/],
      [["check", "--engine", "--json"], /--engine/],
      [["check", "--spend-limit", "none", "--json"], /spends nothing/],
      [["check", "extra", "--json"], /unknown argument extra/],
      [["check", "--engine", "claude", "--model", "--json"], /--model needs a value/],
      [["check", "--model", "some-model", "--json"], /--model goes with --engine/],
      [["profile", "extra", "--json"], /unknown argument extra/],
      [CHECK, /QCR_TOOL_UID asks for another/, { QCR_TOOL_UID: "1234", QCR_TOOL_GID: "1234" }],
    ] as [string[], RegExp, Record<string, string>?][]) {
      const ran = await m.setup(args, { env: env ?? {} });
      expect(ran.code, args.join(" ")).toBe(2);
      expect(validate(SCHEMA, ran.json())).toEqual([]);
      expect(ran.json()["errors"][0], args.join(" ")).toMatch(says);
    }
    expect(m.claude.starts()).toEqual([]);
  });

  it("--help prints the usage and checks nothing", async () => {
    const m = machine();
    for (const verb of ["check", "profile"]) {
      const ran = await m.setup([verb, "--help"]);
      expect(ran.code, verb).toBe(0);
      expect(ran.out).toMatch(/^usage: qcr setup check .*qcr setup profile/);
    }
  });

  it("a host plugin gets them from contract 3 on", async () => {
    const m = machine();
    const ran = await m.setup(["--schema", "3", "setup", "check", "--engine", "claude"]);
    expect(ran.code, ran.err).toBe(0);
    expect(ran.json()).toMatchObject({ schema_version: 1, ok: true });
    const old = await m.setup(["--schema", "2", "setup", "check"]);
    expect(old.code).toBe(2);
    expect(old.out).toBe("");
    expect(old.err).toMatch(/contract 2/);
  });
});
