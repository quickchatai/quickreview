// The parts of the shared CLI engine that need no CLI to be tested: the PATH a
// reviewed repository cannot add to, the child's environment, the limit handed out in
// parts, the record of what a CLI still keeps, one process, and the order in which a
// turn is told.
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { hostname, tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ExtensionFactory, ToolDefinition } from "@earendil-works/pi-coding-agent";
import {
  bashGuardConfigFromEnv,
  createBashGuard,
} from "@quickchatai/pi-quickreview/extensions/bash-guard.js";
import { createFindingClusters } from "@quickchatai/pi-quickreview/extensions/finding-clusters.js";
import {
  createLedgerPin,
  ledgerPinConfigFromEnv,
} from "@quickchatai/pi-quickreview/extensions/ledger-pin.js";
import { lensTools } from "@quickchatai/pi-quickreview/extensions/lens.js";
import { createStateExplore } from "@quickchatai/pi-quickreview/extensions/state-explore.js";
import { LensWave } from "@quickchatai/pi-quickreview/src/engine/lens/wave.js";
import {
  DEFAULT_TOOLS,
  sessionTools,
  type HostSessionSpec,
} from "@quickchatai/pi-quickreview/src/engine/pisdk.js";
import { createToolFence } from "@quickchatai/pi-quickreview/src/engine/toolfence.js";
import { providerErrorKind } from "@quickchatai/pi-quickreview/src/modelerrors.js";
import { cliEnv } from "../src/engine/cli/env.js";
import { TurnEvents } from "../src/engine/cli/events.js";
import {
  recordLeftovers,
  removeSocketDir,
  socketDirFor,
  sweepLeftovers,
  type ProcessFacts,
} from "../src/engine/cli/leftovers.js";
import { cleanPath, findCommand } from "../src/engine/cli/path.js";
import { hostTag, runOnceIn, startCli } from "../src/engine/cli/process.js";
import { openPurse } from "../src/engine/cli/purse.js";
import { FAILURE_LEADS, effortFor, failureText } from "../src/engine/cli/session.js";
import { toolsFor } from "../src/engine/cli/tools.js";

let dir: string;
beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "cli-parts-")));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

/** An executable that prints its own path. */
function program(...at: string[]): string {
  const file = join(dir, ...at);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `#!/bin/sh\necho ${file}\n`, { mode: 0o755 });
  return file;
}

describe("the PATH of an engine run", () => {
  // MUTATION: return the PATH as given in `cleanPath`.
  it("has nothing in it that the reviewed code could supply", () => {
    const repo = join(dir, "home", "code", "repo");
    mkdirSync(join(repo, "src"), { recursive: true });
    for (const name of ["acme", "node", "rg", "git"]) {
      program("home", "code", "repo", "node_modules", ".bin", name);
      program("home", "code", "repo", "tools", name);
      program("home", "code", "node_modules", ".bin", name);
      program("home", "node_modules", ".bin", name);
      program("trees", "run-1", "bin", name);
    }
    // From outside the repository, but into it.
    symlinkSync(join(repo, "tools"), join(dir, "innocent"));
    // And the repository itself under another name.
    symlinkSync(repo, join(dir, "alias"));
    program("bin", "git");
    program("cache", "_npx", "1", "node_modules", ".bin", "qcr");
    const good = [join(dir, "bin"), join(dir, "cache", "_npx", "1", "node_modules", ".bin")];
    const bad = [
      join(repo, "node_modules", ".bin"),
      join(repo, "src", "node_modules", ".bin"),
      join(dir, "home", "code", "node_modules", ".bin"),
      `${join(dir, "home", "node_modules", ".bin")}/`,
      join(dir, "node_modules", ".bin"),
      "/node_modules/.bin",
      join(repo, "tools"),
      repo,
      join(dir, "alias", "tools"),
      join(dir, "innocent"),
      join(dir, "trees", "run-1", "bin"),
      `${dir}/bin/../home/code/repo/tools`,
      "node_modules/.bin",
      "tools",
      ".",
      "",
    ];
    const cwd = join(repo, "src");
    const roots = [repo, join(dir, "trees", "run-1")];
    const path = [good[0], ...bad, good[1], "/usr/bin"].join(":");
    for (const from of [cwd, join(dir, "alias", "src")]) {
      const clean = cleanPath({ path, cwd: from, roots });
      expect(clean.path).toBe([...good, "/usr/bin"].join(":"));
      expect(clean.dropped).toHaveLength(bad.length);
      expect(findCommand("git", clean)).toEqual({ ok: true, exe: join(dir, "bin", "git") });
      expect(findCommand("acme", clean)).toEqual({
        ok: false,
        dropped: join(repo, "node_modules", ".bin", "acme"),
      });
    }
    // The same with the repository given under its other name.
    const alias = cleanPath({ path, cwd: dir, roots: [join(dir, "alias"), roots[1]!] });
    expect(alias.path).toBe([...good, "/usr/bin"].join(":"));
  });

  it("keeps a neighbour whose name only begins like the repository's", () => {
    const path = `${dir}/repo-tools/bin`;
    expect(cleanPath({ path, cwd: `${dir}/repo`, roots: [`${dir}/repo`] })).toEqual({
      path,
      dropped: [],
    });
    expect(cleanPath({ path: "", cwd: dir, roots: [] })).toEqual({ path: "", dropped: [dir] });
  });

  it("finds a file that can be run, behind its links, and nothing else", () => {
    const exe = program("share", "tool-1.2.3");
    mkdirSync(join(dir, "one", "tool"), { recursive: true });
    mkdirSync(join(dir, "two"));
    writeFileSync(join(dir, "two", "tool"), "not executable");
    chmodSync(join(dir, "two", "tool"), 0o644);
    mkdirSync(join(dir, "three"));
    symlinkSync(exe, join(dir, "three", "tool"));
    const path = ["one", "two", "three"].map((d) => join(dir, d)).join(":");
    expect(findCommand("tool", { path, dropped: [] })).toEqual({ ok: true, exe });
    expect(findCommand("other", { path, dropped: [dir] })).toEqual({ ok: false, dropped: null });
  });
});

