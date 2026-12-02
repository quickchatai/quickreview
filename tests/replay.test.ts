// The regression replay and its `qcr regression` entrypoint.
//
// The whole mechanism runs here against a fake `ReplayIo`: no git, no tmux, no
// pi, no network, and no reviewed code is executed (scoping rule 2). Five
// properties are pinned because they are the safety argument, not the code:
//
//   1. the replay module holds NO mutation surface and never labels a PR —
//      the cutover harness's route (label it, let the daemon dispatch) is a
//      posting path and is not how this harness works;
//   2. `assertReplaySafe`'s three refusals bind per case, not only per run;
//   3. a scratch root that could collide with the daemon's worktrees is
//      refused;
//   4. a case whose recorded head is unreachable is REFUSED, never replayed
//      against whatever the PR ref points at today;
//   5. the session is always killed and the scratch tree always removed.
import { describe, expect, it, vi } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { dirname, join, relative, resolve } from "node:path";
import { githubCloneDir, parseConfig, type Config } from "../src/config.js";
import { buildPassPlan } from "../src/dispatch.js";
import { coreExtensionPath } from "../src/coreext.js";
import { DJANGO_ECOSYSTEM, NONE_ECOSYSTEM } from "@quickchatai/pi-quickreview/src/ecosystem.js";
import { parseUnifiedDiff } from "@quickchatai/pi-quickreview/src/unifieddiff.js";
import {
  ReplayRefused,
  parseCaseSet,
  runRegression,
  type RegressionCase,
  type SandboxFinding,
} from "../src/regression.js";
import { daemonHome } from "../src/homes.js";
import { isSandboxSession, prOfSession } from "../src/sessions.js";
import { DAEMON_GIT_PINS } from "../src/worktrees.js";
import {
  FINDINGS_FILE,
  ReplayUnavailable,
  ScratchReplay,
  assertScratchIsolation,
  nodeReplayIo,
  parseRegressionArgs,
  parseReplayFindings,
  readCaseSet,
  regressionReportPath,
  replayOrder,
  replaySystemPrompt,
  runRegressionCli,
  type ExecOut,
  type ReplayIo,
} from "../src/replay.js";

const here = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(here, "..");
const SRC_PATH = join(here, "..", "src", "replay.ts");
const cfg: Config = parseConfig(
  readFileSync(resolve(process.cwd(), "tests/fixtures/config.toml"), "utf8"),
);
const set = parseCaseSet(
  JSON.parse(readFileSync(join(here, "fixtures", "regression-cases.json"), "utf8")),
);

/** The fake clone's `git diff`: one edited file. */
const HANDLER_DIFF = [
  "diff --git a/app/handler.py b/app/handler.py",
  "index 1111111..2222222 100644",
  "--- a/app/handler.py",
  "+++ b/app/handler.py",
  "@@ -1,2 +1,4 @@",
  " import os",
  "-x = 1",
  "+x = 2",
  "+y = 3",
  "+z = 4",
  "",
].join("\n");

const DRY = { isDryRun: true };
const LIVE = { isDryRun: false };
const SANDBOX = "/opt/quickreview";
const SCRATCH = "/opt/quickreview/state/regression";

interface FakeIo extends ReplayIo {
  calls: string[];
  files: Map<string, string>;
  spawned: string[];
  killed: string[];
  links: Array<[string, string]>;
}

/** A fake world. `gitOk` decides which git invocations succeed; anything the
 * replay writes lands in `files`, and the session "answers" by having its
 * findings file pre-seeded (or not). */
function fakeIo(
  opts: {
    answer?: unknown;
    missingHead?: boolean;
    hasClone?: boolean;
    mergeBase?: string;
    diff?: string;
    worktreeAddFails?: boolean;
  } = {},
): FakeIo {
  const files = new Map<string, string>();
  const calls: string[] = [];
  const spawned: string[] = [];
  const killed: string[] = [];
  const links: Array<[string, string]> = [];
  let clock = 0;
  const io: FakeIo = {
    calls,
    files,
    spawned,
    killed,
    links,
    async exec(bin, args): Promise<ExecOut> {
      calls.push([bin, ...args].join(" "));
      if (args[0] === "cat-file") return { code: opts.missingHead ? 1 : 0, stdout: "", stderr: "" };
      if (args[0] === "worktree" && args[1] === "add" && opts.worktreeAddFails)
        return { code: 128, stdout: "", stderr: "fatal: No space left on device" };
      if (args[0] === "merge-base")
        return { code: 0, stdout: `${opts.mergeBase ?? "basesha"}\n`, stderr: "" };
      if (args[0] === "diff") return { code: 0, stdout: opts.diff ?? HANDLER_DIFF, stderr: "" };
      return { code: 0, stdout: "", stderr: "" };
    },
    async spawnSession(name) {
      spawned.push(name);
      // The session "answers" the moment it is spawned, if it answers at all.
      if (opts.answer !== undefined)
        files.set(
          join(replayer(io).caseDir(set.cases[0]!), FINDINGS_FILE),
          JSON.stringify(opts.answer),
        );
    },
    async injectOrder(name, body) {
      calls.push(`inject ${name} ${body.length}`);
    },
    async killSession(name) {
      killed.push(name);
    },
    exists: () => opts.hasClone !== false,
    planningInputs: () => ({
      ecosystem: DJANGO_ECOSYSTEM,
      heuristics: { paths: {}, addedLines: {} },
      styleGuide: [],
      ciLinters: [],
    }),
    readFile: (p) => files.get(p) ?? null,
    writeFile: (p, b) => void files.set(p, b),
    mkdirp: () => {},
    rm: (p) => void files.delete(p),
    linkDir: (t, l) => void links.push([t, l]),
    sleep: async () => {
      clock += 1000;
    },
    now: () => clock,
  };
  return io;
}

