// One host process per bench case (src/bench/casehost.ts): the pool's argv for a
// case, the host's end in every shape (clean, killed, hung, stopped on the
// login), and what each pool records when a host dies. The host here is a small
// node script standing in for the bench cli, so nothing reaches a model.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  CASE_HOST_AUTH_STOP,
  caseHostArgv,
  describeHostEnd,
  exitWithParent,
  judgeCaseHosted,
  reviewCaseHosted,
  runCaseHost,
  type HostPool,
} from "../src/bench/casehost.js";
import { COMMAND_GROUPS_ENV, run as runCommand } from "../src/bench/exec.js";

vi.stubEnv("QCR_CONFIG", join(import.meta.dirname, "fixtures", "config.toml"));
const { safeId } = await import("../src/bench/aacr.js");
type BenchCase = import("../src/bench/aacr.js").BenchCase;
const { benchConfig, runFingerprint } = await import("../src/bench/runner.js");

const tmp = mkdtempSync(join(tmpdir(), "bench-casehost-"));
afterAll(() => {
  rmSync(tmp, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

const outDir = join(tmp, "out");
const hostLog = join(tmp, "hosts.log");
const entry = join(tmp, "fake-cli.cjs");

// The id says what the host does: crash (SIGKILL itself), hang, stop (the login
// would expire, exit 3), fail (exit 1), otherwise it finishes the case.
writeFileSync(
  entry,
  `
const fs = require("node:fs");
const path = require("node:path");
const a = process.argv.slice(2);
const get = (k) => a[a.indexOf(k) + 1];
const id = get("--only");
const out = get("--out");
fs.appendFileSync(process.env.HOST_LOG, JSON.stringify(a) + "\\n");
const caseDir = out ? path.join(out, "cases", id) : null;
if (caseDir) fs.mkdirSync(caseDir, { recursive: true });
if (id.includes("torn")) {
  fs.writeFileSync(path.join(caseDir, "case-summary.json"), '{"instance_id": "x", "stat');
  process.kill(process.pid, "SIGKILL");
}
if (id.includes("crash")) {
  if (caseDir) fs.writeFileSync(path.join(caseDir, "pi-events.jsonl"), '{"type":"session"}\\n');
  process.kill(process.pid, "SIGKILL");
}
if (id.includes("orphan")) {
  // A timed command the host started in a process group of its own, reported
  // as exec.ts reports one, then the host dies without stopping it.
  const cmd = require("node:child_process").spawn("sleep", ["60"], { detached: true, stdio: "ignore" });
  const groups = process.env.QCR_CASE_HOST_GROUPS;
  if (groups) fs.appendFileSync(groups, "+" + cmd.pid + "\\n");
  fs.writeFileSync(process.env.HOST_LOG + ".orphan", String(cmd.pid));
  process.kill(process.pid, "SIGKILL");
}
if (id.includes("pipe")) {
  // What the pool hands a host as stdin: an open pipe, not /dev/null.
  const st = fs.fstatSync(0);
  process.exit(st.isFIFO() || st.isSocket() ? 0 : 1);
}
if (id.includes("hang")) setInterval(() => {}, 1000);
else if (id.includes("stop")) process.exit(${CASE_HOST_AUTH_STOP});
else if (id.includes("fail")) process.exit(1);
else {
  if (a[0] === "review") fs.writeFileSync(path.join(caseDir, "case-summary.json"), JSON.stringify({ instance_id: id, status: "ok" }));
  process.exit(0);
}
`,
);

/** A process that still runs: signalable, and not a zombie awaiting its reaper. */
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  try {
    return !/^\d+ \(.*\) Z/.test(readFileSync(`/proc/${pid}/stat`, "utf8"));
  } catch {
    return true;
  }
}

const caseOf = (name: string): BenchCase => ({
  instance_id: `acme__${name}@abcdef0`,
  repo: "acme/widget",
  pr: 7,
  pr_url: "https://github.com/acme/widget/pull/7",
  base_commit: "b".repeat(40),
  head_commit: "a".repeat(40),
  language: "TypeScript",
  pr_category: "bug",
  change_line_count: 1,
  references: 1,
});

const lines: string[] = [];
const pool = (cmd: string, extra: string[] = []): HostPool => ({
  argv: [cmd, "--set", "s.json", "--out", outDir, "--concurrency", "3", ...extra],
  entry,
  env: { ...process.env, HOST_LOG: hostLog },
  log: (l) => lines.push(l),
});

beforeAll(() => mkdirSync(outDir, { recursive: true }));

describe("caseHostArgv", () => {
  it("replaces the pool's flags and keeps the rest, in the order given", () => {
    expect(
      caseHostArgv(
        [
          "review",
          "--set",
          "s.json",
          "--only",
          "a,b",
          "--concurrency",
          "3",
          "--phase",
          "all",
          "--timeout-min",
          "9",
          "--resume",
        ],
        "c1",
        { phase: "case" },
      ),
    ).toEqual([
      "review",
      "--set",
      "s.json",
      "--timeout-min",
      "9",
      "--resume",
      "--only",
      "c1",
      "--concurrency",
      "1",
      "--phase",
      "case",
      "--case-host",
    ]);
  });

  it("gives the judge no phase, and never doubles --case-host", () => {
    const argv = caseHostArgv(["defect-judge", "--case-host", "--rounds", "2"], "c1");
    expect(argv).toEqual([
      "defect-judge",
      "--rounds",
      "2",
      "--only",
      "c1",
      "--concurrency",
      "1",
      "--case-host",
    ]);
  });
});

describe("runCaseHost", () => {
  const run = (name: string, timeoutMs = 20_000) =>
    runCaseHost(caseHostArgv(["defect-judge", "--out", outDir], `acme__${name}@abcdef0`), {
      entry,
      env: { ...process.env, HOST_LOG: hostLog },
      timeoutMs,
    });

  it("reports a clean exit, an exit status and the login stop", async () => {
    expect(await run("ok")).toMatchObject({ code: 0, signal: null, timedOut: false });
    expect(await run("fail")).toMatchObject({ code: 1 });
    expect(await run("stop")).toMatchObject({ code: CASE_HOST_AUTH_STOP });
  });

  it("reports a host that was killed, with the signal", async () => {
    const end = await run("crash");
    expect(end).toMatchObject({ code: null, signal: "SIGKILL", timedOut: false });
    expect(describeHostEnd(end, 1000)).toMatch(/killed by SIGKILL/);
  });

  it("kills a host that outlives its wall clock", async () => {
    const t0 = Date.now();
    const end = await run("hang", 300);
    expect(end.timedOut).toBe(true);
    expect(Date.now() - t0).toBeLessThan(10_000);
    expect(describeHostEnd(end, 300)).toMatch(/outlived its wall clock/);
  });

  it("gives the host a pipe on stdin, the one it watches for its parent's death", async () => {
    expect(await run("pipe")).toMatchObject({ code: 0 });
  });

  // MUTATION: in runCaseHost's end, kill only the host's own group — this fails.
  it("stops a timed command the host left running in its own process group", async () => {
    const end = await run("orphan");
    expect(end).toMatchObject({ signal: "SIGKILL" });
    const pid = Number(readFileSync(`${hostLog}.orphan`, "utf8"));
    try {
      const deadline = Date.now() + 3_000;
      while (alive(pid) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 25));
      expect(alive(pid)).toBe(false);
    } finally {
      try {
        process.kill(-pid, "SIGKILL");
      } catch {
        // already gone
      }
    }
  });

  it("reports a host that cannot be started, without rejecting", async () => {
    const end = await runCaseHost(["x"], { entry, node: "/nonexistent/node", timeoutMs: 1000 });
    expect(end.spawnError).toBeDefined();
    expect(describeHostEnd(end, 1000)).toMatch(/could not be started/);
  });
});

describe("a case host's timed commands", () => {
  // MUTATION: drop the report in exec.ts `run` — this fails.
  it("are reported to the pool by process group as they start and end; an untimed one is not", async () => {
    const file = join(tmp, "groups-report");
    process.env[COMMAND_GROUPS_ENV] = file;
    try {
      await runCommand("sh", ["-c", "exit 0"], { timeoutMs: 30_000 });
      await runCommand("sh", ["-c", "exit 0"]);
    } finally {
      delete process.env[COMMAND_GROUPS_ENV];
    }
    const lines = readFileSync(file, "utf8").trim().split("\n");
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatch(/^\+\d+$/);
    expect(lines[1]).toBe(`-${lines[0]!.slice(1)}`);
  });
});

describe("exitWithParent", () => {
  it("stops the host when its stdin ends, and not before", () => {
    const stdin = new PassThrough();
    const orphaned = vi.fn();
    exitWithParent(stdin, orphaned);
    stdin.write("noise");
    expect(orphaned).not.toHaveBeenCalled();
    stdin.end();
    return new Promise<void>((done) =>
      setImmediate(() => {
        expect(orphaned).toHaveBeenCalledTimes(1);
        done();
      }),
    );
  });

  it("leaves a terminal alone", () => {
    const stdin = Object.assign(new PassThrough(), { isTTY: true });
    const orphaned = vi.fn();
    exitWithParent(stdin, orphaned);
    stdin.end();
    expect(stdin.listenerCount("end")).toBe(0);
    expect(orphaned).not.toHaveBeenCalled();
  });
});

describe("the judge's pool: a crash in one case leaves the other two finishing", () => {
  it("judges two, loses one, and says which", async () => {
    lines.length = 0;
    const cases = [caseOf("one"), caseOf("crash"), caseOf("three")];
    const results = await Promise.all(
      cases.map((c) =>
        judgeCaseHosted(c, pool("defect-judge"), { root: tmp, rounds: 1, timeoutMs: 60_000 }),
      ),
    );
    expect(results).toEqual(["judged", "unjudged", "judged"]);
    expect(lines.filter((l) => l.includes("acme__crash@abcdef0"))).toEqual([
      expect.stringMatching(/killed by SIGKILL/),
    ]);
    // Each host got exactly its own case, serially and with the host flag.
    const asked = readFileSync(hostLog, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as string[]);
    for (const c of cases) {
      const a = asked.find((x) => x[x.indexOf("--only") + 1] === c.instance_id)!;
      expect(a).toContain("--case-host");
      expect(a[a.indexOf("--concurrency") + 1]).toBe("1");
    }
  });

  it("maps the host's own exit statuses: its refusal is unjudged, the login stop is the pool's stop", async () => {
    expect(
      await judgeCaseHosted(caseOf("fail"), pool("defect-judge"), {
        root: tmp,
        rounds: 1,
        timeoutMs: 60_000,
      }),
    ).toBe("unjudged");
    expect(
      await judgeCaseHosted(caseOf("stop"), pool("defect-judge"), {
        root: tmp,
        rounds: 1,
        timeoutMs: 60_000,
      }),
    ).toBe("auth-stop");
  });

  it("cleans the checkout a dead host left on the wt volume", async () => {
    const leftover = join(tmp, "wt", `judge-${safeId(caseOf("crash").instance_id)}`);
    mkdirSync(leftover, { recursive: true });
    await judgeCaseHosted(caseOf("crash"), pool("defect-judge"), {
      root: tmp,
      rounds: 1,
      timeoutMs: 60_000,
    });
    expect(existsSync(leftover)).toBe(false);
  });
});

describe("the review's pool: a host that dies costs its case, recorded as a failed case", () => {
  const fingerprint = () =>
    runFingerprint(benchConfig(""), "", "", undefined, { runtime: "sdk", lens_runtime: "engine" });
  const caseDir = (c: BenchCase) => join(outDir, "cases", safeId(c.instance_id));

  it("returns the summary a finished host wrote", async () => {
    const c = caseOf("fine");
    mkdirSync(caseDir(c), { recursive: true });
    const s = await reviewCaseHosted(c, pool("review"), {
      root: tmp,
      outDir,
      fingerprint: fingerprint(),
      timeoutMs: 60_000,
    });
    expect(s).toMatchObject({ instance_id: c.instance_id, status: "ok" });
  });

  it("records a crashed host as failed, with empty result files and its event stream kept", async () => {
    const c = caseOf("crash");
    mkdirSync(caseDir(c), { recursive: true });
    // An earlier attempt's summary must not be taken for this attempt's.
    writeFileSync(join(caseDir(c), "case-summary.json"), JSON.stringify({ status: "ok" }));
    writeFileSync(join(caseDir(c), "outcome.json"), "{}");
    const s = await reviewCaseHosted(c, pool("review"), {
      root: tmp,
      outDir,
      fingerprint: fingerprint(),
      timeoutMs: 60_000,
    });
    expect(s.status).toBe("failed");
    expect(s.error).toMatch(/killed by SIGKILL/);
    expect(s.fingerprint?.engine).toEqual({ runtime: "sdk", lens_runtime: "engine" });
    const written = JSON.parse(readFileSync(join(caseDir(c), "case-summary.json"), "utf8")) as {
      status: string;
    };
    expect(written.status).toBe("failed");
    expect(existsSync(join(outDir, "results", "all", `${safeId(c.instance_id)}.json`))).toBe(true);
    // The host's stream is kept for the cost reader; the earlier attempt's file is not.
    expect(existsSync(join(caseDir(c), "pi-events.jsonl"))).toBe(true);
    expect(existsSync(join(caseDir(c), "outcome.json"))).toBe(false);
  });

  it("records a host that died mid-write of its summary as failed, not as a thrown parse error", async () => {
    const c = caseOf("torn");
    mkdirSync(caseDir(c), { recursive: true });
    const s = await reviewCaseHosted(c, pool("review"), {
      root: tmp,
      outDir,
      fingerprint: fingerprint(),
      timeoutMs: 60_000,
    });
    expect(s.status).toBe("failed");
    expect(s.error).toMatch(/unreadable summary/);
  });

  it("records a host that exits without a summary as failed", async () => {
    const c = caseOf("fail");
    mkdirSync(caseDir(c), { recursive: true });
    const s = await reviewCaseHosted(c, pool("review"), {
      root: tmp,
      outDir,
      fingerprint: fingerprint(),
      timeoutMs: 60_000,
    });
    expect(s.status).toBe("failed");
    expect(s.error).toMatch(/exited 1 without recording the case/);
  });
});