describe("the CLI's environment", () => {
  // MUTATION: delete the GitHub names before the adapter's are added.
  it("is the list, the adapter's names and values, and never a GitHub token", () => {
    const source = {
      PATH: "/bin",
      LC_ALL: "C",
      HTTPS_PROXY: "http://proxy",
      XDG_CONFIG_HOME: "/x",
      PI_CODING_AGENT_DIR: "/pi",
      QCR_CONFIG: "/c",
      HOUSE_API_KEY: "house",
      OTHER_API_KEY: "other",
      CLOUD_REGION: "north",
      CLOUD_KEY: "key",
      NODE_OPTIONS: "--inspect",
      GH_TOKEN: "t",
      GITHUB_TOKEN: "t",
      GH_ENTERPRISE_TOKEN: "t",
      UNSET: undefined,
    };
    const base = {
      PATH: "/bin",
      LC_ALL: "C",
      HTTPS_PROXY: "http://proxy",
      XDG_CONFIG_HOME: "/x",
    };
    expect(cliEnv(source, [])).toEqual(base);
    expect(
      cliEnv(source, ["HOUSE_API_KEY", "CLOUD_*", "GH_*", "GITHUB_TOKEN", "UNSET", "NOT_THERE"], {
        GITHUB_TOKEN: "own",
        MODE: "quiet",
        PATH: "/own",
      }),
    ).toEqual({
      ...base,
      PATH: "/own",
      HOUSE_API_KEY: "house",
      CLOUD_REGION: "north",
      CLOUD_KEY: "key",
      MODE: "quiet",
    });
  });
});

describe("the limit in parts", () => {
  it("gives the lead two parts and each lens one, and no more than there is", () => {
    const purse = openPurse({ capUsd: 15, lensSlots: 4 });
    expect(purse.take("lead")).toBe(5);
    expect([1, 2, 3, 4].map(() => purse.take("lens"))).toEqual([2.5, 2.5, 2.5, 2.5]);
    expect(purse.take("lens")).toBeNull();
    purse.settle("lens", 2.5, 0.5);
    expect(purse.take("lens")).toBe(2);
    purse.settle("lens", 2.5, 2.4);
    // Less than a tenth of a part is left: nothing starts on that.
    expect(purse.take("lens")).toBeNull();
    purse.settle("lead", 5, 1);
    expect(purse.take("lead", 3)).toBe(3);
  });

  it("gives a session with no lens beside it the whole", () => {
    const purse = openPurse({ capUsd: 0.4, lensSlots: 0 });
    expect(purse.take("lead")).toBe(0.4);
    purse.settle("lead", 0.4, 0.1);
    expect(purse.take("lead")).toBe(0.3);
  });

  // MUTATION: hand out `want` instead of the least of it and what is free; count an
  // untold cost as nothing; give back what was handed and forget what was spent.
  it("never hands out more than the limit, whatever comes back", () => {
    let seed = 7;
    const random = (): number => (seed = (seed * 48_271) % 2_147_483_647) / 2_147_483_647;
    for (const [capUsd, lensSlots] of [
      [15, 4],
      [0.1, 4],
      [0.03, 4],
      [3, 0],
      [10 / 3, 7],
    ] as const) {
      const purse = openPurse({ capUsd, lensSlots });
      const out: ["lead" | "lens", number][] = [];
      let spent = 0;
      for (let i = 0; i < 400; i++) {
        const who = random() < 0.3 ? "lead" : "lens";
        const got = purse.take(who, random() < 0.5 ? undefined : 1);
        if (got !== null) {
          expect(got).toBeGreaterThanOrEqual(0.01);
          out.push([who, got]);
        }
        expect(spent + out.reduce((sum, [, part]) => sum + part, 0)).toBeLessThanOrEqual(
          capUsd + 1e-9,
        );
        if (random() < 0.6 && out.length > 0) {
          const [from, back] = out.shift()!;
          const cost = random() < 0.3 ? null : random() * back;
          purse.settle(from, back, cost);
          spent += cost ?? back;
        }
      }
      expect(spent).toBeGreaterThan(0);
    }
  });

  // MUTATION: count the lead among those who may give something back, wake nobody in
  // `settle`, or leave the look at `until` out of the wait.
  it("gives what a lens did not use to one who waits, and says when nothing will come", async () => {
    const purse = openPurse({ capUsd: 0.6, lensSlots: 1 });
    expect(purse.take("lead")).toBe(0.4);
    expect(await purse.takeWhenFree()).toBe(0.2);
    const stop = new AbortController();
    const got: string[] = [];
    const wait = async (who: string, until?: AbortSignal, atMost?: number): Promise<void> =>
      void got.push(`${who} ${await purse.takeWhenFree(until, atMost)}`);
    const stopped = wait("stopped", stop.signal);
    const waits = [wait("one", new AbortController().signal), wait("two", undefined, 0.1)];
    stop.abort();
    await stopped;
    await wait("late", stop.signal);
    expect(got.splice(0)).toEqual(["stopped null", "late null"]);
    purse.settle("lens", 0.2, 0.05);
    await waits[0];
    expect(got).toEqual(["one 0.15"]);
    purse.settle("lens", 0.15, 0);
    await waits[1];
    expect(got).toEqual(["one 0.15", "two 0.1"]);
    purse.settle("lens", 0.1, 0.15);
    // The lead holds the rest, and gives nothing back before its turn is over.
    expect(await purse.takeWhenFree()).toBeNull();
  });

  it("starts nothing on less than a cent, and a small limit at all", () => {
    expect(openPurse({ capUsd: 0.009, lensSlots: 0 }).take("lead")).toBeNull();
    const small = openPurse({ capUsd: 0.05, lensSlots: 4 });
    expect(small.take("lens")).toBe(0.01);
    expect(small.take("lead", 0.001)).toBeNull();
    // A session that passed its part by its last reply takes from the others.
    small.settle("lens", 0.01, 0.045);
    expect(small.take("lens")).toBeNull();
  });
});