function replayer(
  io: ReplayIo,
  over: Partial<ConstructorParameters<typeof ScratchReplay>[0]> = {},
): ScratchReplay {
  return new ScratchReplay({
    gate: DRY,
    cfg,
    sandboxRoot: SANDBOX,
    scratchRoot: SCRATCH,
    io,
    timeoutMs: 10_000,
    pollMs: 1_000,
    runId: "t1",
    ...over,
  });
}

// Clone availability comes from the injected I/O, never this checkout.
const REPO = "/fake/reviewed-clone";

/** The order a replay wrote for a case (the first one by default). */
const orderOf = (io: FakeIo, kase: RegressionCase = set.cases[0]!): string =>
  io.files.get(join(replayer(io).caseDir(kase), "order.md"))!;

/** The module's source with every comment removed. The bans below are about
 * what the CODE can do; the header prose has to be free to NAME the things it
 * forbids, or the ban becomes unwritable-about. */
function codeOnly(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/^\s*\/\/.*$/gm, "");
}

describe("a replay is not a posting path", () => {
  const src = readFileSync(SRC_PATH, "utf8");
  const code = codeOnly(src);

  it("imports no gate, no adapter and no daemon at runtime", () => {
    const runtimeImports = [...src.matchAll(/^import\s+(?!type\s)[^;]*from\s+"([^"]+)"/gm)].map(
      (m) => m[1]!,
    );
    for (const forbidden of [
      "./gate.js",
      "./github.js",
      "./githubAuth.js",
      "./posting.js",
      "./daemon.js",
      "./wire.js",
      "./reconcile.js",
    ]) {
      expect(
        runtimeImports,
        `${forbidden} is a mutation surface — a replay must not be able to reach one`,
      ).not.toContain(forbidden);
    }
    // Dynamic imports are the other door into a module; only the pi lifecycle
    // and the exec helper may come through it.
    const dynamic = [...src.matchAll(/await import\("([^"]+)"\)/g)].map((m) => m[1]!);
    expect(dynamic.sort()).toEqual(["./sessions.js", "./tmux.js"]);
  });

  it("carries no way to mutate GitHub and never labels a PR", () => {
    for (const banned of [
      "MutationGate(",
      "GitHubAdapter",
      "TokenMinter",
      "addLabel",
      "removeLabel",
      "createReview",
      "mint-token",
      "GH_TOKEN=",
      "fetch(",
    ]) {
      expect(code, `${banned} must not appear in the replay`).not.toContain(banned);
    }
    // The cutover harness's mechanism, named so the ban is greppable.
    expect(code).not.toMatch(/trigger_label|dispatchOnce|applyInterpretation/);
  });

  // Rule 9: the two DAEMON-OWNED session kinds are `pr-<n>` and `overseer`. A
  // replay session is neither, and this is what keeps it that way — if its name
  // ever landed inside the sandbox namespace, the daemon's `adopt()` would pick
  // a leftover replay session up at boot and treat it as a PR's shepherd.
  it("spawns a session the daemon can never adopt", () => {
    const io = fakeIo();
    const name = replayer(io).sessionName(5263);
    expect(name).toBe("replay-t1-pr-5263");
    expect(isSandboxSession(name)).toBe(false);
    expect(prOfSession(name)).toBeUndefined();
  });

  it("only ever fetches from the upstream — it never pushes", () => {
    expect(code).not.toMatch(/"push"/);
  });

  it("tells the session, in words, that it posts nothing", () => {
    const prompt = replaySystemPrompt();
    expect(prompt).toContain("Post nothing, anywhere.");
    expect(prompt).toContain("Read only");
    expect(
      replayOrder({
        c: set.cases[0]!,
        treePath: "/tmp/tree",
        findingsPath: "/tmp/f.json",
        plan: [
          {
            lens: "pass-baseline",
            agent: "pass-baseline--deep",
            tier: "deep",
            raisable_to: [],
          },
        ],
        baseSha: "b",
        changedFiles: 1,
        degradedDiff: false,
      }),
    ).toContain("Post NOTHING");
  });
});