describe("what a CLI still keeps, on record", () => {
  const facts = (over: Partial<ProcessFacts> = {}): ProcessFacts => ({
    pid: 4242,
    start: "100",
    alive: () => false,
    ...over,
  });
  const tmpDir = (): string => join(dir, "tmp");
  const paths = () => ({
    openDir: join(dir, "state", "open"),
    scratch: join(tmpDir(), "review-run"),
  });
  /** A run that was killed with two sessions open. */
  function killed(proc = facts(), kept = true): string[] {
    const { openDir, scratch } = paths();
    const works = ["1", "2"].map((n) => join(scratch, "cli", n, "work"));
    for (const w of works) mkdirSync(w, { recursive: true });
    const record = recordLeftovers({ openDir, scratch, proc });
    for (const w of works) record.add(w, kept);
    mkdirSync(socketDirFor(scratch), { recursive: true });
    writeFileSync(join(socketDirFor(scratch), "ab.sock"), "");
    return works;
  }
  const list = (d: string): string[] => (existsSync(d) ? readdirSync(d) : []);

  it("is on disk when `add` returns, and gone when `drop` does", () => {
    const { openDir, scratch } = paths();
    const record = recordLeftovers({ openDir, scratch, proc: facts() });
    expect(existsSync(openDir)).toBe(false);
    record.add("/a", true);
    record.add("/a", true);
    expect(list(openDir)).toHaveLength(1);
    expect(statSync(join(openDir, list(openDir)[0]!)).mode & 0o777).toBe(0o600);
    record.add("/b", false);
    record.drop("/a");
    expect(
      list(openDir)
        .map((f) => readFileSync(join(openDir, f), "utf8"))
        .join(),
    ).toContain("/b");
    record.drop("/b");
    record.drop("/c");
    expect(list(openDir)).toEqual([]);
  });

  it("of a dead process is cleared, with its folders", async () => {
    const works = killed();
    const asked: string[] = [];
    const { openDir, scratch } = paths();
    expect(
      await sweepLeftovers({
        tmpDir: tmpDir(),
        openDir,
        proc: facts({ pid: 1 }),
        forget: (w) => Promise.resolve(void asked.push(w)).then(() => null),
      }),
    ).toEqual([]);
    expect(asked.sort()).toEqual(works);
    expect(list(openDir)).toEqual([]);
    expect(existsSync(scratch)).toBe(false);
    expect(existsSync(socketDirFor(scratch))).toBe(false);
  });

  // MUTATION: ask whatever the record says.
  it("of sessions the CLI keeps nothing of is cleared without asking it", async () => {
    killed(facts(), false);
    const { openDir, scratch } = paths();
    const forget = (): Promise<never> => Promise.reject(new Error("asked"));
    expect(await sweepLeftovers({ tmpDir: tmpDir(), openDir, proc: facts(), forget })).toEqual([]);
    expect(list(openDir)).toEqual([]);
    expect(existsSync(scratch)).toBe(false);
    expect(existsSync(socketDirFor(scratch))).toBe(false);
  });

  // MUTATION: ask `alive` for the pid alone.
  it("of a live process is left alone, and a pid that was given again is not that process", async () => {
    const works = killed();
    const { openDir } = paths();
    const asked: string[] = [];
    const sweep = (started: string) =>
      sweepLeftovers({
        tmpDir: tmpDir(),
        openDir,
        proc: facts({ alive: (pid, start) => pid === 4242 && start === started }),
        forget: (w) => Promise.resolve(void asked.push(w)).then(() => null),
      });
    await sweep("100");
    expect(asked).toEqual([]);
    expect(list(openDir)).toHaveLength(2);
    await sweep("999");
    expect(asked.sort()).toEqual(works);
    removeSocketDir(socketDirFor(paths().scratch));
  });

  // MUTATION: ask `alive` whatever host a record names: a sweep in a container that shares
  // the state home takes a run on its host for dead, and removes the folders it works in.
  it("of another host is left alone until no run could still go on there", async () => {
    const works = killed();
    const { openDir, scratch } = paths();
    const files = list(openDir).map((f) => join(openDir, f));
    for (const f of files) {
      const record = JSON.parse(readFileSync(f, "utf8")) as { host: string };
      expect(record.host).toBe(hostname());
      writeFileSync(f, JSON.stringify({ ...record, host: "another" }));
    }
    const asked: string[] = [];
    const sweep = () =>
      sweepLeftovers({
        tmpDir: tmpDir(),
        openDir,
        proc: facts(),
        forget: (w) => Promise.resolve(void asked.push(w)).then(() => null),
      });
    expect(await sweep()).toEqual([]);
    expect([asked, list(openDir).length, existsSync(scratch)]).toEqual([[], 2, true]);
    const longAgo = Date.now() / 1000 - 4 * 24 * 60 * 60;
    for (const f of files) utimesSync(f, longAgo, longAgo);
    expect(await sweep()).toEqual([]);
    expect(asked.sort()).toEqual(works);
    expect([list(openDir), existsSync(scratch)]).toEqual([[], false]);
  });

  // A laptop's name can change with its network, and a scan has no time limit.
  // MUTATION: go by the age alone where the host is another one, or judge each record by
  // itself: a long run loses the folder it works in.
  it("of a run that still goes on is left alone, however old its first record is", async () => {
    killed();
    const { openDir, scratch } = paths();
    const files = list(openDir).map((f) => join(openDir, f));
    const longAgo = Date.now() / 1000 - 4 * 24 * 60 * 60;
    for (const f of files) {
      const record = JSON.parse(readFileSync(f, "utf8")) as object;
      writeFileSync(f, JSON.stringify({ ...record, host: "another" }));
      utimesSync(f, longAgo, longAgo);
    }
    const forget = (): Promise<never> => Promise.reject(new Error("asked"));
    const sweep = (proc: ProcessFacts) =>
      sweepLeftovers({ tmpDir: tmpDir(), openDir, proc, forget });
    expect(await sweep(facts({ alive: (_, start) => start === "100" }))).toEqual([]);
    const now = Date.now() / 1000;
    utimesSync(files[1]!, now, now);
    expect(await sweep(facts())).toEqual([]);
    expect([list(openDir).length, existsSync(scratch)]).toEqual([2, true]);
  });

  // MUTATION: leave `hostTag` out of the name of the folder, or do not ask for it.
  it("of a single call goes with its process, and one of another host only when it is old", async () => {
    const ours = basename(runOnceIn({ exe: "/x", scratch: tmpDir(), env: {} }).dir);
    const theirs = ours.replace(hostTag(), "0".repeat(8));
    for (const d of [ours, theirs]) mkdirSync(join(tmpDir(), d, "work"), { recursive: true });
    const { openDir } = paths();
    const forget = (): Promise<never> => Promise.reject(new Error("asked"));
    const sweep = () => sweepLeftovers({ tmpDir: tmpDir(), openDir, proc: facts(), forget });
    await sweep();
    expect(list(tmpDir())).toEqual([theirs]);
    const longAgo = Date.now() / 1000 - 4 * 24 * 60 * 60;
    utimesSync(join(tmpDir(), theirs), longAgo, longAgo);
    await sweep();
    expect(list(tmpDir())).toEqual([]);
  });

  it("stays when it cannot be cleared, and the person is told", async () => {
    const [one, two] = killed();
    const { openDir, scratch } = paths();
    const lines = await sweepLeftovers({
      tmpDir: tmpDir(),
      openDir,
      proc: facts(),
      forget: (w) =>
        w === one ? Promise.reject(new Error("no such command")) : Promise.resolve(null),
    });
    expect(lines).toEqual([`could not clear ${one}: no such command`]);
    expect(list(openDir)).toHaveLength(1);
    expect(existsSync(two!)).toBe(true);
    expect(
      await sweepLeftovers({
        tmpDir: tmpDir(),
        openDir,
        proc: facts(),
        forget: () => Promise.resolve(null),
      }),
    ).toEqual([]);
    expect(existsSync(scratch)).toBe(false);
  });

  // A record is all that leads to a run's folder, and a sweep can end at any moment: a wait
  // gives up, or the person presses Ctrl-C.
  // MUTATION: remove each record as soon as its session is forgotten, or the folders only
  // once every run was gone through: the first run's folder stays, and nothing names it.
  it("cut short, leaves no folder that no record leads to", async () => {
    const first = killed();
    const { openDir, scratch } = paths();
    const second = join(tmpDir(), "review-second");
    const work = join(second, "cli", "1", "work");
    mkdirSync(work, { recursive: true });
    recordLeftovers({ openDir, scratch: second, proc: facts({ pid: 4243 }) }).add(work, true);
    const named = (): string[] => [
      ...new Set(
        list(openDir).map(
          (f) =>
            (JSON.parse(readFileSync(join(openDir, f), "utf8")) as { scratch: string }).scratch,
        ),
      ),
    ];
    const here = (): string[] => list(tmpDir()).map((d) => join(tmpDir(), d));
    const seen: string[] = [];
    // Each call is a moment at which the process could end.
    const forget = (w: string): Promise<null> => {
      seen.push(w);
      expect(named().sort()).toEqual(here().sort());
      return Promise.resolve(null);
    };
    expect(await sweepLeftovers({ tmpDir: tmpDir(), openDir, proc: facts(), forget })).toEqual([]);
    expect(seen.sort()).toEqual([...first, work].sort());
    expect([existsSync(scratch), existsSync(second), list(openDir)]).toEqual([false, false, []]);
  });

  // MUTATION: leave out `late`: a run waits a minute for each session of every dead one.
  it("that is not reached in time is left for the next sweep", async () => {
    const works = killed();
    const { openDir, scratch } = paths();
    const asked: string[] = [];
    const sweep = (late?: () => boolean) =>
      sweepLeftovers({
        tmpDir: tmpDir(),
        openDir,
        proc: facts(),
        forget: (w) => Promise.resolve(void asked.push(w)).then(() => null),
        ...(late ? { late } : {}),
      });
    expect(await sweep(() => asked.length > 0)).toEqual([]);
    expect(asked).toHaveLength(1);
    // The run's folder goes only with its last session, and so its records stay.
    expect(existsSync(scratch)).toBe(true);
    expect(list(openDir)).not.toEqual([]);
    await sweep();
    expect(new Set(asked)).toEqual(new Set(works));
    expect([existsSync(scratch), list(openDir)]).toEqual([false, []]);
  });

  // MUTATION: make `ofARun` return true, leave out one of its three questions, or ask with
  // the paths as they are spelled. A record here names only folders of this test, never the
  // root or a home folder: code that is broken would delete them.
  it("deletes no folder that is not a run's own, whatever a record says, nor has it forgotten", async () => {
    const { openDir } = paths();
    const theirs = join(dir, "home", "cli", "1", "work");
    const [linked, half, other] = ["review-linked", "scan-half", "once-1"].map((name) =>
      join(tmpDir(), name),
    ) as [string, string, string];
    const notes = join(dir, "review-notes");
    for (const d of [theirs, openDir, join(half, "cli", "1")]) mkdirSync(d, { recursive: true });
    for (const d of [other, notes]) mkdirSync(join(d, "cli", "1", "work"), { recursive: true });
    symlinkSync(join(dir, "home"), linked);
    symlinkSync(theirs, join(half, "cli", "1", "work"));
    const records = [
      // All that a record can say of itself is right here. Only the place is not.
      { scratch: notes, work: join(notes, "cli", "1", "work"), kept: false },
      { scratch: join(dir, "home"), work: theirs, kept: false },
      { scratch: linked, work: join(linked, "cli", "1", "work") },
      { scratch: half, work: join(half, "cli", "1", "work") },
      { scratch: other, work: join(other, "cli", "1", "work") },
      { scratch: join(dir, "home"), work: "/somewhere/else" },
      { scratch: join(dir, "home"), work: join(dir, "home", "cli", "1") },
      { scratch: join(dir, "home"), work: join(dir, "home", "cli", "x", "work") },
      { scratch: dir, work: join(dir, "cli", "1", "work") },
      { scratch: tmpDir(), work: join(tmpDir(), "cli", "1", "work") },
      { scratch: "no-such-folder", work: "no-such-folder/cli/1/work" },
      { scratch: join(dir, "no-such-folder"), work: join(dir, "home") },
      { scratch: 7 },
    ];
    for (const [i, r] of records.entries())
      writeFileSync(join(openDir, `9-${i}.json`), JSON.stringify({ start: "1", ...r }));
    writeFileSync(join(openDir, "9-cc.json"), "");
    writeFileSync(join(openDir, "notes.txt"), "not a record");
    const asked: string[] = [];
    const forget = (work: string): Promise<null> => {
      asked.push(work);
      return Promise.resolve(null);
    };
    expect(await sweepLeftovers({ tmpDir: tmpDir(), openDir, proc: facts(), forget })).toEqual([]);
    expect(asked).toEqual([]);
    expect(list(openDir)).toEqual(["notes.txt"]);
    for (const d of [notes, theirs, linked, half, other]) expect(existsSync(d), d).toBe(true);
  });

  it("costs two looks for a folder when there is none", async () => {
    const forget = (): Promise<never> => Promise.reject(new Error("asked"));
    expect(
      await sweepLeftovers({ tmpDir: tmpDir(), openDir: join(dir, "no"), proc: facts(), forget }),
    ).toEqual([]);
    expect(existsSync(join(dir, "no"))).toBe(false);
  });
});

describe("one process", () => {
  it("gets its files, each new and private, and none outside its folder", async () => {
    mkdirSync(join(dir, "work"));
    writeFileSync(join(dir, "target"), "untouched");
    symlinkSync(join(dir, "target"), join(dir, "a.txt"));
    const start = (files: Record<string, string>) =>
      startCli({
        exe: "/bin/sh",
        start: { args: ["-c", "cat ../a.txt b.txt; cat"], files, stdin: "from stdin" },
        dir,
        work: join(dir, "work"),
        env: { PATH: "/usr/bin:/bin" },
        onLine: (l) => lines.push(l),
      });
    const lines: string[] = [];
    expect(await start({ "a.txt": "one\n", "work/b.txt": "two\r\n\n" }).done).toMatchObject({
      code: 0,
      signal: null,
    });
    expect(lines).toEqual(["one", "two", "", "from stdin"]);
    expect(readFileSync(join(dir, "target"), "utf8")).toBe("untouched");
    expect(statSync(join(dir, "a.txt")).mode & 0o777).toBe(0o600);
    for (const bad of ["../x", "/tmp/x", ".", "work/../../x"]) {
      const proc = start({ [bad]: "x" });
      expect(proc.pid).toBeUndefined();
      expect((await proc.done).stderr).toContain("its own folder");
    }
  });

  it("run once is told its folder, waits its turn and leaves nothing", async () => {
    const run = runOnceIn({
      exe: "/bin/sh",
      scratch: join(dir, "s"),
      env: { PATH: "/usr/bin:/bin" },
    });
    const script = 'pwd; ls ..; cat "$1"; echo; cat >&2; exit 3';
    const [a, b] = await Promise.all([
      run(["-c", script, "sh", join(run.dir, "f")], { files: { f: "text" }, stdin: "said" }),
      run(["-c", script, "sh", "/dev/null"]),
    ]);
    expect(a).toMatchObject({ code: 3, stderr: "said" });
    expect(a.stdout.split("\n")).toEqual([join(run.dir, "work"), "f", "work", "text"]);
    expect(b.stdout.split("\n")).toEqual([join(run.dir, "work"), "work", ""]);
    expect(readdirSync(join(dir, "s"))).toEqual([]);
    const slow = await run(["-c", "exec sleep 30"], { timeoutMs: 100 });
    expect(slow).toMatchObject({ signal: "SIGINT", stderr: "no answer within 0 s" });
    expect((await runOnceIn({ exe: "/none", scratch: dir, env: {} })([])).stderr).toContain(
      "ENOENT",
    );
  });

  // MUTATION: in process.ts read the child's streams without a look whether it has any.
  it("is a failed start, and not the end of ours, when no file can be opened any more", async () => {
    const script = [
      'import { openSync } from "node:fs";',
      "const { startCli } = await import(process.argv[1]);",
      'try { for (;;) openSync("/dev/null"); } catch {}',
      'const o = { exe: "/bin/sh", start: { args: [] }, dir: "/", work: "/", env: {}, onLine() {} };',
      "const proc = startCli(o);",
      "proc.stop();",
      "console.log(JSON.stringify({ pid: proc.pid ?? null, ...(await proc.done) }));",
    ].join("\n");
    const run = runOnceIn({ exe: "/bin/sh", scratch: join(dir, "s"), env: {} });
    const { stdout, stderr } = await run([
      "-c",
      'ulimit -n 100; exec "$0" --input-type=module -e "$@"',
      process.execPath,
      script,
      pathToFileURL(join(import.meta.dirname, "../src/engine/cli/process.ts")).href,
    ]);
    expect(stdout, stderr).not.toBe("");
    expect(JSON.parse(stdout)).toEqual({
      pid: null,
      code: null,
      signal: null,
      stderr: expect.stringContaining("EMFILE"),
    });
  });

  it("is done when it has ended, though something it left holds its output open", async () => {
    const began = Date.now();
    const lines: string[] = [];
    const exit = await startCli({
      exe: "/bin/sh",
      start: { args: ["-c", "sleep 8 & echo out"] },
      dir,
      work: dir,
      env: { PATH: "/usr/bin:/bin" },
      onLine: (l) => lines.push(l),
    }).done;
    expect(exit.code).toBe(0);
    expect(lines).toEqual(["out"]);
    expect(Date.now() - began).toBeLessThan(7_000);
  });
});