describe("the safety assertions bind per case", () => {
  it("refuses a live gate before touching git or pi", async () => {
    const io = fakeIo();
    await expect(replayer(io, { gate: LIVE }).replay(set.cases[0]!)).rejects.toBeInstanceOf(
      ReplayRefused,
    );
    expect(io.calls).toEqual([]);
    expect(io.spawned).toEqual([]);
  });

  it("refuses an open PR and a contaminated case", async () => {
    const io = fakeIo();
    await expect(replayer(io).replay({ ...set.cases[0]!, prState: "OPEN" })).rejects.toThrow(
      /still-open/,
    );
    await expect(
      replayer(io).replay({ ...set.cases[0]!, submittedAt: "2026-07-01T00:00:00Z" }),
    ).rejects.toThrow(/contamination cutoff/);
    expect(io.spawned).toEqual([]);
  });

  it("refuses a scratch root that could collide with the daemon's worktrees", () => {
    expect(() => assertScratchIsolation(SANDBOX, SANDBOX)).toThrow(/is the sandbox root/);
    expect(() => assertScratchIsolation(join(SANDBOX, "wt"), SANDBOX)).toThrow(/worktree area/);
    expect(() => assertScratchIsolation(join(SANDBOX, "wt", "pr-5362"), SANDBOX)).toThrow(
      /worktree area/,
    );
    expect(() => assertScratchIsolation(SCRATCH, SANDBOX)).not.toThrow();
  });

  // A package-manager install's daemon keeps its worktrees in its daemon home
  // (src/homes.ts operatorDir), reached from <root>/wt only through a link.
  // MUTATION: guard only join(root, "wt") in assertScratchIsolation — a
  // scratch root among the live worktrees passes, and this fails.
  it("refuses a scratch root among a package-manager install's worktrees, where the daemon home keeps them", () => {
    const tmp = mkdtempSync(join(tmpdir(), "qcr-replay-installed-"));
    try {
      const pkg = join(tmp, "prefix", "lib", "node_modules", "@quickchatai", "quickreview");
      vi.stubEnv("QCR_STATE_HOME", join(tmp, "state-home"));
      vi.stubEnv("XDG_STATE_HOME", join(tmp, "xdg-state"));
      const home = daemonHome();
      expect(() => assertScratchIsolation(join(home, "wt", "pr-5362"), pkg)).toThrow(
        /worktree area/,
      );
      expect(() => assertScratchIsolation(join(pkg, "wt", "pr-1"), pkg)).toThrow(/worktree area/);
      expect(() => assertScratchIsolation(join(tmp, "scratch"), pkg)).not.toThrow();
    } finally {
      vi.unstubAllEnvs();
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  // The replay reads the live base clone and runs on the live pi home (where
  // the model login lives): in a package-manager install both are where the
  // daemon keeps them, in its daemon home (src/homes.ts baseCloneDir,
  // operatorDir), never inside the package.
  // MUTATION: default ScratchReplay's baseClone to join(sandboxRoot, cloneDir)
  // again, or root nodeReplayIo's pi home at join(sandboxRoot, "pihome") — this fails.
  it("reads a package-manager install's base clone and pi home where the daemon home keeps them", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "qcr-replay-installed-"));
    try {
      const pkg = join(tmp, "prefix", "lib", "node_modules", "@quickchatai", "quickreview");
      vi.stubEnv("QCR_STATE_HOME", join(tmp, "state-home"));
      vi.stubEnv("XDG_STATE_HOME", join(tmp, "xdg-state"));
      const home = daemonHome();
      const r = replayer(fakeIo(), { sandboxRoot: pkg, scratchRoot: join(tmp, "scratch") });
      expect((r as unknown as { o: { baseClone: string } }).o.baseClone).toBe(
        join(home, "clones", githubCloneDir(cfg.github)),
      );
      const argvs: string[][] = [];
      const io = await nodeReplayIo({
        cfg,
        sandboxRoot: pkg,
        scratchRoot: join(tmp, "scratch"),
        exec: async (cmd, args) => {
          if (cmd === "tmux" && args[0] === "new-session") argvs.push(args);
          return { code: 0, stdout: "", stderr: "" };
        },
      });
      await io.spawnSession("replay-t1-pr-1", "prompt", "m");
      expect(argvs[0]).toContain(`GIT_CONFIG_GLOBAL=${join(home, "pihome", ".gitconfig")}`);
    } finally {
      vi.unstubAllEnvs();
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("refuses a case whose recorded head is not reachable, rather than replaying today's head", async () => {
    const io = fakeIo({ missingHead: true });
    await expect(replayer(io, { baseClone: REPO }).replay(set.cases[0]!)).rejects.toThrow(
      /not reachable/,
    );
    expect(io.spawned).toEqual([]);
  });

  it("says where to run it when there is no base clone", async () => {
    const io = fakeIo({ hasClone: false });
    await expect(
      replayer(io, { baseClone: "/nope/clone" }).replay(set.cases[0]!),
    ).rejects.toBeInstanceOf(ReplayUnavailable);
  });
});

describe("one case, end to end", () => {
  const c = () => set.cases[0]!;

  it("checks the recorded sha out into a scratch tree, never wt/pr-<n>", async () => {
    const io = fakeIo({ answer: { findings: [] } });
    const r = replayer(io, { baseClone: REPO });
    await r.replay(c());
    expect(r.treePath(c())).toContain("state/regression");
    expect(r.treePath(c())).not.toContain("/wt/");
    expect(
      io.calls.some((k) => k === `git worktree add --detach ${r.treePath(c())} ${c().headSha}`),
    ).toBe(true);
  });

  // A merge-committed PR's head is an ancestor of today's base branch, so the
  // merge-base IS the head and the diff is empty. That is not "this PR changed
  // nothing" — the session must be told the base could not be resolved.
  it("uses the injected clone availability rather than this checkout's filesystem", async () => {
    const io = fakeIo({ answer: { findings: [] } });
    await replayer(io, { baseClone: "/injected/clone" }).replay(c());
    expect(io.spawned).toHaveLength(1);
  });

  it("plans from the same profile and tree inputs as production", async () => {
    const io = fakeIo({ answer: { findings: [] } });
    io.planningInputs = () => ({
      ecosystem: NONE_ECOSYSTEM,
      heuristics: { paths: { "pass-delivery": [/./] }, addedLines: {} },
      styleGuide: ["STYLE.md"],
      ciLinters: [
        {
          tool: "ruff",
          configs: ["ruff.toml"],
          ci: [".github/workflows/lint.yml"],
          covers: /\.py$/,
        },
      ],
    });
    await replayer(io, { baseClone: REPO }).replay(c());
    const order = orderOf(io);
    const inputs = io.planningInputs("tree");
    const plan = buildPassPlan(
      cfg,
      parseUnifiedDiff(HANDLER_DIFF),
      undefined,
      inputs.ecosystem,
      inputs.heuristics,
      inputs.styleGuide,
      inputs.ciLinters,
    ).pass_plan;
    expect(plan.some((row) => row.lens === "pass-delivery")).toBe(true);
    for (const row of plan) expect(order).toContain(`\`${row.agent}\``);
    expect(order).toContain("pass-delivery");
  });

  it("marks the diff degraded when the recorded head is already merged into today's base", async () => {
    const io = fakeIo({ answer: { findings: [] }, mergeBase: c().headSha, diff: "" });
    await replayer(io, { baseClone: REPO }).replay(c());
    const order = orderOf(io);
    expect(order).toContain("could not be resolved");
    expect(order).not.toContain("0 file(s)");
  });

  // The order is the round's plan, not its lens names: each row's agent
  // variant (the tier a round would run) is what the session must call.
  it("hands the session each plan row's agent variant", async () => {
    const io = fakeIo({ answer: { findings: [] } });
    await replayer(io, { baseClone: REPO }).replay(c());
    const order = orderOf(io);
    const plan = buildPassPlan(cfg, parseUnifiedDiff(HANDLER_DIFF)).pass_plan;
    expect(plan.length).toBeGreaterThan(0);
    for (const row of plan) expect(order).toContain(`\`${row.agent}\``);
    expect(order).toContain("1 file(s)");
  });

  // The replay session loads the lens tools (`extensions/cli/lens.ts`), and
  // pi's native `subagent` is retired: an order naming it sends the session
  // looking for a tool it does not have.
  // MUTATION: drop `vocab: ENGINE_VOCAB` from replayOrder's renderPassPlan — this fails.
  it("names the lens tool the replay session loads, never the retired subagent", async () => {
    const io = fakeIo({ answer: { findings: [] } });
    await replayer(io, { baseClone: REPO }).replay(c());
    const order = orderOf(io);
    expect(order).toContain("| lens | lens to call |");
    expect(order).toContain("`lens`");
    expect(order).not.toMatch(/subagent/i);
  });

  // Lens selection reads each file's status and hunks: an added code file is
  // a placement question, which a status-less count of the same diff loses.
  it("plans from the diff's statuses and hunks, as a live round reads the files API", async () => {
    const added = [
      "diff --git a/app/services/new_module.py b/app/services/new_module.py",
      "new file mode 100644",
      "index 0000000..3333333",
      "--- /dev/null",
      "+++ b/app/services/new_module.py",
      `@@ -0,0 +1,40 @@`,
      ...Array.from({ length: 40 }, (_, i) => `+line_${i} = ${i}`),
      "",
    ].join("\n");
    const io = fakeIo({ answer: { findings: [] }, diff: added });
    await replayer(io, { baseClone: REPO }).replay(c());
    const order = orderOf(io);
    expect(order).toContain("pass-placement");
  });

  it("logs a scratch link it could not make, and still runs the case", async () => {
    const io = fakeIo({ answer: { findings: [] } });
    io.linkDir = (_t, l) => (l.endsWith("agents") ? "EPERM: operation not permitted" : undefined);
    const lines: string[] = [];
    await replayer(io, { baseClone: REPO, log: (l) => lines.push(l) }).replay(c());
    expect(lines.filter((l) => l.includes("could not link"))).toEqual([
      `replay: could not link ${join(SCRATCH, "state", "agents")} -> ${join(SANDBOX, "state", "agents")} (EPERM: operation not permitted)`,
    ]);
    expect(io.spawned).toHaveLength(1);
  });

  it("gives the session the pass agents and the exec guard, and no scripts/", async () => {
    const io = fakeIo({ answer: { findings: [] } });
    await replayer(io, { baseClone: REPO }).replay(c());
    const linked = io.links.map(([, l]) => l);
    expect(linked).toContain(join(SCRATCH, "extensions"));
    expect(linked).toContain(join(SCRATCH, "state", "agents"));
    expect(linked.some((l) => l.endsWith("/scripts"))).toBe(false);
  });

  it("reads back what the session wrote", async () => {
    const io = fakeIo({
      answer: {
        findings: [
          { path: "app/handler.py", line: "42", tag: "[blocker]", text: "token may be None" },
          { path: "", text: "no path" },
          { path: "x.py", text: "  " },
        ],
      },
    });
    const out = await replayer(io, { baseClone: REPO }).replay(c());
    expect(out).toEqual([
      { path: "app/handler.py", text: "token may be None", line: 42, tag: "[blocker]" },
    ]);
  });

  it("reads a path written under the scratch tree as the repo file it names", async () => {
    const tree = replayer(fakeIo()).treePath(c());
    const io = fakeIo({
      answer: [{ path: `${tree}/app/handler.py`, line: 42, text: "token may be None" }],
    });
    const out = await replayer(io, { baseClone: REPO }).replay(c());
    expect(out.map((f) => f.path)).toEqual(["app/handler.py"]);
  });

  it("returns nothing (and so scores VACUOUS) when the session never answers", async () => {
    const io = fakeIo();
    const out = await replayer(io, { baseClone: REPO }).replay(c());
    expect(out).toEqual([]);
  });

  it("always kills the session and removes the scratch tree", async () => {
    const io = fakeIo();
    const r = replayer(io, { baseClone: REPO });
    await r.replay(c());
    expect(io.killed).toEqual([r.sessionName(c().pr)]);
    expect(
      io.calls.filter((k) => k.startsWith("git worktree remove")).length,
    ).toBeGreaterThanOrEqual(1);
  });

  it("tears down even when the order-file write throws after the tree exists", async () => {
    // A throw between prepareTree's success and the session spawn must still
    // run teardown, or a registered scratch worktree leaks.
    const io = fakeIo();
    io.writeFile = (p: string) => {
      if (p.endsWith("order.md")) throw new Error("disk full");
    };
    const r = replayer(io, { baseClone: REPO });
    await expect(r.replay(c())).rejects.toThrow(/disk full/);
    expect(io.spawned).toEqual([]); // it never got to the session…
    // …but teardown still ran: the kill is teardown's alone (prepareTree
    // never kills), and the second remove is teardown's (the first is
    // prepareTree's own pre-add cleanup).
    expect(io.killed).toEqual([r.sessionName(c().pr)]);
    expect(io.calls.filter((k) => k.startsWith("git worktree remove")).length).toBe(2);
  });
});

describe("selfscan2: replay harness faults and isolation", () => {
  const c = () => set.cases[0]!;

  it("a failed scratch checkout is a harness fault: no session is asked to review a missing tree", async () => {
    const io = fakeIo({
      worktreeAddFails: true,
      answer: { findings: [{ path: "a.py", text: "x" }] },
    });
    const lines: string[] = [];
    const r = replayer(io, { baseClone: REPO, log: (l) => lines.push(l) });
    const out = await r.replay(c());
    expect(out).toEqual([]); // scored VACUOUS, which the report reads as a harness fault
    expect(io.spawned).toEqual([]);
    expect(lines.join("\n")).toMatch(/worktree add failed/);
    // teardown still ran
    expect(io.calls.filter((k) => k.startsWith("git worktree remove")).length).toBe(2);
  });

  it("reports the findings path and last parse error when malformed output never settles", async () => {
    const io = fakeIo();
    io.readFile = (path) => (path.endsWith(FINDINGS_FILE) ? "{broken json" : null);
    const lines: string[] = [];
    await replayer(io, { baseClone: REPO, log: (line) => lines.push(line) }).replay(c());
    expect(lines.join("\n")).toMatch(/invalid.*findings\.json|findings\.json.*invalid/);
    expect(lines.join("\n")).toMatch(/JSON|position|property/i);
  });

  it("two runs never share a case's tree, order or findings file", () => {
    const a = replayer(fakeIo(), { runId: "a" });
    const b = replayer(fakeIo(), { runId: "b" });
    expect(a.caseDir(c())).not.toBe(b.caseDir(c()));
    expect(a.treePath(c())).not.toBe(b.treePath(c()));
    expect(a.caseDir(c()).startsWith(`${SCRATCH}/`)).toBe(true);
  });

  // A case is one review, and two reviewers (or one reviewer twice) can each
  // review the same PR: keyed by the PR alone, the second case cleared the
  // first's findings and overwrote its order, which the run keeps for audit.
  // MUTATION: key caseDir by the PR alone again — this fails.
  it("two reviews of one PR each keep their own order and findings for the audit", async () => {
    const first = c();
    const second: RegressionCase = { ...first, id: `${first.id}-again`, reviewer: "another" };
    const twice: RegressionCase = { ...first, submittedAt: "2026-01-02T00:00:00Z" };
    const io = fakeIo();
    // Each session answers into the findings file its own order names.
    io.injectOrder = async (_name, body) => {
      const path = /`([^`]+\/findings\.json)`/.exec(body)![1]!;
      io.files.set(path, JSON.stringify({ findings: [{ path: "a.py", text: path }] }));
    };
    const r = replayer(io, { baseClone: REPO });
    for (const kase of [first, second, twice]) await r.replay(kase);
    const dirs = [first, second, twice].map((kase) => r.caseDir(kase));
    expect(new Set(dirs).size).toBe(3);
    for (const dir of dirs) {
      expect(io.files.has(join(dir, FINDINGS_FILE)), dir).toBe(true);
      expect(io.files.has(join(dir, "order.md")), dir).toBe(true);
      expect(dir.startsWith(join(SCRATCH, "run-t1", `pr-${first.pr}`))).toBe(true);
    }
  });

  // `git worktree add` runs the clone's post-checkout hook, and a fetch or a
  // diff can reach its fsmonitor: the replay is read-only, so every git it
  // starts carries the daemon's pins, whatever runner it was handed.
  // MUTATION: pass the caller's opts to git unchanged in nodeReplayIo's exec — this fails.
  it("runs every git with the daemon's git pins, through any runner", async () => {
    const base = mkdtempSync(join(tmpdir(), "qcr-replay-pins-"));
    try {
      const seen: Array<{ cmd: string; env: NodeJS.ProcessEnv | undefined }> = [];
      const io = await nodeReplayIo({
        cfg,
        sandboxRoot: join(base, "sandbox"),
        scratchRoot: join(base, "scratch"),
        exec: async (cmd, _args, o) => {
          seen.push({ cmd, env: o?.env });
          return { code: 0, stdout: "", stderr: "" };
        },
      });
      await io.exec("git", ["worktree", "add", "--detach", "/x", "abc"], { cwd: "/clone" });
      await io.exec("git", ["fetch", "--force", "origin"], { cwd: "/clone" });
      // The tool probes run first (tmux, then git), then the two calls.
      expect(seen.map((s) => s.cmd)).toEqual(["tmux", "git", "git", "git"]);
      for (const { env } of seen.filter((s) => s.cmd === "git")) {
        expect(env?.GIT_CONFIG_COUNT).toBe(String(DAEMON_GIT_PINS.length));
        DAEMON_GIT_PINS.forEach(([k, v], i) => {
          expect(env?.[`GIT_CONFIG_KEY_${i}`]).toBe(k);
          expect(env?.[`GIT_CONFIG_VALUE_${i}`]).toBe(v);
        });
      }
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  it("the replay's pi loads no memory extension and runs with QCR_REPLAY=1", async () => {
    const base = mkdtempSync(join(tmpdir(), "qcr-replay-io-"));
    try {
      const conf = join(base, "sandbox", "pihome", ".openviking", "ovcli.conf");
      mkdirSync(dirname(conf), { recursive: true });
      writeFileSync(conf, "live credentials stay untouched");
      const argvs: string[][] = [];
      const io = await nodeReplayIo({
        cfg,
        sandboxRoot: join(base, "sandbox"),
        scratchRoot: join(base, "scratch"),
        exec: async (cmd, args) => {
          if (cmd === "tmux" && args[0] === "new-session") argvs.push(args);
          return { code: 0, stdout: "", stderr: "" };
        },
      });
      await io.spawnSession("replay-t1-pr-1", "prompt", "m");
      const argv = argvs[0] ?? [];
      expect(argv.some((a) => a.endsWith("inject-bridge.ts"))).toBe(true);
      expect(argv.some((a) => a.includes("openviking-pi"))).toBe(false);
      // Layer 4 needs the exec guard in the session's own argv, and the
      // order's lens passes need the lens tools.
      expect(argv.some((a) => a.endsWith("cli/bash-guard.ts"))).toBe(true);
      expect(argv.some((a) => a.endsWith("cli/lens.ts"))).toBe(true);
      expect(argv).toContain("QCR_REPLAY=1");
      expect(readFileSync(conf, "utf8")).toBe("live credentials stay untouched");
      // Every extension loads from the sandbox's own tree, never through the
      // scratch root, which links in only extensions/ and state/agents: pi
      // resolves an extension's imports (the core's package) from the path it
      // was given. And each one is a file the real tree has. The core's own
      // extension is the core package's file, which the replay keeps as is.
      // MUTATION: build the paths from the scratch root — this fails.
      const sandbox = join(base, "sandbox");
      const core = coreExtensionPath("finding-clusters");
      expect(argv).toContain(core);
      const extensions = argv.filter((a) => a.endsWith(".ts") && a !== core);
      expect(extensions.length).toBeGreaterThan(3);
      for (const p of extensions) {
        expect(p.startsWith(`${sandbox}/`), p).toBe(true);
        const rel = relative(sandbox, p);
        expect(existsSync(join(REPO_ROOT, rel)), rel).toBe(true);
      }
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  // `ReplayUnavailable` is "run it where pi lives": a machine without tmux or
  // git is that machine, and `qcr regression` answers it with exit 3 before
  // any case starts, never with the spawn's ENOENT escaping mid-run.
  // MUTATION: drop the tool probe from nodeReplayIo — this fails.
  it.each(["tmux", "git"])(
    "refuses as unavailable on a machine without %s, before a case runs",
    async (missing) => {
      const base = mkdtempSync(join(tmpdir(), "qcr-replay-tools-"));
      try {
        const calls: string[] = [];
        const made = nodeReplayIo({
          cfg,
          sandboxRoot: join(base, "sandbox"),
          scratchRoot: join(base, "scratch"),
          exec: async (cmd, args) => {
            calls.push(`${cmd} ${args.join(" ")}`);
            if (cmd === missing)
              throw Object.assign(new Error(`spawn ${cmd} ENOENT`), { code: "ENOENT" });
            return { code: 0, stdout: "", stderr: "" };
          },
        });
        await expect(made).rejects.toBeInstanceOf(ReplayUnavailable);
        await expect(made).rejects.toThrow(new RegExp(`${missing}.*not available`));
        expect(calls.some((c) => c.startsWith("tmux new-session"))).toBe(false);
      } finally {
        rmSync(base, { recursive: true, force: true });
      }
    },
  );

  it("refuses as unavailable when a tool answers its version probe with a failure", async () => {
    const base = mkdtempSync(join(tmpdir(), "qcr-replay-tools-"));
    try {
      const made = nodeReplayIo({
        cfg,
        sandboxRoot: join(base, "sandbox"),
        scratchRoot: join(base, "scratch"),
        exec: async (cmd) =>
          cmd === "tmux"
            ? { code: 127, stdout: "", stderr: "tmux: not found" }
            : { code: 0, stdout: "", stderr: "" },
      });
      await expect(made).rejects.toBeInstanceOf(ReplayUnavailable);
      await expect(made).rejects.toThrow(/tmux: not found/);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
});

describe("the findings parser", () => {
  it("accepts a bare array, coerces digit strings, and invents nothing", () => {
    expect(parseReplayFindings([{ path: "a.py", line: "7", text: "x" }])).toEqual([
      { path: "a.py", text: "x", line: 7 },
    ]);
    expect(parseReplayFindings({ findings: [{ path: "a.py", body: "x" }] })).toEqual([
      { path: "a.py", text: "x" },
    ]);
    expect(parseReplayFindings({ findings: "nope" })).toEqual([]);
    expect(parseReplayFindings(null)).toEqual([]);
  });
});

describe("qcr regression", () => {
  const baseDeps = (over: Record<string, unknown> = {}) => ({
    loadCaseSet: () => set,
    gate: DRY,
    makeReplay: async () => async (): Promise<SandboxFinding[]> => [],
    reportPath: (ranAt: string) => `/reports/regression-${ranAt}.md`,
    writeReport: () => {},
    log: () => {},
    logErr: () => {},
    ...over,
  });
  const SET = ["--set", "/cases.json"];

  it("parses its flags", () => {
    const a = parseRegressionArgs(
      [
        "--set",
        "/s.json",
        "--clone",
        "/c",
        "--change",
        "addendum X",
        "--limit",
        "3",
        "--out",
        "/o.md",
      ],
      true,
    );
    expect(a).toEqual({
      setPath: "/s.json",
      clonePath: "/c",
      changeUnderTest: "addendum X",
      limit: 3,
      outPath: "/o.md",
      json: true,
    });
    // The "(unnamed change)" default is applied where the run is built (regression.ts).
    expect(parseRegressionArgs([], false).changeUnderTest).toBeUndefined();
    expect(() => parseRegressionArgs(["--limit", "0"], false)).toThrow(/usage/);
  });

  // A bound the operator typed and the parser dropped runs the whole set: a
  // trailing value flag, one followed by another flag, and a mistyped flag
  // are each refused, never read as "no bound".
  // MUTATION: return `rest[i + 1]` whatever it is from the value reader, or
  // skip tokens the parser does not know — this fails.
  it("refuses a value flag with no operand and an argument it does not know", () => {
    for (const flag of ["--set", "--clone", "--change", "--limit", "--out"]) {
      expect(() => parseRegressionArgs([flag], false), flag).toThrow(/usage.*needs a value/s);
      expect(() => parseRegressionArgs([flag, "--limit", "2"], false), flag).toThrow(
        /usage.*needs a value/s,
      );
    }
    expect(() => parseRegressionArgs(["--limt", "3"], false)).toThrow(/usage.*unknown.*--limt/s);
    expect(() => parseRegressionArgs(["stray"], false)).toThrow(/usage.*unknown.*stray/s);
  });

  it("writes the investigation and exits 0 even when everything was missed", async () => {
    let written = "";
    const code = await runRegressionCli(
      parseRegressionArgs([...SET, "--change", "x"], false),
      baseDeps({ writeReport: (_: string, b: string) => (written = b) }) as never,
    );
    expect(code).toBe(0);
    expect(written).toContain("This is not a gate.");
  });

  it("exits 2 on a safety refusal and never builds a replay", async () => {
    let built = false;
    const code = await runRegressionCli(
      parseRegressionArgs(SET, false),
      baseDeps({
        gate: LIVE,
        makeReplay: async () => {
          built = true;
          return async () => [];
        },
      }) as never,
    );
    expect(code).toBe(2);
    expect(built).toBe(false);
  });

  it("exits 3 with an actionable message when pi is not on this machine", async () => {
    const lines: string[] = [];
    const code = await runRegressionCli(
      parseRegressionArgs(SET, false),
      baseDeps({
        makeReplay: async () => {
          throw new ReplayUnavailable(
            "regression replay: no base clone at /x. Run this where the sandbox's clone lives",
          );
        },
        log: (l: string) => lines.push(l),
      }) as never,
    );
    expect(code).toBe(3);
    expect(lines.join("\n")).toContain("no base clone");
  });

  it("honours --limit so a first run is cheap", async () => {
    const seen: RegressionCase[] = [];
    await runRegressionCli(
      parseRegressionArgs([...SET, "--limit", "2"], false),
      baseDeps({
        makeReplay: async () => async (c: RegressionCase) => {
          seen.push(c);
          return [];
        },
      }) as never,
    );
    expect(seen).toHaveLength(2);
  });

  it("the committed case set is a valid fixture for the instrument", () => {
    const committed = readCaseSet(join(REPO_ROOT, "tests/fixtures/regression-cases.json"));
    expect(committed.cases.length).toBeGreaterThan(0);
    // Its PRs and heads are invented, so no repository holds them: it can
    // exercise the instrument and can never replay — never a default.
    expect(committed.provenance).toMatch(/^SYNTHETIC/);
  });

  // The committed set's heads exist in no repository, so a default that read
  // it could only ever fetch the reviewed repo's unrelated PRs and refuse.
  // MUTATION: fall back to the committed set when --set is absent — this fails.
  it("refuses to run without --set, before it reads a set or builds a replay", async () => {
    const lines: string[] = [];
    let loaded = false;
    let built = false;
    const code = await runRegressionCli(
      parseRegressionArgs(["--change", "x"], false),
      baseDeps({
        loadCaseSet: () => {
          loaded = true;
          return set;
        },
        makeReplay: async () => {
          built = true;
          return async () => [];
        },
        log: (l: string) => lines.push(l),
      }) as never,
    );
    expect(code).toBe(2);
    expect(loaded).toBe(false);
    expect(built).toBe(false);
    expect(lines.join("\n")).toMatch(/--set <path>/);
    expect(lines.join("\n")).toMatch(/synthetic/i);
  });

  // stdout under --json is one JSON document; the replay's progress and a
  // refusal go to stderr. MUTATION: hand makeReplay deps.log under --json —
  // this fails.
  it("--json writes only the JSON result to stdout; progress goes to stderr", async () => {
    const out: string[] = [];
    const err: string[] = [];
    const code = await runRegressionCli(
      parseRegressionArgs([...SET, "--limit", "1"], true),
      baseDeps({
        makeReplay: async (_g: unknown, log: (l: string) => void) => {
          log("replay: building the scratch tree");
          return async (c: RegressionCase) => {
            log(`replay: ${c.id} produced 0 finding(s)`);
            return [];
          };
        },
        log: (l: string) => out.push(l),
        logErr: (l: string) => err.push(l),
      }) as never,
    );
    expect(code).toBe(0);
    expect(out).toHaveLength(1);
    expect(JSON.parse(out[0]!)).toMatchObject({ cases: 1 });
    expect(err.join("\n")).toMatch(/replay: building the scratch tree/);
    expect(err.join("\n")).toMatch(/produced 0 finding/);
    // Without --json the same progress is the terminal's, on stdout.
    const plain: string[] = [];
    await runRegressionCli(
      parseRegressionArgs([...SET, "--limit", "1"], false),
      baseDeps({
        makeReplay: async (_g: unknown, log: (l: string) => void) => {
          log("replay: building the scratch tree");
          return async () => [];
        },
        log: (l: string) => plain.push(l),
        logErr: () => {
          throw new Error("nothing goes to stderr without --json");
        },
      }) as never,
    );
    expect(plain[0]).toBe("replay: building the scratch tree");
    expect(plain.some((l) => l.startsWith("regression: "))).toBe(true);
  });

  // The release image's app root and an installed package are read-only at
  // run time: only a checkout keeps its reports beside the code.
  // MUTATION: return join(root, "reports", …) whatever the install — this fails.
  it("writes its default report where the install can write: a checkout's reports/, else the state dir's", () => {
    const ranAt = "2026-12-01T10:20:30.456Z";
    const file = "regression-2026-12-01T10-20-30-456Z.md";
    expect(regressionReportPath("/home/u/qcr", "/home/u/qcr/state", ranAt, {})).toBe(
      `/home/u/qcr/reports/${file}`,
    );
    expect(regressionReportPath("/opt/qcr", "/opt/qcr/state", ranAt, {})).toBe(
      `/opt/qcr/state/reports/${file}`,
    );
    expect(
      regressionReportPath(
        "/usr/lib/node_modules/@quickchatai/quickreview",
        "/home/u/.local/state/qcr",
        ranAt,
        {},
      ),
    ).toBe(`/home/u/.local/state/qcr/reports/${file}`);
  });

  // A consumer parses stdout: with --json it carries the one JSON document and
  // nothing else, and every progress or refusal line goes to stderr.
  // MUTATION: hand makeReplay deps.log as its progress channel under --json — this fails.
  it("--json writes one JSON document on stdout and every progress line on stderr", async () => {
    const out: string[] = [];
    const err: string[] = [];
    const code = await runRegressionCli(
      parseRegressionArgs([...SET, "--limit", "1"], true),
      baseDeps({
        makeReplay: async (g: typeof DRY, progress: (line: string) => void) =>
          replayer(fakeIo({ answer: { findings: [{ path: "a.py", text: "x" }] } }), {
            gate: g,
            baseClone: REPO,
            log: progress,
          }).replay,
        log: (l: string) => out.push(l),
        logErr: (l: string) => err.push(l),
      }) as never,
    );
    expect(code).toBe(0);
    expect(out).toHaveLength(1);
    expect(JSON.parse(out[0]!)).toMatchObject({ cases: 1 });
    expect(err.join("\n")).toContain("produced 1 finding(s)");

    // A refusal under --json is a stderr line and an exit code, never stdout.
    out.length = 0;
    err.length = 0;
    expect(
      await runRegressionCli(
        parseRegressionArgs(SET, true),
        baseDeps({
          gate: LIVE,
          log: (l: string) => out.push(l),
          logErr: (l: string) => err.push(l),
        }) as never,
      ),
    ).toBe(2);
    expect(out).toEqual([]);
    expect(err.join("\n")).toContain("refused");
  });

  it("hands runRegression the same gate it asserted against", async () => {
    let handed: unknown;
    await runRegressionCli(
      parseRegressionArgs(SET, false),
      baseDeps({
        run: async (cases: RegressionCase[], deps: { gate: unknown }) => {
          handed = deps.gate;
          return runRegression(cases, { replay: async () => [], gate: DRY });
        },
      }) as never,
    );
    expect(handed).toBe(DRY);
  });
});

it("carries behaviour-delta omissions from the replay planner to the injected order", async () => {
  const diff = ["a.py", "b.py"]
    .map(
      (path) =>
        `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n-return old\n+return changed\n`,
    )
    .join("");
  const io = fakeIo({ answer: { findings: [] }, diff });
  const config = structuredClone(cfg);
  config.review.behaviour_delta = true;
  config.review.behaviour_delta_max_groups = 1;
  config.review.sweep_group_lines = 1;
  const planned = buildPassPlan(config, parseUnifiedDiff(diff));
  expect(planned.behaviour_unread).toHaveLength(1);
  await replayer(io, { cfg: config, baseClone: REPO }).replay(set.cases[0]!);
  const order = orderOf(io);
  expect(order).toContain("Base behaviour not compared");
  expect(order).toContain(planned.behaviour_unread![0]!);
});