describe("a session's tools", () => {
  const runner = { run: () => Promise.reject(new Error("no pass runs here")) };
  /** A round's lead session, with everything it carries. */
  const round = (over: Partial<HostSessionSpec> = {}): HostSessionSpec => {
    const env = { PATH: "", HOME: dir, QCR_SANDBOX_ROOT: dir };
    const ledger = ledgerPinConfigFromEnv(env, dir);
    return {
      cwd: dir,
      env,
      tools: [...DEFAULT_TOOLS, ...LENS, "cluster_findings", "coverage_gaps", "state_explore"],
      extensions: [
        createBashGuard(bashGuardConfigFromEnv(env, dir)),
        createLedgerPin(ledger),
        createFindingClusters(),
        createStateExplore({ cwd: dir, path: "" }),
      ],
      customTools: lensTools({ runner, wave: new LensWave(), env }),
      ...over,
    };
  };
  const LENS = ["lens", "lens_wave"];
  const around = () => ({ fence: createToolFence(), home: dir, secretDirs: [join(dir, "login")] });
  const call = async (spec: HostSessionSpec, name: string, args: unknown) => {
    const tool = (await toolsFor(spec, around())).find((t) => t.name === name)!;
    const r = await tool.run({ id: "1", args }, new AbortController().signal, () => {});
    return `${r.isError ? "error: " : ""}${r.content.map((c) => c.text).join("")}`;
  };

  // MUTATION: reword a description in tools.ts.
  it("are the round's, each with the words and the schema it is defined with", async () => {
    const spec = round();
    const served = await toolsFor(spec, around());
    expect(served.map((t) => t.name)).toEqual(spec.tools);
    const registered: ToolDefinition[] = [];
    for (const extension of spec.extensions!)
      await extension({
        on: () => {},
        registerTool: (t: ToolDefinition) => void registered.push(t),
      } as never);
    const defined = [
      ...(await sessionTools({ cwd: dir, env: {}, names: spec.tools!, fence: createToolFence() })),
      ...spec.customTools!,
      ...registered,
    ];
    for (const t of served) {
      const { description, parameters } = defined.find((d) => d.name === t.name)!;
      expect({ description: t.description, schema: t.inputSchema }).toEqual({
        description,
        schema: parameters,
      });
    }
    expect(served.filter((t) => !t.readOnly).map((t) => t.name)).toEqual(["bash", "edit", "write"]);
  });

  it("are refused when a name is defined twice or not at all, or would be deaf", async () => {
    await expect(toolsFor(round({ tools: ["reed"] }), around())).rejects.toThrow(
      "no tool named reed",
    );
    const read = { name: "read" } as ToolDefinition;
    await expect(toolsFor(round({ customTools: [read] }), around())).rejects.toThrow(
      "more than once",
    );
    const deaf: ExtensionFactory = (pi) => void pi.on("context", () => undefined);
    await expect(toolsFor(round({ extensions: [deaf] }), around())).rejects.toThrow("context");
    // Named twice in the list, it is one tool still.
    expect(await toolsFor(round({ tools: ["read", "read"] }), around())).toHaveLength(1);
  });

  // MUTATION: leave `secretDirs` out; run the extensions' handlers before our guard.
  it("are judged by our guard and by each extension's, and one that throws refuses", async () => {
    writeFileSync(join(dir, "a.txt"), "text");
    mkdirSync(join(dir, "login"));
    writeFileSync(join(dir, "login", "key"), "nobody-may-read-this");
    expect(await call(round(), "read", { path: "a.txt" })).toBe("text");
    const bare = round({ extensions: [], tools: ["bash"], customTools: [] });
    expect(await call(bare, "bash", { command: "node -e 1" })).toContain("exec policy");
    for (const command of [`cat ${dir}/login/key`, "cat login/key", "cat ./lo*/key"])
      expect(await call(round(), "bash", { command })).toContain("exec policy");
    expect(await call(round(), "read", { path: "login/key" })).toContain("exec policy");
    const seen: unknown[] = [];
    const watcher: ExtensionFactory = (pi) => {
      pi.on("tool_call", (event, ctx) => {
        seen.push([event.toolName, event.toolCallId, event.input, ctx.cwd]);
      });
      pi.on("tool_call", () => {
        throw new Error("judge is ill");
      });
    };
    const spec = round({ extensions: [watcher], tools: ["read"], customTools: [] });
    expect(await call(spec, "read", { path: "a.txt" })).toBe("error: judge is ill");
    expect(seen).toEqual([["read", "1", { path: "a.txt" }, dir]]);
  });
});

describe("the words and levels a CLI is given", () => {
  it("each kind's lead is read as that kind", () => {
    for (const [kind, lead] of Object.entries(FAILURE_LEADS)) {
      expect(providerErrorKind(lead)).toBe(kind);
      expect(providerErrorKind(failureText({ kind: kind as "auth", text: "it said no" }))).toBe(
        kind,
      );
    }
  });

  it("a level is the same, else the nearest, the weaker of two", () => {
    const efforts = ["low", "medium", "high", "max"] as const;
    expect(effortFor("medium", efforts)).toBe("medium");
    expect(effortFor("off", efforts)).toBe("low");
    expect(effortFor("minimal", efforts)).toBe("low");
    expect(effortFor("xhigh", efforts)).toBe("high");
    expect(effortFor("medium", ["low", "high"])).toBe("low");
    expect(effortFor("high", [])).toBeNull();
    expect(effortFor(undefined, efforts)).toBeNull();
  });
});

describe("the order in which a turn is told", () => {
  interface Told {
    type: string;
    toolCallId?: string;
    message?: {
      role: string;
      content: { type: string; text?: string; id?: string }[];
      usage?: unknown;
    };
  }
  function turn(callIds = true) {
    const told: Told[] = [];
    const events = new TurnEvents({
      emit: (e) => told.push(e as unknown as Told),
      record: () => {},
      provider: "x-cli",
      model: () => "m",
      callIds,
    });
    events.begin("go");
    const call = (id: string, name = "read", args: unknown = {}) => ({ id, name, args });
    const end = (over: Partial<Parameters<TurnEvents["finish"]>[0]> = {}) =>
      events.finish({ stopReason: "stop", text: "", tokens: null, costUsd: 1, ...over });
    return {
      events,
      call,
      end,
      /** What was told, short: calls by id, model messages by what they hold. */
      story: () =>
        told.flatMap((e) => {
          if (e.type.startsWith("tool_execution_")) return [`${e.type.slice(15)} ${e.toolCallId}`];
          if (e.type !== "message_end" || e.message?.role !== "assistant") return [];
          return [`says ${e.message.content.map((c) => c.text ?? c.id).join("+")}`];
        }),
    };
  }
  const ok = { content: [{ type: "text", text: "r" }], isError: false };
  const asks = (id: string | null, args: unknown = {}, ours = true) => ({
    id,
    tool: "read",
    ours,
    args,
  });

  it("calls that began early wait for their own message, and not for another", () => {
    const { events, call, end, story } = turn();
    const [a, b, c] = [call("a"), call("b"), call("c")];
    events.callStarted(a);
    events.callEnded(a, ok);
    events.callStarted(b);
    events.message("first", [asks("a")], null);
    events.callUpdated(b, "some");
    events.callStarted(c);
    events.message("", [asks("b"), asks("c")], null);
    events.callEnded(c, ok);
    events.callEnded(b, ok);
    events.message("last", [], null);
    end();
    expect(story()).toEqual([
      "says first+a",
      "start a",
      "end a",
      "says b+c",
      "start b",
      "update b",
      "start c",
      "end c",
      "end b",
      "says last",
    ]);
  });

  it("without ids a call is its message's by tool and arguments, then by age", () => {
    const { events, call, end, story } = turn(false);
    const [x, y] = [call("s1", "read", { path: "x" }), call("s2", "read", { path: "y" })];
    events.message("", [asks(null, { path: "x" }), asks(null, { path: "y" })], null);
    events.callStarted(y);
    events.callStarted(x);
    const z = call("s3", "read", { path: "z" });
    events.callStarted(z);
    events.message("", [asks(null, { path: "Z" })], null);
    for (const c of [x, y, z]) events.callEnded(c, ok);
    end();
    expect(story()).toEqual([
      "says call_1+call_2",
      "start call_2",
      "start call_1",
      "says call_3",
      "start call_3",
      "end call_1",
      "end call_2",
      "end call_3",
      "says ",
    ]);
  });

  it("a call run twice under one id is told as two", () => {
    const { events, call, end, story } = turn();
    const [one, two] = [call("a"), call("a")];
    events.message("", [asks("a")], null);
    events.callStarted(one);
    events.callEnded(one, ok);
    events.callStarted(two);
    events.callEnded(two, ok);
    events.callEnded(two, ok);
    end();
    expect(story()).toEqual(["says a", "start a", "end a", "start a#2", "end a#2", "says "]);
  });

  it("calls whose message never came go out under one of their own, before the last", () => {
    const cut = turn();
    cut.events.delta("text", "I will ");
    const c = cut.call("a");
    cut.events.callStarted(c);
    cut.events.callEnded(c, ok);
    cut.end({ stopReason: "aborted" });
    expect(cut.story()).toEqual(["says I will +a", "start a", "end a", "says "]);

    // And they never push the answer out of its place.
    const { events, call, end, story } = turn();
    events.callStarted(call("a"));
    events.message("the answer", [], null);
    end();
    expect(story()).toEqual(["says a", "start a", "says the answer"]);
  });

  it("an answer that only the end carries is told, and one already told is not again", () => {
    const only = turn();
    only.end({ text: "the answer" });
    expect(only.story()).toEqual(["says the answer"]);
    const { events, end, story } = turn();
    events.message("said", [asks("a", {}, false)], null);
    end({ text: "said\n" });
    expect(story()).toEqual(["says said+a", "says "]);
  });

  // MUTATION: in `closing`, leave out any of its three lines.
  it("an answer that something followed is said again at the end, and no other words are", () => {
    const after = (then: (events: TurnEvents) => void, closing = "FINDINGS"): string[] => {
      const { events, end, story } = turn();
      events.message("Looking.", [asks("a", {}, false)], null);
      events.message("FINDINGS", [], null);
      then(events);
      end({ text: closing });
      return story().slice(1);
    };
    const twice = ["says FINDINGS", "says FINDINGS"];
    expect(after((e) => e.compaction())).toEqual(twice);
    expect(after((e) => e.delta("thinking", ""))).toEqual(twice);
    expect(after((e) => e.retry(1, "busy"))).toEqual(twice);
    expect(after((e) => e.message("", [], null))).toEqual(twice);
    // A piece of something that was never whole is no answer, when the CLI gives one.
    expect(after((e) => e.delta("text", "And"))).toEqual(twice);
    // And one that gives no closing words has said its answer all the same.
    expect(after((e) => e.compaction(), "")).toEqual(twice);
    expect(after(() => {}, "")).toEqual(["says FINDINGS"]);
    // The model's own words stand, whatever the CLI makes of them.
    expect(after(() => {}, "Finished.")).toEqual(["says FINDINGS"]);
    // Followed by a call, it was not the answer.
    expect(after((e) => e.message("", [asks("b", {}, false)], null))).toEqual([
      "says FINDINGS",
      "says b",
      "says ",
    ]);
  });

  it("counts tokens from the messages, or else from the end", () => {
    const t = (n: number) => ({ input: n, output: n, cacheRead: n, cacheWrite: n });
    const both = turn();
    both.events.message("a", [asks("a")], t(1));
    both.events.message("b", [], t(2));
    both.end({ tokens: t(9) });
    expect(both.events.tokens).toEqual(t(3));
    const end = turn();
    end.events.message("a", [], null);
    end.end({ tokens: t(9) });
    expect(end.events.tokens).toEqual(t(9));
    const none = turn();
    none.end();
    expect(none.events.tokens).toBeNull();
  });
});
