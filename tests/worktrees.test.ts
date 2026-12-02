// Worktree lifecycle against a real scratch git repo in a temp dir (git is the
// thing under test, so real I/O is allowed here). A local "origin" repo
// stands in for GitHub: PR heads are published as refs/pull/<n>/head, exactly
// the ref the manager fetches.
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  WorktreeManager,
  cloneUrlFor,
  ensureLocallyIgnored,
  githubRepoOfUrl,
  findMergeCommit,
  hunksTouchLine,
  localExcludePath,
  parseBlameShas,
  parseDiffHunks,
  joinDeltaFiles,
  parsePatchSections,
  parseDiffHunksByFile,
  POST_MERGE_LIMITS,
  parseNewSideRanges,
  reviewedHeadRef,
  unquoteGitPath,
  GIT_CLONE_TIMEOUT_MS,
  GIT_FETCH_TIMEOUT_MS,
  GIT_NETWORK_CONFIG,
  networkGitExec,
  pinnedGitExec,
} from "../src/worktrees.js";
import { nodeExec, type ExecFn, type ExecOpts } from "../src/tmux.js";
import { EXEC_SETTLE_GRACE_MS } from "@quickchatai/pi-quickreview/src/execfn.js";
import { waitFor } from "./helpers/wait-for.js";

/**
 * Whether `pid` is still a running process. A process killed with SIGKILL
 * closes its files on the way out (which is what lets its parent's pipes
 * report `close`), then becomes a zombie until its reaper (init, or a
 * subreaper) collects it. `process.kill(pid, 0)` answers for every one of
 * those stages, so on its own it reads a process that is already dead as
 * alive. A zombie (`Z`, or `X` while it is being reaped) runs nothing.
 */
function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  let stat: string;
  try {
    stat = readFileSync(`/proc/${pid}/stat`, "utf8");
  } catch {
    // On Linux the entry went with the reap; with no /proc the kill probe stands.
    return !existsSync("/proc/self/stat");
  }
  // The state follows the parenthesised command name, which may itself hold ")".
  const state = stat.slice(stat.lastIndexOf(")") + 2, stat.lastIndexOf(")") + 3);
  return state !== "Z" && state !== "X";
}

let tmp: string;
let origin: string;
let root: string;

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@example.com",
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@example.com",
    },
  });
}

/** Commit `body` to file `f` in the origin work tree and return the sha. */
function commit(f: string, body: string): string {
  writeFileSync(join(origin, f), body);
  git(origin, "add", f);
  git(origin, "commit", "-q", "-m", `add ${f}`);
  return git(origin, "rev-parse", "HEAD").trim();
}

/** Publish a PR head the way GitHub does. */
function publishPullHead(pr: number, sha: string): void {
  git(origin, "update-ref", `refs/pull/${pr}/head`, sha);
}

function mgr(): WorktreeManager {
  return new WorktreeManager({ root, repo: "exampleorg/example-app", cloneUrl: origin });
}

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "qcr-wt-"));
  origin = join(tmp, "origin");
  root = join(tmp, "sandbox");
  mkdirSync(origin, { recursive: true });
  mkdirSync(root, { recursive: true });
  git(origin, "init", "-q", "-b", "master");
  git(origin, "config", "receive.denyCurrentBranch", "ignore");
  commit("README.md", "base\n");
});

afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
});

describe("cloneUrlFor", () => {
  it("derives an https URL from owner/name", () => {
    expect(cloneUrlFor("exampleorg/example-app")).toBe(
      "https://github.com/exampleorg/example-app.git",
    );
  });

  it("passes explicit URLs and local paths through", () => {
    expect(cloneUrlFor("git@github.com:o/n.git")).toBe("git@github.com:o/n.git");
    expect(cloneUrlFor("https://example.com/n.git")).toBe("https://example.com/n.git");
    expect(cloneUrlFor("/srv/mirror.git")).toBe("/srv/mirror.git");
  });

  it("reads the repository a github.com URL names, in every spelling git takes", () => {
    for (const url of [
      "https://github.com/O/N.git",
      "https://x-access-token@github.com/o/n",
      "ssh://git@github.com/o/n.git",
      "git@github.com:o/n.git",
      "https://github.com/o/n/",
    ])
      expect(githubRepoOfUrl(url), url).toBe("o/n");
    for (const url of ["/srv/mirror.git", "https://example.com/o/n.git", ""])
      expect(githubRepoOfUrl(url), url).toBeNull();
  });
});

// One hung fetch stalls the dispatch pump and every webhook waiting on it:
// each daemon git command that reaches the network carries a timeout, git's
// low-speed abort and no terminal prompt. Nothing else gets them.
describe("network git commands are bounded", () => {
  type Seen = { args: string[]; opts: ExecOpts };
  function recording(): { run: ExecFn; seen: Seen[] } {
    const seen: Seen[] = [];
    const run: ExecFn = async (cmd, args, opts = {}) => {
      seen.push({ args, opts });
      return nodeExec(cmd, args, opts);
    };
    return { run, seen };
  }
  const verb = (s: Seen): string => s.args[GIT_NETWORK_CONFIG.length] ?? "";

  it("the clone and the round's fetch carry the timeout, the low-speed abort and no prompt", async () => {
    const sha = commit("feature.txt", "v1\n");
    publishPullHead(7, sha);
    const { run, seen } = recording();
    const m = new WorktreeManager({
      root,
      repo: "exampleorg/example-app",
      cloneUrl: origin,
      run,
    });
    await m.ensureWorktree(7, { baseRef: "master" });
    const clone = seen.find((s) => verb(s) === "clone");
    const fetch = seen.find((s) => verb(s) === "fetch");
    expect(clone?.args.slice(0, GIT_NETWORK_CONFIG.length)).toEqual([...GIT_NETWORK_CONFIG]);
    expect(clone?.opts.timeoutMs).toBe(GIT_CLONE_TIMEOUT_MS);
    expect(clone?.opts.env?.GIT_TERMINAL_PROMPT).toBe("0");
    expect(fetch?.args).toEqual([
      "-c",
      "http.lowSpeedLimit=1000",
      "-c",
      "http.lowSpeedTime=60",
      "fetch",
      "--force",
      "origin",
      "+refs/pull/7/head:refs/qcr/pr-7",
      "+refs/heads/master:refs/remotes/origin/master",
    ]);
    expect(fetch?.opts.timeoutMs).toBe(GIT_FETCH_TIMEOUT_MS);
    expect(fetch?.opts.env?.GIT_TERMINAL_PROMPT).toBe("0");
    // A local command is untouched: no flags, no timeout, no env override.
    const local = seen.filter((s) => s.args[0] !== "-c");
    expect(local.length).toBeGreaterThan(0);
    for (const s of local) {
      expect(s.opts.timeoutMs).toBeUndefined();
      expect(s.opts.env).toBeUndefined();
    }
  });

  it("the fetch on miss (the recheck's merge read) is bounded too", async () => {
    const { run, seen } = recording();
    const m = new WorktreeManager({
      root,
      repo: "exampleorg/example-app",
      cloneUrl: origin,
      run,
    });
    await m.ensureBaseClone();
    const later = commit("later.txt", "x\n");
    publishPullHead(3, later);
    await m.resolvedFilesInMerges(later, later, 3);
    const fetches = seen.filter((s) => verb(s) === "fetch");
    expect(fetches.length).toBeGreaterThan(0);
    for (const f of fetches) {
      expect(f.args.slice(0, GIT_NETWORK_CONFIG.length)).toEqual([...GIT_NETWORK_CONFIG]);
      expect(f.opts.timeoutMs).toBe(GIT_FETCH_TIMEOUT_MS);
    }
  });

  it("a caller's own timeout wins, and a command that is not a network verb passes through", async () => {
    const seen: Array<{ args: string[]; opts: ExecOpts | undefined }> = [];
    const inner: ExecFn = async (_cmd, args, opts) => {
      seen.push({ args, opts });
      return { code: 0, stdout: "", stderr: "" };
    };
    const run = networkGitExec(inner);
    await run("git", ["fetch", "origin"], { timeoutMs: 5 });
    await run("git", ["rev-parse", "HEAD"], { cwd: root });
    await run("tmux", ["fetch"]);
    expect(seen[0]!.opts?.timeoutMs).toBe(5);
    expect(seen[1]).toEqual({ args: ["rev-parse", "HEAD"], opts: { cwd: root } });
    expect(seen[2]!.args).toEqual(["fetch"]);
  });

  it("a clone that fails leaves no half-written clone behind to pass for a finished one", async () => {
    const run: ExecFn = async (cmd, args, opts) => {
      if (args.includes("clone")) {
        // What a clone killed mid-transfer leaves: a `.git`, no checkout.
        mkdirSync(join(root, "example-app", ".git"), { recursive: true });
        return { code: -1, stdout: "", stderr: "killed" };
      }
      return nodeExec(cmd, args, opts);
    };
    const m = new WorktreeManager({
      root,
      repo: "exampleorg/example-app",
      cloneUrl: origin,
      run,
    });
    await expect(m.ensureBaseClone()).rejects.toThrow();
    expect(existsSync(join(m.basePath, ".git"))).toBe(false);
    // The next attempt clones for real.
    await mgr().ensureBaseClone();
    expect(existsSync(join(m.basePath, ".git"))).toBe(true);
  });
  // git's own timeout killed git alone: an ssh transport or credential
  // helper it started survived with git's stderr pipe open, and the call
  // (which settles on `close`) never returned. The kill now takes git's whole
  // process group, and the call settles within a short grace regardless.
  // git's `close` proves the helper released git's pipes, not that its reaper
  // has collected it yet: a helper caught mid-exit or as a zombie still
  // answers `kill(pid, 0)`, more often the busier the machine. So the helper
  // must reach "not running" (gone or a zombie), within a deadline far below
  // its own 30 s sleep.
  // MUTATION: drop `ownProcessGroup: true` from networkGitExec — the helper
  // survives the kill (it keeps running its sleep); this fails.
  it("a fetch whose transport helper hangs is killed with it, and the call returns", async () => {
    const pidFile = join(tmp, "helper.pid");
    const helper = join(tmp, "hung-ssh.sh");
    writeFileSync(helper, `#!/bin/sh\necho $$ > "${pidFile}"\nexec sleep 30\n`);
    chmodSync(helper, 0o755);
    const run = networkGitExec(pinnedGitExec);
    const started = Date.now();
    const fetched = run("git", ["fetch", "ssh://git.example.invalid/o/r.git"], {
      cwd: origin,
      timeoutMs: 500,
      env: { ...process.env, GIT_SSH_COMMAND: helper },
    });
    const res = await Promise.race([
      fetched,
      new Promise<"held">((r) => setTimeout(() => r("held"), 500 + EXEC_SETTLE_GRACE_MS + 5_000)),
    ]);
    expect(res).not.toBe("held");
    expect((res as { code: number }).code).not.toBe(0);
    // Settled by `close`, not by the grace: nothing held git's output open.
    expect(Date.now() - started).toBeLessThan(500 + EXEC_SETTLE_GRACE_MS);
    const pid = Number(readFileSync(pidFile, "utf8").trim());
    expect(pid).toBeGreaterThan(0);
    await waitFor(() => !isRunning(pid), `the helper (pid ${pid}) to die`, 10_000);
  });

  // `close` waits for every holder of the child's pipes. A descendant that
  // outlives the kill (one outside the process group, or any child of a
  // caller that did not ask for one) held them, and the call never settled.
  // MUTATION: drop the grace timer from nodeExec — the call settles only when
  // the descendant exits, after the race below; this fails.
  it("a timed-out command settles within the grace even while a descendant holds its output", async () => {
    let orphan = 0;
    try {
      const res = await Promise.race([
        nodeExec("sh", ["-c", "sleep 20 & echo $!; wait"], { timeoutMs: 200 }).then((r) => {
          orphan = Number(r.stdout.trim());
          return r;
        }),
        new Promise<"held">((r) => setTimeout(() => r("held"), 200 + EXEC_SETTLE_GRACE_MS + 5_000)),
      ]);
      expect(res).not.toBe("held");
      expect((res as { code: number; stderr: string }).code).toBe(-1);
      expect((res as { stderr: string }).stderr).toContain("killed after 200 ms");
    } finally {
      if (orphan > 0) {
        try {
          process.kill(orphan, "SIGKILL");
        } catch {
          // already gone
        }
      }
    }
  });

  // A destination that existed before the clone is a mount the deployment
  // provides. A clone that failed mid-checkout left files beside its `.git`;
  // removing only the `.git` left the mount nonempty, and every retry refused
  // it.
  // MUTATION: remove only `join(basePath, ".git")` on failure again — the
  // checked-out file stays and the retry below refuses a nonempty directory.
  it("a clone that fails into a mounted destination leaves it as it found it, and retryable", async () => {
    const dest = join(root, "example-app");
    mkdirSync(dest, { recursive: true });
    let failClone = true;
    const run: ExecFn = async (cmd, args, opts) => {
      if (failClone && args.includes("clone")) {
        // A clone killed during checkout: its `.git`, and part of the tree.
        mkdirSync(join(dest, ".git"), { recursive: true });
        writeFileSync(join(dest, "README.md"), "base\n");
        return { code: -1, stdout: "", stderr: "killed" };
      }
      return nodeExec(cmd, args, opts);
    };
    const m = new WorktreeManager({ root, repo: "exampleorg/example-app", cloneUrl: origin, run });
    await expect(m.ensureBaseClone()).rejects.toThrow();
    expect(existsSync(dest)).toBe(true);
    expect(readdirSync(dest)).toEqual([]);
    failClone = false;
    await m.ensureBaseClone();
    expect(existsSync(join(dest, ".git"))).toBe(true);
  });

  // Two callers that both find no clone (a round's preparation and a
  // session's revival) started two clones into one directory; the second
  // refused the directory the first had created, and its cleanup deleted the
  // first one's clone.
  // MUTATION: drop the BASE_CLONES single-flight from ensureBaseClone — two
  // clones run, the second fails and removes the first's directory; this
  // fails.
  it("two callers that find no clone share one clone, and neither removes the other's", async () => {
    let clones = 0;
    const run: ExecFn = async (cmd, args, opts) => {
      if (args.includes("clone")) {
        clones++;
        await new Promise((r) => setTimeout(r, 50));
      }
      return nodeExec(cmd, args, opts);
    };
    const make = () =>
      new WorktreeManager({ root, repo: "exampleorg/example-app", cloneUrl: origin, run });
    const [a, b] = await Promise.all([make().ensureBaseClone(), make().ensureBaseClone()]);
    expect(a).toBe(b);
    expect(clones).toBe(1);
    expect(existsSync(join(a, ".git"))).toBe(true);
    expect(existsSync(join(a, "README.md"))).toBe(true);
  });

  // `git clone` makes its `.git` first and fills the tree after: a caller that
  // arrives mid-clone saw a clone and returned into a half-populated directory.
  // MUTATION: test existsSync(.git) before the BASE_CLONES lookup again — the
  // late caller returns while the first is still checking out; this fails.
  it("a caller arriving mid-clone waits for the clone, whatever the directory already shows", async () => {
    let finished = false;
    const run: ExecFn = async (cmd, args, opts) => {
      if (args.includes("clone")) {
        const res = await nodeExec(cmd, args, opts);
        await new Promise((r) => setTimeout(r, 150));
        finished = true;
        return res;
      }
      return nodeExec(cmd, args, opts);
    };
    const make = () =>
      new WorktreeManager({ root, repo: "exampleorg/example-app", cloneUrl: origin, run });
    const first = make().ensureBaseClone();
    await new Promise((r) => setTimeout(r, 60));
    expect(existsSync(join(root, "example-app", ".git"))).toBe(true);
    expect(finished).toBe(false);
    await make().ensureBaseClone();
    expect(finished).toBe(true);
    await first;
  });
});

describe("WorktreeManager", () => {
  it("creates the base clone once and is idempotent", async () => {
    const m = mgr();
    await m.ensureBaseClone();
    expect(existsSync(join(m.basePath, ".git"))).toBe(true);
    const calls: string[][] = [];
    const spy: ExecFn = async (_c, args) => {
      calls.push(args);
      return { code: 0, stdout: "", stderr: "" };
    };
    // Same repo slug ⇒ same derived clone dir (the default clone dir derives
    // from the repo's basename).
    const m2 = new WorktreeManager({
      root,
      repo: "exampleorg/example-app",
      cloneUrl: origin,
      run: spy,
    });
    await m2.ensureBaseClone();
    expect(calls).toEqual([]); // already cloned — no second clone
  });

  it("re-points a clone of another GitHub repository with the same name at the configured one", async () => {
    // The clone dir is the repo's basename: team/example-app's clone is where
    // other/example-app's manager looks, and its fetches go to `origin`.
    const m = mgr();
    await m.ensureBaseClone();
    git(m.basePath, "remote", "set-url", "origin", "https://github.com/team/example-app.git");
    const other = new WorktreeManager({ root, repo: "other/example-app" });
    expect(other.basePath).toBe(m.basePath);
    await other.ensureBaseClone();
    expect(git(m.basePath, "config", "--get", "remote.origin.url").trim()).toBe(
      "https://github.com/other/example-app.git",
    );
  });

  it("leaves an origin naming the same repository, or one that is no GitHub URL, as it is", async () => {
    const m = mgr();
    await m.ensureBaseClone();
    for (const url of ["git@github.com:Team/example-app.git", "/srv/mirror/example-app.git"]) {
      git(m.basePath, "remote", "set-url", "origin", url);
      await new WorktreeManager({ root, repo: "team/example-app" }).ensureBaseClone();
      expect(git(m.basePath, "config", "--get", "remote.origin.url").trim()).toBe(url);
    }
  });

  it("materialises a worktree at the PR head", async () => {
    const sha = commit("feature.txt", "v1\n");
    publishPullHead(7, sha);
    const m = mgr();
    const facts = await m.ensureWorktree(7);
    expect(facts.path).toBe(join(root, "wt", "pr-7"));
    expect(facts.head_sha).toBe(sha);
    expect(readFileSync(join(facts.path, "feature.txt"), "utf8")).toBe("v1\n");
    expect(await m.headSha(7)).toBe(sha);
  });

  it("re-fetches and resets an existing worktree on refresh", async () => {
    const first = commit("feature.txt", "v1\n");
    publishPullHead(7, first);
    const m = mgr();
    const { path } = await m.ensureWorktree(7);
    // local scratch in the worktree must not survive the refresh
    writeFileSync(join(path, "feature.txt"), "dirty\n");
    writeFileSync(join(path, "junk.txt"), "junk\n");

    const second = commit("feature.txt", "v2\n");
    publishPullHead(7, second);
    await m.refresh(7);

    expect(readFileSync(join(path, "feature.txt"), "utf8")).toBe("v2\n");
    expect(existsSync(join(path, "junk.txt"))).toBe(false);
    expect(await m.headSha(7)).toBe(second);
  });

  // The held-wake handoff asks it before a worker takes a wake (src/wakes.ts):
  // an answer is a commit this clone's own checkout is at, never one a git
  // run elsewhere found by looking.
  // MUTATION: drop the isOwnWorktree check from checkoutHead — the stray
  // directory below answers with the enclosing repository's HEAD, and this fails.
  it("reads the commit a PR's checkout is at, and null for no checkout or a stray directory", async () => {
    const sha = commit("feature.txt", "v1\n");
    publishPullHead(7, sha);
    const m = mgr();
    expect(await m.checkoutHead(7)).toBeNull();
    await m.ensureWorktree(7);
    expect(await m.checkoutHead(7)).toBe(sha);
    // A repository of its own where pr-8's checkout would be: not this clone's.
    const stray = join(root, "wt", "pr-8");
    mkdirSync(stray, { recursive: true });
    git(stray, "init", "-q");
    git(stray, "commit", "-q", "--allow-empty", "-m", "stray");
    expect(await m.checkoutHead(8)).toBeNull();
  });

  // ---- base-branch freshness ----------------------------------------------
  // The base branch is fetched alongside the PR head: a clone that only ever
  // fetched refs/pull/<n>/head would keep origin/master frozen at clone time
  // while pass-data-safety verifies migration ordering "against master's
  // current head" — a P1 rule reading a snapshot that could be weeks old.

  it("fetches the PR's base branch alongside the head and reports its tip", async () => {
    const head = commit("feature.txt", "v1\n");
    publishPullHead(7, head);
    const m = mgr();
    await m.ensureWorktree(7, { baseRef: "master" });

    // master moves AFTER the clone exists — the stale-clone scenario exactly.
    const newMaster = commit("other.txt", "landed later\n");
    const facts = await m.refresh(7, { baseRef: "master" });

    expect(facts.base_ref).toBe("master");
    expect(facts.base_sha).toBe(newMaster);
    expect(git(m.basePath, "rev-parse", "refs/remotes/origin/master").trim()).toBe(newMaster);
  });

  it("computes the merge-base so the session can scope the PR's own commits", async () => {
    const forkPoint = git(origin, "rev-parse", "HEAD").trim();
    // A PR head that branched at forkPoint, while master moved on separately.
    git(origin, "checkout", "-q", "-b", "feature");
    const head = commit("feature.txt", "pr work\n");
    publishPullHead(7, head);
    git(origin, "checkout", "-q", "master");
    commit("unrelated.txt", "master moved\n");

    const facts = await mgr().ensureWorktree(7, { baseRef: "master" });
    expect(facts.head_sha).toBe(head);
    expect(facts.merge_base).toBe(forkPoint);
    expect(facts.merge_base).not.toBe(facts.base_sha);
  });

  // ---- a lagging refs/pull/<n>/head (#6075) -------------------------------
  // GitHub can leave refs/pull/<n>/head behind the PR's branch. The API head
  // the caller read wins only when the ref is a strict ancestor of it.

  /** The PR's branch at two commits, its pull ref left at the first. GitHub
   * serves any reachable sha by want; the scratch remote is told to. */
  function laggingPull(): { stale: string; head: string } {
    git(origin, "config", "uploadpack.allowReachableSHA1InWant", "true");
    git(origin, "checkout", "-q", "-b", "feature");
    const stale = commit("feature.txt", "v1\n");
    publishPullHead(7, stale);
    const head = commit("feature.txt", "v2\n");
    git(origin, "checkout", "-q", "master");
    return { stale, head };
  }

  it("a pull ref that lags the expected head: the worktree holds the expected head, fetched by sha", async () => {
    const { stale, head } = laggingPull();
    const m = mgr();
    const facts = await m.ensureWorktree(7, { expectedHead: head });
    expect(facts.head_sha).toBe(head);
    expect(facts.pull_ref_sha).toBe(stale);
    expect(readFileSync(join(facts.path, "feature.txt"), "utf8")).toBe("v2\n");
    expect(await m.headSha(7)).toBe(head);
  });

  it("a pull ref NEWER than the expected head keeps the ref's answer (the PR moved after the read)", async () => {
    const { head } = laggingPull();
    publishPullHead(7, head);
    const older = git(origin, "rev-parse", `${head}~1`).trim();
    const facts = await mgr().ensureWorktree(7, { expectedHead: older });
    expect(facts.head_sha).toBe(head);
    expect(facts.pull_ref_sha).toBeUndefined();
  });

  it("an expected head the remote cannot serve, or one unrelated to the ref, keeps the ref's answer", async () => {
    const { stale } = laggingPull();
    const m = mgr();
    const gone = await m.ensureWorktree(7, { expectedHead: "f".repeat(40) });
    expect(gone.head_sha).toBe(stale);
    expect(gone.pull_ref_sha).toBeUndefined();
    // a force push: the expected head shares no line with the ref
    git(origin, "checkout", "-q", "--orphan", "rewritten");
    const unrelated = commit("other.txt", "rewritten\n");
    git(origin, "checkout", "-q", "master");
    const forced = await m.ensureWorktree(7, { expectedHead: unrelated });
    expect(forced.head_sha).toBe(stale);
    expect(forced.pull_ref_sha).toBeUndefined();
  });

  it("degrades to empty base facts when no base ref is supplied", async () => {
    publishPullHead(7, commit("a.txt", "x\n"));
    const facts = await mgr().ensureWorktree(7);
    expect(facts).toMatchObject({ base_ref: "", base_sha: "", merge_base: "" });
    expect(facts.head_sha).not.toBe("");
  });

  // ---- sha pinning: the prompt must not outrun the tree -------------------

  it("checkoutAt materialises an already-fetched sha WITHOUT hitting the network", async () => {
    const first = commit("feature.txt", "v1\n");
    publishPullHead(7, first);
    const m = mgr();
    await m.ensureWorktree(7);

    // A push lands after the round was pinned. checkoutAt must ignore it.
    const second = commit("feature.txt", "v2\n");
    publishPullHead(7, second);
    const path = await m.checkoutAt(7, first);

    expect(readFileSync(join(path, "feature.txt"), "utf8")).toBe("v1\n");
    expect(await m.headSha(7)).toBe(first);
  });

  it("a wt/pr-<n> directory that is not the registered worktree is rebuilt, never reset in the enclosing checkout", async () => {
    // The sandbox root is itself a checkout (the dev box), so git run inside
    // a directory with no `.git` of its own discovers THAT repository.
    git(root, "init", "-q", "-b", "master");
    writeFileSync(join(root, "app.txt"), "sandbox\n");
    git(root, "add", "app.txt");
    git(root, "commit", "-q", "-m", "sandbox");
    const sandboxHead = git(root, "rev-parse", "HEAD").trim();

    const sha = commit("feature.txt", "v1\n");
    publishPullHead(7, sha);
    const m = mgr();
    // An interrupted `worktree add`: the directory exists, its gitfile not.
    mkdirSync(join(root, "wt", "pr-7"), { recursive: true });
    writeFileSync(join(root, "wt", "pr-7", "partial.txt"), "x\n");

    const facts = await m.ensureWorktree(7);
    expect(readFileSync(join(facts.path, "feature.txt"), "utf8")).toBe("v1\n");
    expect(existsSync(join(facts.path, "partial.txt"))).toBe(false);
    expect(await m.headSha(7)).toBe(sha);
    expect(git(root, "rev-parse", "HEAD").trim()).toBe(sandboxHead);

    // A registered worktree whose gitfile was lost is rebuilt the same way.
    rmSync(join(facts.path, ".git"));
    await m.checkoutAt(7, sha);
    expect(await m.headSha(7)).toBe(sha);
    expect(git(root, "rev-parse", "HEAD").trim()).toBe(sandboxHead);
  });

  it("rebuilds a missing checkout even when its registration is still locked", async () => {
    const sha = commit("feature.txt", "v1\n");
    publishPullHead(7, sha);
    const m = mgr();
    const facts = await m.ensureWorktree(7);
    git(m.basePath, "worktree", "lock", facts.path);
    rmSync(facts.path, { recursive: true, force: true });
    await m.checkoutAt(7, sha);
    expect(readFileSync(join(facts.path, "feature.txt"), "utf8")).toBe("v1\n");
    expect(await m.headSha(7)).toBe(sha);
  });

  it("scopes executable-mode changes beyond an empty line range", () => {
    commit("mode.sh", "echo fixture\n");
    chmodSync(join(origin, "mode.sh"), 0o755);
    const patch = git(origin, "diff", "--no-ext-diff");
    expect(patch).toContain("old mode 100644");
    const files = joinDeltaFiles([{ path: "mode.sh", status: "M" }], parsePatchSections(patch));
    expect(files[0]?.whole_file).toBe(true);
  });

  it("hasCommit distinguishes a fetched sha from an unknown one", async () => {
    const sha = commit("a.txt", "x\n");
    publishPullHead(7, sha);
    const m = mgr();
    await m.ensureWorktree(7);
    expect(await m.hasCommit(sha)).toBe(true);
    expect(await m.hasCommit("0".repeat(40))).toBe(false);
    expect(await m.hasCommit("not-a-sha")).toBe(false);
  });

  it("keeps two PR worktrees independent", async () => {
    publishPullHead(7, commit("a.txt", "seven\n"));
    publishPullHead(8, commit("b.txt", "eight\n"));
    const m = mgr();
    await m.ensureWorktree(7);
    await m.ensureWorktree(8);
    expect(m.listWorktreePrs()).toEqual([7, 8]);
    expect(existsSync(join(root, "wt", "pr-7", "a.txt"))).toBe(true);
    expect(existsSync(join(root, "wt", "pr-8", "b.txt"))).toBe(true);
  });

  it("removes a worktree and prunes the registry at close", async () => {
    publishPullHead(7, commit("a.txt", "x\n"));
    const m = mgr();
    await m.ensureWorktree(7);
    await m.remove(7);
    expect(existsSync(join(root, "wt", "pr-7"))).toBe(false);
    expect(git(m.basePath, "worktree", "list")).not.toContain("pr-7");
    await m.remove(7); // idempotent
  });

  // MUTATION: pass a single `--force` to `git worktree remove` — a locked
  // worktree stays registered after the directory is gone; this fails.
  it("close leaves no registration behind for a locked worktree", async () => {
    publishPullHead(7, commit("a.txt", "x\n"));
    const m = mgr();
    await m.ensureWorktree(7);
    git(m.basePath, "worktree", "lock", "--reason", "operator", join(root, "wt", "pr-7"));
    await m.remove(7);
    expect(existsSync(join(root, "wt", "pr-7"))).toBe(false);
    expect(git(m.basePath, "worktree", "list", "--porcelain")).not.toContain("pr-7");
    expect(existsSync(join(m.basePath, ".git", "worktrees", "pr-7"))).toBe(false);
  });

  it("sweeps stale worktrees at daemon start and keeps active ones", async () => {
    publishPullHead(7, commit("a.txt", "x\n"));
    publishPullHead(8, commit("b.txt", "y\n"));
    publishPullHead(9, commit("c.txt", "z\n"));
    const m = mgr();
    await m.ensureWorktree(7);
    await m.ensureWorktree(8);
    await m.ensureWorktree(9);

    const removed = await m.sweepStale([8]);

    expect(removed).toEqual([7, 9]);
    expect(m.listWorktreePrs()).toEqual([8]);
    expect(existsSync(join(root, "wt", "pr-8", "b.txt"))).toBe(true);
  });

  it("ignores non-PR directories in wt/", async () => {
    const m = mgr();
    mkdirSync(join(root, "wt", "scratch"), { recursive: true });
    expect(m.listWorktreePrs()).toEqual([]);
    expect(await m.sweepStale([])).toEqual([]);
    expect(existsSync(join(root, "wt", "scratch"))).toBe(true);
  });

  it("sweeps stale PR refs even after an interrupted cleanup removed the directory", async () => {
    const sha = commit("a.txt", "x\n");
    publishPullHead(7, sha);
    publishPullHead(8, sha);
    publishPullHead(9, sha);
    const m = mgr();
    await m.ensureWorktree(7);
    await m.ensureWorktree(8);
    await m.ensureWorktree(9);
    await m.pinReviewedHead(7, sha);
    await m.pinReviewedHead(8, sha);
    rmSync(m.worktreePath(7), { recursive: true, force: true });
    rmSync(m.worktreePath(8), { recursive: true, force: true });
    rmSync(m.worktreePath(9), { recursive: true, force: true });
    git(m.basePath, "update-ref", "-d", "refs/qcr/pr-7");
    git(m.basePath, "update-ref", "refs/qcr/keep-me", sha);

    expect(await m.sweepStale([8])).toEqual([7, 9]);
    expect(
      git(m.basePath, "for-each-ref", "--format=%(refname)", "refs/qcr").trim().split("\n"),
    ).toEqual(["refs/qcr/keep-me", "refs/qcr/pr-8", reviewedHeadRef(8, sha)]);
  });

  it.each(["for-each-ref", "update-ref"])(
    "retains the worktree when %s fails, and retries cleanup",
    async (operation) => {
      const sha = commit("a.txt", "x\n");
      publishPullHead(7, sha);
      const setup = mgr();
      await setup.ensureWorktree(7);
      await setup.pinReviewedHead(7, sha);
      let refuse = true;
      const run: ExecFn = async (cmd, args, opts) =>
        refuse && args[0] === operation
          ? { code: 128, stdout: "", stderr: "ref lock unavailable" }
          : nodeExec(cmd, args, opts);
      const m = new WorktreeManager({
        root,
        repo: "exampleorg/example-app",
        cloneUrl: origin,
        run,
      });
      await expect(m.remove(7)).rejects.toThrow("ref lock unavailable");
      expect(existsSync(m.worktreePath(7))).toBe(true);
      refuse = false;
      expect(await m.reviewedHeadRefs(7)).toEqual([reviewedHeadRef(7, sha)]);
      await m.remove(7);
      expect(existsSync(m.worktreePath(7))).toBe(false);
      expect(await m.reviewedHeadRefs(7)).toEqual([]);
    },
  );
});

// The migration-collision pre-check reads the BASE branch's migration
// files at the round's base sha — out of the clone's object store, not the
// checkout, because the base clone is never checked out at the base branch.
describe("listMigrationFiles", () => {
  function commitAt(paths: Record<string, string>): string {
    for (const [p, body] of Object.entries(paths)) {
      mkdirSync(join(origin, p, ".."), { recursive: true });
      writeFileSync(join(origin, p), body);
    }
    git(origin, "add", "-A");
    git(origin, "commit", "-q", "-m", "migrations");
    return git(origin, "rev-parse", "HEAD").trim();
  }

  it("lists only the .py files directly under a migrations/ dir at that sha", async () => {
    const sha = commitAt({
      "backend/chat/migrations/__init__.py": "",
      "backend/chat/migrations/0041_add_index.py": "x\n",
      "backend/chat/migrations/0042_add_flag.py": "x\n",
      "backend/chat/models.py": "x\n",
      "docs/migrations/plan.md": "x\n",
    });
    const m = mgr();
    await m.ensureBaseClone();
    await m.ensureWorktree(1, { baseRef: "master" }).catch(() => undefined); // fetch master
    const files = await m.listMigrationFiles(sha);
    expect(files).toEqual([
      "backend/chat/migrations/0041_add_index.py",
      "backend/chat/migrations/0042_add_flag.py",
      "backend/chat/migrations/__init__.py",
    ]);
  });

  it("keeps a migration under a non-ASCII directory, spelled as the repository spells it", async () => {
    // git quotes such a path in its default line output ("backend/caf\303\251/…"),
    // which no migrations filter matches — the collision check would lose it.
    const sha = commitAt({ "backend/café/migrations/0007_add_flag.py": "x\n" });
    const m = mgr();
    await m.ensureBaseClone();
    await m.ensureWorktree(1, { baseRef: "master" }).catch(() => undefined);
    expect(await m.listMigrationFiles(sha)).toEqual(["backend/café/migrations/0007_add_flag.py"]);
  });

  // Never []: an empty list means "the base has no migrations", and a reader
  // that cannot read must not be able to impersonate that answer — the
  // pre-check would then go silently quiet, which it must never do.
  it("throws rather than returning [] when the sha is unusable", async () => {
    const m = mgr();
    await m.ensureBaseClone();
    await expect(m.listMigrationFiles("not-a-sha")).rejects.toThrow(/not a commit sha/);
  });

  it("throws when the sha is well-shaped but absent from the clone", async () => {
    const m = mgr();
    await m.ensureBaseClone();
    await expect(m.listMigrationFiles("0".repeat(40))).rejects.toThrow();
  });
});

// A clean merge stays trivial; a
// hand-resolved conflict must be named so the recheck reviews it — the
// dropped-master-change bug lives exactly in the difference between git's own
// auto-merge and what the author committed.
describe("resolvedFilesInMerges", () => {
  /** Base → `side` branch; master edits shared.txt; merge master into side.
   * Conflicting scenarios resolve by hand with `resolution`. Returns the
   * span (base sha → merge sha). */
  function mergeScenario(opts: { conflicting: boolean; resolution?: string; file?: string }): {
    from: string;
    to: string;
  } {
    const shared = opts.file ?? "shared.txt";
    writeFileSync(join(origin, shared), "line1\nline2\nline3\n");
    git(origin, "add", "-A");
    git(origin, "commit", "-q", "-m", "base");
    const from = git(origin, "rev-parse", "HEAD").trim();
    git(origin, "checkout", "-q", "-b", "side");
    writeFileSync(
      join(origin, opts.conflicting ? shared : "other.txt"),
      opts.conflicting ? "line1 SIDE\nline2\nline3\n" : "side\n",
    );
    git(origin, "add", "-A");
    git(origin, "commit", "-q", "-m", "side edit");
    git(origin, "checkout", "-q", "master");
    writeFileSync(join(origin, shared), "line1 MASTER\nline2\nline3\n");
    git(origin, "add", "-A");
    git(origin, "commit", "-q", "-m", "master edit");
    git(origin, "checkout", "-q", "side");
    try {
      git(origin, "merge", "-q", "master");
    } catch {
      // conflict: resolve by hand (possibly dropping master's change)
      writeFileSync(join(origin, shared), opts.resolution ?? "line1 SIDE\nline2\nline3\n");
      git(origin, "add", "-A");
      git(origin, "commit", "-q", "-m", "resolve");
    }
    const to = git(origin, "rev-parse", "HEAD").trim();
    return { from, to };
  }

  it("a clean merge names no files", async () => {
    const { from, to } = mergeScenario({ conflicting: false });
    const m = mgr();
    await m.ensureBaseClone();
    git(join(root, "example-app"), "fetch", "-q", "origin", "side", "master");
    const res = await m.resolvedFilesInMerges(from, to);
    expect(res).toEqual({ files: [], degraded: false });
  });

  it("a hand-resolved conflict names the file — including one that dropped master's change", async () => {
    const { from, to } = mergeScenario({
      conflicting: true,
      resolution: "line1 SIDE\nline2\nline3\n",
    });
    const m = mgr();
    await m.ensureBaseClone();
    git(join(root, "example-app"), "fetch", "-q", "origin", "side", "master");
    const res = await m.resolvedFilesInMerges(from, to);
    expect(res.degraded).toBe(false);
    expect(res.files).toEqual(["shared.txt"]);
  });

  // MUTATION: drop `--first-parent` from the merge listing — the merge master's
  // own history made (a conflict resolved upstream) is named as this push's.
  it("a clean merge of a base branch that carries an upstream conflict resolution names no files", async () => {
    writeFileSync(join(origin, "shared.txt"), "line1\nline2\nline3\n");
    git(origin, "add", "-A");
    git(origin, "commit", "-q", "-m", "base");
    const from = git(origin, "rev-parse", "HEAD").trim();
    git(origin, "checkout", "-q", "-b", "side");
    writeFileSync(join(origin, "other.txt"), "side\n");
    git(origin, "add", "-A");
    git(origin, "commit", "-q", "-m", "side edit");
    git(origin, "checkout", "-q", "master");
    git(origin, "checkout", "-q", "-b", "topic");
    writeFileSync(join(origin, "shared.txt"), "line1 TOPIC\nline2\nline3\n");
    git(origin, "commit", "-q", "-am", "topic edit");
    git(origin, "checkout", "-q", "master");
    writeFileSync(join(origin, "shared.txt"), "line1 MASTER\nline2\nline3\n");
    git(origin, "commit", "-q", "-am", "master edit");
    try {
      git(origin, "merge", "-q", "topic");
    } catch {
      writeFileSync(join(origin, "shared.txt"), "line1 RESOLVED\nline2\nline3\n");
      git(origin, "add", "-A");
      git(origin, "commit", "-q", "-m", "upstream resolve");
    }
    git(origin, "checkout", "-q", "side");
    git(origin, "merge", "-q", "--no-edit", "master");
    const to = git(origin, "rev-parse", "HEAD").trim();
    const m = mgr();
    await m.ensureBaseClone();
    git(join(root, "example-app"), "fetch", "-q", "origin", "side", "master");
    expect(await m.resolvedFilesInMerges(from, to)).toEqual({ files: [], degraded: false });
  });

  // MUTATION: read only the tree oid of merge-tree's output (drop `--name-only`
  // and the conflicted-path loop) — a resolution equal to the provisional tree
  // diffs against nothing and escapes; this fails.
  it("names a conflicted file whose committed content equals git's own provisional merge", async () => {
    writeFileSync(join(origin, "shared.txt"), "line1\nline2\nline3\n");
    git(origin, "add", "-A");
    git(origin, "commit", "-q", "-m", "base");
    const from = git(origin, "rev-parse", "HEAD").trim();
    git(origin, "checkout", "-q", "-b", "side");
    writeFileSync(join(origin, "shared.txt"), "line1 SIDE\nline2\nline3\n");
    git(origin, "commit", "-q", "-am", "side edit");
    git(origin, "checkout", "-q", "master");
    writeFileSync(join(origin, "shared.txt"), "line1 MASTER\nline2\nline3\n");
    git(origin, "commit", "-q", "-am", "master edit");
    git(origin, "checkout", "-q", "side");
    // The provisional merge as the reader itself computes it: in the clone, over the shas.
    const m = mgr();
    await m.ensureBaseClone();
    const clone = join(root, "example-app");
    git(clone, "fetch", "-q", "origin", "side", "master");
    const sides = [
      git(origin, "rev-parse", "side").trim(),
      git(origin, "rev-parse", "master").trim(),
    ];
    let out = "";
    try {
      out = git(clone, "merge-tree", "--write-tree", sides[0]!, sides[1]!);
    } catch (err) {
      // exits 1 on the conflict, and still prints the tree oid
      out = String((err as { stdout?: unknown }).stdout ?? "");
    }
    const tree = out.split("\n")[0]!.trim();
    const provisional = git(clone, "cat-file", "-p", `${tree}:shared.txt`);
    expect(provisional).toContain("<<<<<<<");
    try {
      git(origin, "merge", "-q", "master");
    } catch {
      writeFileSync(join(origin, "shared.txt"), provisional);
      git(origin, "add", "-A");
      git(origin, "commit", "-q", "-m", "committed as-is");
    }
    const to = git(origin, "rev-parse", "HEAD").trim();
    git(clone, "fetch", "-q", "origin", "side", "master");
    const res = await m.resolvedFilesInMerges(from, to);
    expect(res).toEqual({ files: ["shared.txt"], degraded: false });
  });

  it("names a hand-resolved non-ASCII file as GitHub spells it, never git's quoted display", async () => {
    const { from, to } = mergeScenario({ conflicting: true, file: "café.txt" });
    const m = mgr();
    await m.ensureBaseClone();
    git(join(root, "example-app"), "fetch", "-q", "origin", "side", "master");
    const res = await m.resolvedFilesInMerges(from, to);
    expect(res).toEqual({ files: ["café.txt"], degraded: false });
  });

  it("a git failure partway keeps the files already verified — degraded, never emptied", async () => {
    const { from } = mergeScenario({ conflicting: false });
    // A second merge, newer, that resolves shared.txt by hand.
    git(origin, "checkout", "-q", "master");
    writeFileSync(join(origin, "shared.txt"), "line1 MASTER2\nline2\nline3\n");
    git(origin, "commit", "-q", "-am", "master edit 2");
    git(origin, "checkout", "-q", "side");
    writeFileSync(join(origin, "shared.txt"), "line1 SIDE2\nline2\nline3\n");
    git(origin, "commit", "-q", "-am", "side edit 2");
    try {
      git(origin, "merge", "-q", "master");
    } catch {
      writeFileSync(join(origin, "shared.txt"), "line1 SIDE2\nline2\nline3\n");
      git(origin, "add", "-A");
      git(origin, "commit", "-q", "-m", "resolve 2");
    }
    const to = git(origin, "rev-parse", "HEAD").trim();
    // The second merge's parent read (the older, clean merge) fails.
    let parentReads = 0;
    const run: ExecFn = async (cmd, args, opts) => {
      if (args[0] === "rev-list" && args[1] === "--parents" && ++parentReads === 2)
        return { code: 128, stdout: "", stderr: "fatal: unable to read" };
      return nodeExec(cmd, args, opts);
    };
    const m = new WorktreeManager({ root, repo: "exampleorg/example-app", cloneUrl: origin, run });
    await m.ensureBaseClone();
    git(join(root, "example-app"), "fetch", "-q", "origin", "side", "master");
    const res = await m.resolvedFilesInMerges(from, to);
    expect(res.degraded).toBe(true);
    expect(res.files).toEqual(["shared.txt"]);
  });

  it("fetches missing objects on demand instead of degrading", async () => {
    const m = mgr();
    await m.ensureBaseClone(); // clone BEFORE the merge exists — the live recheck timing
    const { from, to } = mergeScenario({
      conflicting: true,
      resolution: "line1 SIDE\nline2\nline3\n",
    });
    git(origin, "update-ref", "refs/pull/7/head", to);
    const res = await m.resolvedFilesInMerges(from, to, 7);
    expect(res.degraded).toBe(false);
    expect(res.files).toEqual(["shared.txt"]);
  });

  it("an octopus merge it cannot verify degrades the answer, keeping the files it did verify", async () => {
    const { from } = mergeScenario({
      conflicting: true,
      resolution: "line1 SIDE\nline2\nline3\n",
    });
    git(origin, "checkout", "-q", "-b", "octo-a", from);
    writeFileSync(join(origin, "a.txt"), "a\n");
    git(origin, "add", "-A");
    git(origin, "commit", "-q", "-m", "a");
    git(origin, "checkout", "-q", "-b", "octo-b", from);
    writeFileSync(join(origin, "b.txt"), "b\n");
    git(origin, "add", "-A");
    git(origin, "commit", "-q", "-m", "b");
    git(origin, "checkout", "-q", "side");
    git(origin, "merge", "-q", "--no-edit", "octo-a", "octo-b");
    const to = git(origin, "rev-parse", "HEAD").trim();
    expect(git(origin, "rev-list", "--parents", "-n", "1", to).trim().split(/\s+/)).toHaveLength(4);
    const m = mgr();
    await m.ensureBaseClone();
    git(join(root, "example-app"), "fetch", "-q", "origin", "side", "master");
    const res = await m.resolvedFilesInMerges(from, to);
    expect(res).toEqual({
      files: ["shared.txt"],
      degraded: true,
      reason: `merge(s) with other than two parents not verified: ${to}`,
    });
  });

  it("reports degraded on unusable shas instead of guessing", async () => {
    const m = mgr();
    await m.ensureBaseClone();
    expect(await m.resolvedFilesInMerges("not-a-sha", "also-not")).toEqual({
      files: [],
      degraded: true,
      reason: "not a commit sha",
    });
    // The reason names what is missing — the caller's log is the diagnosis.
    expect(
      await m.resolvedFilesInMerges(
        "deadbeefdeadbeefdeadbeefdeadbeefdeadbeef",
        "deadbeefdeadbeefdeadbeefdeadbeefdeadbeef",
      ),
    ).toEqual({
      files: [],
      degraded: true,
      reason:
        "not in the clone: deadbeefdeadbeefdeadbeefdeadbeefdeadbeef, deadbeefdeadbeefdeadbeefdeadbeefdeadbeef",
    });
  });
});

describe("lastHumanAuthor", () => {
  /** Commit `body` to `f` with an explicit author (committer stays "t"). */
  function commitAs(f: string, body: string, author: string): string {
    mkdirSync(dirname(join(origin, f)), { recursive: true });
    writeFileSync(join(origin, f), body);
    git(origin, "add", f);
    git(origin, "commit", "-q", "-m", `edit ${f}`, "--author", author);
    return git(origin, "rev-parse", "HEAD").trim();
  }

  it("returns the newest NON-BOT author of the paths, with the login off a noreply email", async () => {
    const skill = ".claude/skills/uja/SKILL.md";
    commitAs(skill, "v1\n", "Alex <7+alex@users.noreply.github.com>");
    commitAs("other.txt", "x\n", "Alice <1+alice@users.noreply.github.com>");
    const tip = commitAs(
      skill,
      "v2\n",
      "example-review[bot] <12+example-review[bot]@users.noreply.github.com>",
    );
    const m = mgr();
    await m.ensureBaseClone();
    // The bot's later edit is skipped; Alice never touched the path.
    expect(await m.lastHumanAuthor(tip, [skill], { botLogins: ["example-review[bot]"] })).toEqual({
      login: "alex",
      name: "Alex",
      email: "7+alex@users.noreply.github.com",
    });
  });

  it("returns a null login (caller falls back to config) for a non-noreply human email", async () => {
    const tip = commitAs("CLAUDE.md", "rules\n", "Bob <bob@example.com>");
    const m = mgr();
    await m.ensureBaseClone();
    expect(await m.lastHumanAuthor(tip, ["CLAUDE.md"])).toEqual({
      login: null,
      name: "Bob",
      email: "bob@example.com",
    });
  });

  it("returns null for untouched paths, empty path lists, and non-shas", async () => {
    const tip = git(origin, "rev-parse", "HEAD").trim();
    const m = mgr();
    await m.ensureBaseClone();
    expect(await m.lastHumanAuthor(tip, ["never-touched.md"])).toBeNull();
    expect(await m.lastHumanAuthor(tip, [])).toBeNull();
    expect(await m.lastHumanAuthor("not-a-sha", ["CLAUDE.md"])).toBeNull();
  });
});

// Outcome capture: did the code at a posted finding's anchor
// change between two commits? Read-only git in the base clone, no fetch; a
// commit the clone does not hold is UNKNOWN (null), never a guess.
describe("anchorTouched", () => {
  const lines = (n: number, edit: Record<number, string> = {}) =>
    Array.from({ length: n }, (_, i) => edit[i + 1] ?? `line ${i + 1}`).join("\n") + "\n";

  it("answers whether a change landed within the window of the anchored line", async () => {
    const base = commit("app.py", lines(40));
    const near = commit("app.py", lines(40, { 22: "changed 22" }));
    const far = commit("app.py", lines(40, { 22: "changed 22", 35: "changed 35" }));
    const other = commit("other.py", "x\n");
    const m = mgr();
    await m.ensureBaseClone();
    expect(await m.anchorTouched("app.py", 20, base, near)).toBe(true); // 2 lines away
    expect(await m.anchorTouched("app.py", 10, base, near)).toBe(false);
    expect(await m.anchorTouched("app.py", 35, near, far)).toBe(true);
    expect(await m.anchorTouched("app.py", 20, far, other)).toBe(false); // app.py untouched
    expect(await m.anchorTouched("app.py", null, base, near)).toBe(true); // a file-level anchor
    expect(await m.anchorTouched("app.py", 20, base, base)).toBe(false);
  });

  it("reads the anchored file alone — a bracketed path is literal, never a glob over its siblings", async () => {
    mkdirSync(join(origin, "app"), { recursive: true });
    writeFileSync(join(origin, "app", "[id].tsx"), lines(20));
    writeFileSync(join(origin, "app", "i.tsx"), lines(20));
    git(origin, "add", "-A");
    git(origin, "commit", "-q", "-m", "pages");
    const base = git(origin, "rev-parse", "HEAD").trim();
    // Only the sibling `app/i.tsx` — which `app/[id].tsx` matches as a glob —
    // changes, right next to the anchored line.
    const edited = commit("app/i.tsx", lines(20, { 10: "changed 10" }));
    const m = mgr();
    await m.ensureBaseClone();
    expect(await m.anchorTouched("app/[id].tsx", 10, base, edited)).toBe(false);
    expect(await m.anchorTouched("app/i.tsx", 10, base, edited)).toBe(true);
  });

  it("is unknown — never a guess — for a commit the clone does not hold, or a non-sha", async () => {
    const base = commit("app.py", lines(5));
    const m = mgr();
    await m.ensureBaseClone();
    const later = commit("app.py", lines(5, { 3: "x" })); // committed after the clone: not fetched
    expect(await m.anchorTouched("app.py", 3, base, later)).toBeNull();
    expect(await m.anchorTouched("app.py", 3, "not-a-sha", base)).toBeNull();
    expect(await m.anchorTouched("", 3, base, base)).toBeNull();
  });

  it("is unknown for a path the `from` commit does not hold — an empty diff of no file proves nothing", async () => {
    const base = commit("gone.py", lines(10));
    git(origin, "rm", "-q", "gone.py");
    git(origin, "commit", "-q", "-m", "delete gone.py");
    const deleted = git(origin, "rev-parse", "HEAD").trim();
    const after = commit("app.py", lines(5));
    const m = mgr();
    await m.ensureBaseClone();
    // In neither commit (`git diff` exits 0 with no output for such a path).
    expect(await m.anchorTouched("no/such/file.py", 4, base, after)).toBeNull();
    // A LEFT-side anchor on a file the PR deletes: its head no longer holds it.
    expect(await m.anchorTouched("gone.py", 4, deleted, after)).toBeNull();
    expect(await m.anchorTouched("gone.py", 4, deleted, deleted)).toBeNull();
    // A file that `to` deletes WAS touched.
    expect(await m.anchorTouched("gone.py", 4, base, deleted)).toBe(true);
    // Present and untouched is still a definite no.
    expect(await m.anchorTouched("gone.py", 4, base, base)).toBe(false);
  });
  it("a change with no text hunks — a binary edit, an empty file deleted — touches the file", async () => {
    const png = commit("logo.png", "\x89PNG\0\x01\x02");
    const png2 = commit("logo.png", "\x89PNG\0\x03\x04");
    const empty = commit("empty.py", "");
    git(origin, "rm", "-q", "empty.py");
    git(origin, "commit", "-q", "-m", "delete empty.py");
    const gone = git(origin, "rev-parse", "HEAD").trim();
    const m = mgr();
    await m.ensureBaseClone();
    expect(await m.anchorTouched("logo.png", null, png, png2)).toBe(true);
    expect(await m.anchorTouched("logo.png", 1, png, png2)).toBe(true);
    expect(await m.anchorTouched("empty.py", null, empty, gone)).toBe(true);
    // Unchanged is still a definite no.
    expect(await m.anchorTouched("logo.png", null, png2, gone)).toBe(false);
  });
  it("a mode-only change (chmod +x) touches the file", async () => {
    const before = commit("run.sh", "echo hi\n");
    chmodSync(join(origin, "run.sh"), 0o755);
    git(origin, "commit", "-q", "-a", "-m", "chmod run.sh");
    const after = git(origin, "rev-parse", "HEAD").trim();
    const m = mgr();
    await m.ensureBaseClone();
    expect(await m.anchorTouched("run.sh", null, before, after)).toBe(true);
    expect(await m.anchorTouched("run.sh", 1, before, after)).toBe(true);
  });
});

// A reply's "Fixed in <sha>" counts only when <sha> is a commit
// made after the reviewed head and carried by a later one.
describe("introducedBetween", () => {
  it("is true only for a commit `to` contains and `from` does not", async () => {
    const reviewed = commit("app.py", "a\n");
    const fix = commit("app.py", "b\n");
    const later = commit("other.py", "c\n");
    const m = mgr();
    await m.ensureBaseClone();
    expect(await m.introducedBetween(fix, reviewed, later)).toBe(true);
    expect(await m.introducedBetween(fix.slice(0, 7), reviewed, later)).toBe(true); // abbreviated
    expect(await m.introducedBetween(fix.toUpperCase(), reviewed, later)).toBe(true);
    // the commit that introduced the behaviour: already in the reviewed head
    expect(await m.introducedBetween(reviewed, reviewed, later)).toBe(false);
    // a later commit the head it is checked against does not contain
    expect(await m.introducedBetween(later, reviewed, fix)).toBe(false);
  });

  // MUTATION: key the memo by the token as given (`sha.toLowerCase()`) and read it
  // before resolving — the abbreviation a fetch made ambiguous still answers true.
  it("an abbreviation a later fetch made ambiguous is unknown again, never the cached answer", async () => {
    const reviewed = commit("app.py", "a\n");
    const fix = commit("app.py", "b\n");
    const later = commit("other.py", "c\n");
    let ambiguous = false;
    const run: ExecFn = async (cmd, args, opts) =>
      ambiguous && args[0] === "rev-parse" && args.some((a) => a.endsWith("^{commit}"))
        ? { code: 1, stdout: "", stderr: "" } // git: short SHA is ambiguous
        : nodeExec(cmd, args, opts);
    const m = new WorktreeManager({ root, repo: "exampleorg/example-app", cloneUrl: origin, run });
    await m.ensureBaseClone();
    const short = fix.slice(0, 7);
    expect(await m.introducedBetween(short, reviewed, later)).toBe(true);
    ambiguous = true;
    expect(await m.introducedBetween(short, reviewed, later)).toBeNull();
  });

  it("is unknown — never a guess — for a token that is no commit the clone holds", async () => {
    const reviewed = commit("app.py", "a\n");
    const m = mgr();
    await m.ensureBaseClone();
    const unfetched = commit("app.py", "b\n");
    expect(await m.introducedBetween("550e8400", reviewed, reviewed)).toBeNull(); // a UUID segment
    expect(await m.introducedBetween(unfetched, reviewed, reviewed)).toBeNull();
    expect(await m.introducedBetween(reviewed, reviewed, unfetched)).toBeNull();
    expect(await m.introducedBetween("not-a-sha", reviewed, reviewed)).toBeNull();
  });
});

describe("parseDiffHunks / hunksTouchLine", () => {
  it("reads -U0 hunk headers, a count of 0 being a pure insertion", () => {
    const diff = [
      "diff --git a/x b/x",
      "@@ -10 +10 @@",
      "@@ -20,3 +20,0 @@",
      "@@ -30,0 +31,2 @@",
    ].join("\n");
    const hunks = parseDiffHunks(diff);
    expect(hunks).toEqual([
      { old_start: 10, old_count: 1 },
      { old_start: 20, old_count: 3 },
      { old_start: 30, old_count: 0 },
    ]);
    expect(hunksTouchLine(hunks, 13)).toBe(true); // 10 + 3
    expect(hunksTouchLine(hunks, 14)).toBe(false);
    expect(hunksTouchLine(hunks, 25)).toBe(true); // 22 + 3
    expect(hunksTouchLine(hunks, 34)).toBe(true); // insertion after 30, 31 + 3
    expect(hunksTouchLine(hunks, 35)).toBe(false);
    expect(hunksTouchLine([], null)).toBe(false);
  });
});

// The base clone's name is per-install, so no tracked .gitignore line
// can cover it. Where the sandbox root IS a checkout (`npm run daemon`, the
// plain-docker bind mount), the manager itself files the clone in the
// checkout's LOCAL info/exclude — the same `/<name>/` line deploy.sh writes.
describe("base clone is locally ignored", () => {
  it("a clone of any name inside a checkout leaves `git status` clean, and the rule is written once", async () => {
    git(root, "init", "-q", "-b", "master");
    writeFileSync(join(root, "tracked.txt"), "x\n");
    git(root, "add", "tracked.txt");
    git(root, "commit", "-q", "-m", "t");
    const m = new WorktreeManager({ root, repo: "acme/acme-api", cloneUrl: origin });
    await m.ensureBaseClone();
    expect(existsSync(join(root, "acme-api", ".git"))).toBe(true);
    expect(git(root, "status", "--porcelain")).toBe("");
    await m.ensureBaseClone();
    const exclude = readFileSync(join(root, ".git", "info", "exclude"), "utf8");
    expect(exclude.match(/^\/acme-api\/$/gm)).toHaveLength(1);
  });

  it("does nothing where the root is not a checkout (the VM: no .git is shipped)", async () => {
    const m = new WorktreeManager({ root, repo: "acme/acme-api", cloneUrl: origin });
    await m.ensureBaseClone();
    expect(existsSync(join(root, ".git"))).toBe(false);
    expect(localExcludePath(root)).toBeNull();
  });

  it("accepts deploy.sh's spelling as already present and never glues onto an unterminated line", () => {
    git(root, "init", "-q");
    const exclude = join(root, ".git", "info", "exclude");
    writeFileSync(exclude, "*.swp");
    expect(ensureLocallyIgnored(root, "acme-api")).toBe(true);
    expect(readFileSync(exclude, "utf8")).toBe("*.swp\n/acme-api/\n");
    expect(ensureLocallyIgnored(root, "acme-api")).toBe(false);
  });

  it("a checkout that is itself a linked worktree writes the SHARED exclude", () => {
    git(root, "init", "-q", "-b", "master");
    writeFileSync(join(root, "f"), "x\n");
    git(root, "add", "f");
    git(root, "commit", "-q", "-m", "t");
    const linked = join(tmp, "linked");
    git(root, "worktree", "add", "-q", linked);
    expect(localExcludePath(linked)).toBe(join(root, ".git", "info", "exclude"));
    expect(ensureLocallyIgnored(linked, "acme-api")).toBe(true);
    mkdirSync(join(linked, "acme-api"));
    writeFileSync(join(linked, "acme-api", "x"), "y\n");
    expect(git(linked, "status", "--porcelain")).toBe("");
  });
});

// ---- post-merge commits that touch a merged PR's lines ---------------------

describe("postMergeTouches (the learner's recall source)", () => {
  /** Commit the given files on master with `subject`, dated `at` (both
   * author and committer — `--until` reads the committer date). */
  function commitAt(files: Record<string, string>, subject: string, at: string): string {
    for (const [f, body] of Object.entries(files)) {
      mkdirSync(dirname(join(origin, f)), { recursive: true });
      writeFileSync(join(origin, f), body);
    }
    git(origin, "add", "-A");
    execFileSync("git", ["commit", "-q", "-m", subject], {
      cwd: origin,
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: "t",
        GIT_AUTHOR_EMAIL: "t@example.com",
        GIT_COMMITTER_NAME: "t",
        GIT_COMMITTER_EMAIL: "t@example.com",
        GIT_AUTHOR_DATE: at,
        GIT_COMMITTER_DATE: at,
      },
    });
    return git(origin, "rev-parse", "HEAD").trim();
  }
  const lines = (n: number, tag: string) =>
    Array.from({ length: n }, (_, i) => `${tag} ${i + 1}`).join("\n") + "\n";

  async function fetched(): Promise<WorktreeManager> {
    const m = mgr();
    await m.ensureBaseClone();
    git(m.basePath, "fetch", "-q", "origin", "+refs/heads/master:refs/remotes/origin/master");
    return m;
  }

  it("finds the squash commit by its (#pr) subject and the later fix of its lines", async () => {
    commitAt(
      { "app/a.py": lines(20, "base"), "app/b.py": lines(5, "b") },
      "seed",
      "2026-09-01T10:00:00Z",
    );
    const a = lines(20, "base").split("\n");
    a[9] = "pr line 10";
    a[10] = "pr line 11";
    const squash = commitAt(
      { "app/a.py": a.join("\n") },
      "Add the thing (#7)",
      "2026-09-10T12:00:00Z",
    );
    // Unrelated: touches b.py only.
    commitAt({ "app/b.py": lines(5, "b2") }, "Tweak b (#8)", "2026-09-11T12:00:00Z");
    // A fix of the PR's own line 10, two days later.
    a[9] = "fixed line 10";
    const fix = commitAt(
      { "app/a.py": a.join("\n") },
      "Fix the thing (#9)",
      "2026-09-12T12:00:00Z",
    );
    // Touches a.py but only lines the PR never changed.
    a[1] = "other line 2";
    commitAt({ "app/a.py": a.join("\n") }, "Unrelated edit (#10)", "2026-09-13T12:00:00Z");
    // Outside the 14-day window.
    a[10] = "late line 11";
    commitAt({ "app/a.py": a.join("\n") }, "Late (#11)", "2026-10-20T12:00:00Z");
    const m = await fetched();
    const scan = await m.postMergeTouches({
      pr: 7,
      baseRef: "master",
      mergedAt: "2026-09-10T12:00:05Z",
      windowDays: 14,
    });
    expect(scan).not.toBeNull();
    expect(scan!.merge).toBe(squash);
    expect(scan!.shape).toBe("squash");
    expect(scan!.checked).toBe(2); // the fix and the unrelated edit to a.py
    expect(scan!.touches).toEqual([
      {
        commit: fix,
        subject: "Fix the thing (#9)",
        committed_at: expect.stringContaining("2026-09-12") as unknown as string,
        path: "app/a.py",
        start: 10,
        end: 10,
      },
    ]);
    expect(scan!.truncated).toBe(false);
    // The clone's base tip, so the learner can tell a window not fetched yet.
    expect(scan!.tip_at).toContain("2026-10-20");
  });

  // MUTATION: attribute the whole hunk (`lo = h.old_start; hi = end`) once any
  // line of it is blamed on the PR — the touch spans lines 10-12; this fails.
  it("names only the lines blame gives to the PR when one hunk spans lines of other commits", async () => {
    commitAt({ "app/a.py": lines(20, "base") }, "seed", "2026-09-01T10:00:00Z");
    const a = lines(20, "base").split("\n");
    a[9] = "pr line 10";
    commitAt({ "app/a.py": a.join("\n") }, "Add the thing (#7)", "2026-09-10T12:00:00Z");
    // one change rewrites lines 10-12: only 10 is the PR's, 11 and 12 are the seed's
    a[9] = "fixed line 10";
    a[10] = "fixed line 11";
    a[11] = "fixed line 12";
    const fix = commitAt({ "app/a.py": a.join("\n") }, "Rewrite (#9)", "2026-09-12T12:00:00Z");
    const m = await fetched();
    const scan = await m.postMergeTouches({
      pr: 7,
      baseRef: "master",
      mergedAt: "2026-09-10T12:00:05Z",
      windowDays: 14,
    });
    expect(scan!.touches).toMatchObject([{ commit: fix, path: "app/a.py", start: 10, end: 10 }]);
  });

  // MUTATION: restore the `[A-Za-z0-9._/-]` allowlist on baseRef — a branch such as
  // `release+1@hotfix` (which round preparation fetched) reads as unknown; this fails.
  it("reads a base branch whose name has characters beyond letters, digits and ._/-", async () => {
    commitAt({ "app/a.py": lines(20, "base") }, "seed", "2026-09-01T10:00:00Z");
    const a = lines(20, "base").split("\n");
    a[9] = "pr line 10";
    commitAt({ "app/a.py": a.join("\n") }, "Add the thing (#7)", "2026-09-10T12:00:00Z");
    git(origin, "branch", "release+1@hotfix");
    const m = mgr();
    await m.ensureBaseClone();
    git(
      m.basePath,
      "fetch",
      "-q",
      "origin",
      "+refs/heads/release+1@hotfix:refs/remotes/origin/release+1@hotfix",
    );
    const scan = await m.postMergeTouches({
      pr: 7,
      baseRef: "release+1@hotfix",
      mergedAt: "2026-09-10T12:00:05Z",
      windowDays: 14,
    });
    expect(scan).not.toBeNull();
    expect(scan!.shape).toBe("squash");
    // names git refuses, or that could read as an option, stay refused
    for (const bad of ["-x", "a..b", "a b", "a~1", "a:b", "x.lock", "a//b", "@{u}"])
      expect(
        await m.postMergeTouches({
          pr: 7,
          baseRef: bad,
          mergedAt: "2026-09-10T12:00:05Z",
          windowDays: 14,
        }),
      ).toBeNull();
  });

  it("finds the later fix of a non-ASCII file's lines — git's quoted spelling never loses it", async () => {
    commitAt({ "app/café.py": lines(20, "base") }, "seed", "2026-09-01T10:00:00Z");
    const a = lines(20, "base").split("\n");
    a[9] = "pr line 10";
    commitAt({ "app/café.py": a.join("\n") }, "Add (#7)", "2026-09-10T12:00:00Z");
    a[9] = "fixed line 10";
    const fix = commitAt({ "app/café.py": a.join("\n") }, "Fix (#8)", "2026-09-11T12:00:00Z");
    const m = await fetched();
    const scan = await m.postMergeTouches({
      pr: 7,
      baseRef: "master",
      mergedAt: "2026-09-10T12:00:03Z",
      windowDays: 14,
    });
    expect(scan).toMatchObject({ checked: 1, truncated: false });
    expect(scan!.touches).toMatchObject([{ commit: fix, path: "app/café.py", start: 10, end: 10 }]);
  });

  it("finds a merge commit by its 'Merge pull request #N' subject and blames the branch's own commits", async () => {
    commitAt({ "app/m.py": lines(10, "base") }, "seed", "2026-09-01T10:00:00Z");
    git(origin, "checkout", "-q", "-b", "feature");
    const m = lines(10, "base").split("\n");
    m[4] = "branch line 5";
    commitAt({ "app/m.py": m.join("\n") }, "branch work", "2026-09-09T12:00:00Z");
    git(origin, "checkout", "-q", "master");
    commitAt({ "app/other.py": "x\n" }, "Other (#6)", "2026-09-09T13:00:00Z");
    const at = "2026-09-10T12:00:00Z";
    execFileSync(
      "git",
      ["merge", "--no-ff", "-q", "-m", "Merge pull request #7 from x/feature", "feature"],
      {
        cwd: origin,
        env: {
          ...process.env,
          GIT_AUTHOR_NAME: "t",
          GIT_AUTHOR_EMAIL: "t@example.com",
          GIT_COMMITTER_NAME: "t",
          GIT_COMMITTER_EMAIL: "t@example.com",
          GIT_AUTHOR_DATE: at,
          GIT_COMMITTER_DATE: at,
        },
      },
    );
    const merge = git(origin, "rev-parse", "HEAD").trim();
    m[4] = "fixed line 5";
    const fix = commitAt({ "app/m.py": m.join("\n") }, "Fix it (#8)", "2026-09-11T12:00:00Z");
    const scan = await (
      await fetched()
    ).postMergeTouches({
      pr: 7,
      baseRef: "master",
      mergedAt: "2026-09-10T12:00:03Z",
      windowDays: 14,
    });
    expect(scan).toMatchObject({ merge, shape: "merge", truncated: false, checked: 1 });
    expect(scan!.touches).toEqual([
      {
        commit: fix,
        subject: "Fix it (#8)",
        committed_at: expect.stringContaining("2026-09-11") as unknown as string,
        path: "app/m.py",
        start: 5,
        end: 5,
      },
    ]);
  });

  it("past the later-commit cap it reads the OLDEST commits — the first fix after the merge is never the one dropped", async () => {
    commitAt({ "app/a.py": lines(20, "base") }, "seed", "2026-09-01T10:00:00Z");
    const a = lines(20, "base").split("\n");
    a[9] = "pr line 10";
    commitAt({ "app/a.py": a.join("\n") }, "Add (#7)", "2026-09-10T12:00:00Z");
    a[9] = "fixed line 10";
    const fix = commitAt({ "app/a.py": a.join("\n") }, "Fix (#8)", "2026-09-10T13:00:00Z");
    // Then more churn on the same file (a line the PR never changed) than the
    // cap reads.
    for (let i = 0; i < POST_MERGE_LIMITS.laterCommits; i++) {
      a[1] = `churn ${i}`;
      commitAt(
        { "app/a.py": a.join("\n") },
        `Churn ${i}`,
        new Date(Date.parse("2026-09-11T00:00:00Z") + i * 60_000).toISOString(),
      );
    }
    const scan = await (
      await fetched()
    ).postMergeTouches({
      pr: 7,
      baseRef: "master",
      mergedAt: "2026-09-10T12:00:03Z",
      windowDays: 14,
    });
    expect(scan!.truncated).toBe(true);
    expect(scan!.unread).toBeUndefined(); // a cap, not a failed read
    expect(scan!.checked).toBe(POST_MERGE_LIMITS.laterCommits);
    expect(scan!.touches.map((t) => t.commit)).toEqual([fix]);
  });

  it("a blame it cannot read makes the scan partial, never 'not the PR's lines'", async () => {
    commitAt({ "app/a.py": lines(20, "base") }, "seed", "2026-09-01T10:00:00Z");
    const a = lines(20, "base").split("\n");
    a[9] = "pr line 10";
    commitAt({ "app/a.py": a.join("\n") }, "Add (#7)", "2026-09-10T12:00:00Z");
    a[9] = "fixed line 10";
    commitAt({ "app/a.py": a.join("\n") }, "Fix (#8)", "2026-09-11T12:00:00Z");
    const real = await fetched();
    const run: ExecFn = async (cmd, args, opts) => {
      if (args[0] === "blame") return { code: 128, stdout: "", stderr: "fatal: no such path" };
      return nodeExec(cmd, args, opts);
    };
    const m = new WorktreeManager({
      root,
      repo: "exampleorg/example-app",
      cloneUrl: origin,
      run,
    });
    expect(m.basePath).toBe(real.basePath);
    const scan = await m.postMergeTouches({
      pr: 7,
      baseRef: "master",
      mergedAt: "2026-09-10T12:00:03Z",
      windowDays: 14,
    });
    expect(scan).toMatchObject({ checked: 1, touches: [], truncated: true, unread: true });
  });

  it("is UNKNOWN — never 'nothing touched' — when no commit names the PR or the branch is absent", async () => {
    commitAt({ "x.py": "1\n" }, "Rebased without a PR number", "2026-09-10T12:00:00Z");
    const m = await fetched();
    expect(
      await m.postMergeTouches({
        pr: 7,
        baseRef: "master",
        mergedAt: "2026-09-10T12:00:00Z",
        windowDays: 14,
      }),
    ).toBeNull();
    expect(
      await m.postMergeTouches({
        pr: 7,
        baseRef: "nope",
        mergedAt: "2026-09-10T12:00:00Z",
        windowDays: 14,
      }),
    ).toBeNull();
    expect(
      await m.postMergeTouches({
        pr: 7,
        baseRef: "--evil",
        mergedAt: "2026-09-10T12:00:00Z",
        windowDays: 14,
      }),
    ).toBeNull();
  });

  it("parses per-file hunks, blame shas and the merge commit from git's own output", () => {
    const diff = [
      "diff --git a/x.py b/x.py",
      "--- a/x.py",
      "+++ b/x.py",
      "@@ -3,2 +3,2 @@",
      "@@ -9 +9,0 @@",
      "diff --git a/new.py b/new.py",
      "--- /dev/null",
      "+++ b/new.py",
      "@@ -0,0 +1,3 @@",
      'diff --git "a/caf\\303\\251.py" "b/caf\\303\\251.py"',
      '--- "a/caf\\303\\251.py"',
      '+++ "b/caf\\303\\251.py"',
      "@@ -1 +1 @@",
      // A path with a space: git appends a tab to its ---/+++ header.
      "diff --git a/sp ace.py b/sp ace.py",
      "--- a/sp ace.py\t",
      "+++ b/sp ace.py\t",
      "@@ -2 +2 @@",
      // A header this reader cannot decode: its section is left out.
      'diff --git "a/bad\\q.py" "b/bad\\q.py"',
      '--- "a/bad\\q.py"',
      "@@ -5 +5 @@",
      // A -U0 hunk REMOVING an SQL comment line prints it as `--- …`: a body
      // line, never a header — the file's later hunks still count.
      "diff --git a/schema.sql b/schema.sql",
      "--- a/schema.sql",
      "+++ b/schema.sql",
      "@@ -4 +3,0 @@",
      "--- add an index on orders",
      "@@ -12,2 +11,2 @@",
      "-a",
      "-b",
      "+++ added line that looks like a header",
      "+c",
    ].join("\n");
    expect([...parseDiffHunksByFile(diff).entries()]).toEqual([
      [
        "x.py",
        [
          { old_start: 3, old_count: 2 },
          { old_start: 9, old_count: 1 },
        ],
      ],
      ["café.py", [{ old_start: 1, old_count: 1 }]],
      ["sp ace.py", [{ old_start: 2, old_count: 1 }]],
      [
        "schema.sql",
        [
          { old_start: 4, old_count: 1 },
          { old_start: 12, old_count: 2 },
        ],
      ],
    ]);
    const sha = "a".repeat(40);
    expect([...parseBlameShas(`${sha} 3 3 2\nauthor t\n\tline\n${sha} 4 4\n\tline`)]).toEqual([
      sha,
    ]);
    const log = [
      `${"1".repeat(40)}\t2026-09-10T12:00:00Z\t${"0".repeat(40)}\tFix (#77)`,
      `${"2".repeat(40)}\t2026-09-10T12:00:00Z\t${"0".repeat(40)} ${"3".repeat(40)}\tMerge pull request #7 from x/y`,
      `${"4".repeat(40)}\t2026-09-01T12:00:00Z\t${"0".repeat(40)}\tOld thing (#7)`,
    ].join("\n");
    expect(findMergeCommit(log, 7, Date.parse("2026-09-10T12:00:00Z"))).toEqual({
      sha: "2".repeat(40),
      parents: ["0".repeat(40), "3".repeat(40)],
      committed_at: "2026-09-10T12:00:00Z",
    });
    expect(findMergeCommit(log, 8, Date.parse("2026-09-10T12:00:00Z"))).toBeNull();
  });
});

// ---- the PR-owned inter-round delta ----------------------------------------

describe("parseNewSideRanges", () => {
  it("reads -U0 hunks: changes, insertions and zero-width deletion points", () => {
    const hunks = [
      "@@ -10 +10 @@",
      "-old",
      "+new",
      "@@ -20,3 +19,0 @@",
      "-a",
      "-b",
      "-c",
      "@@ -30,0 +27,2 @@",
      "+x",
      "+y",
      "",
    ].join("\n");
    expect(parseNewSideRanges(hunks)).toEqual({
      ranges: [
        [10, 1],
        [19, 0],
        [27, 2],
      ],
      additions: 3,
      deletions: 4,
      ok: true,
    });
  });

  it("reads -U3 hunks with context, and a removed `-- comment` line is a body line", () => {
    const hunks = [
      "@@ -1,7 +1,6 @@",
      " a",
      " b",
      "--- drop table",
      " c",
      "-d",
      "+D",
      " e",
      " f",
      "\\ No newline at end of file",
      "",
    ].join("\n");
    expect(parseNewSideRanges(hunks)).toEqual({
      ranges: [
        [2, 0],
        [4, 1],
      ],
      additions: 1,
      deletions: 2,
      ok: true,
    });
  });

  it("a deletion at the top of the file is a point after line 0", () => {
    expect(parseNewSideRanges("@@ -1,2 +0,0 @@\n-a\n-b\n").ranges).toEqual([[0, 0]]);
  });

  it("a hunk cut short, or text with no hunk, is not ok", () => {
    expect(parseNewSideRanges("@@ -1,3 +1,3 @@\n a\n").ok).toBe(false);
    expect(parseNewSideRanges("Binary files differ\n").ok).toBe(false);
    expect(parseNewSideRanges("").ok).toBe(true);
  });
});

describe("unquoteGitPath", () => {
  it("undoes git's C quoting, octal runs decoded as UTF-8", () => {
    expect(unquoteGitPath("plain.txt")).toBe("plain.txt");
    expect(unquoteGitPath('"a\\tb\\"c\\\\d"')).toBe('a\tb"c\\d');
    expect(unquoteGitPath('"caf\\303\\251.txt"')).toBe("café.txt");
    expect(unquoteGitPath('"icon😀\\".txt"')).toBe('icon😀".txt');
    expect(unquoteGitPath('"broken')).toBeNull();
  });
});

describe("prOwnedDelta", () => {
  const lines = (n: number, edit: Record<number, string> = {}) =>
    Array.from({ length: n }, (_, i) => edit[i + 1] ?? `line ${i + 1}`).join("\n") + "\n";
  const write = (f: string, body: string | Buffer) => {
    mkdirSync(dirname(join(origin, f)), { recursive: true });
    writeFileSync(join(origin, f), body);
  };
  const commitAll = (msg: string) => {
    git(origin, "add", "-A");
    git(origin, "commit", "-q", "-m", msg);
    return git(origin, "rev-parse", "HEAD").trim();
  };

  /** A round at the PR's current head, as dispatch prepares it. */
  async function round(m: WorktreeManager, head: string) {
    publishPullHead(7, head);
    return m.ensureWorktree(7, { baseRef: "master" });
  }

  async function deltaFor(m: WorktreeManager, h0: string, h1: string, extra = {}) {
    const facts = await round(m, h1);
    expect(facts.head_sha).toBe(h1);
    return m.prOwnedDelta({
      pr: 7,
      from: h0,
      to: facts.head_sha,
      mergeBase: facts.merge_base,
      baseSha: facts.base_sha,
      ...extra,
    });
  }

  beforeEach(() => {
    write("a.txt", lines(20));
    write("other.txt", lines(5));
    commitAll("base content");
  });

  it("a master merge cancels out: only the author's new edit is the delta", async () => {
    git(origin, "checkout", "-q", "-b", "feature");
    write("a.txt", lines(20, { 3: "pr edit" }));
    const h0 = commitAll("pr");
    const m = mgr();
    await round(m, h0);
    git(origin, "checkout", "-q", "master");
    write("a.txt", lines(20, { 18: "master edit" }));
    write("other.txt", lines(5, { 2: "master other" }));
    commitAll("master moves");
    git(origin, "checkout", "-q", "feature");
    git(origin, "merge", "-q", "--no-edit", "master");
    write("a.txt", lines(20, { 3: "pr edit", 10: "fix", 18: "master edit" }));
    const h1 = commitAll("fix");
    const d = await deltaFor(m, h0, h1);
    expect(d.ok).toBe(true);
    if (!d.ok) return;
    expect(d.conflicted).toEqual([]);
    expect(d.files.map((f) => [f.path, f.status, f.ranges, f.whole_file])).toEqual([
      ["a.txt", "modified", [[10, 1]], false],
    ]);
    expect(d.lines).toBe(2);
    expect(d.files[0]!.patch).toMatch(/^@@ -7,7 \+7,7 @@/);
    expect(d.files[0]!.patch).toContain("+fix\n");
  });

  it("a rebase onto newer master: only the author's new edit is the delta", async () => {
    git(origin, "checkout", "-q", "-b", "feature");
    write("a.txt", lines(20, { 3: "pr edit" }));
    const h0 = commitAll("pr");
    const m = mgr();
    await round(m, h0);
    git(origin, "checkout", "-q", "master");
    write("a.txt", lines(20, { 18: "master edit" }));
    commitAll("master moves");
    git(origin, "checkout", "-q", "-B", "feature2", "master");
    write("a.txt", lines(20, { 3: "pr edit", 11: "new", 18: "master edit" }));
    const h1 = commitAll("rebased pr + edit");
    const d = await deltaFor(m, h0, h1);
    expect(d.ok && d.files.map((f) => [f.path, f.ranges])).toEqual([["a.txt", [[11, 1]]]]);
  });

  it("a rebase whose conflict resolution drops master's change: whole file, tagged conflict", async () => {
    git(origin, "checkout", "-q", "-b", "feature");
    write("a.txt", lines(20, { 5: "pr five" }));
    const h0 = commitAll("pr");
    const m = mgr();
    await round(m, h0);
    git(origin, "checkout", "-q", "master");
    write("a.txt", lines(20, { 5: "master five" }));
    commitAll("master moves");
    git(origin, "checkout", "-q", "-B", "feature2", "master");
    write("a.txt", lines(20, { 5: "pr five" })); // resolution keeps the PR's line
    const h1 = commitAll("rebased, conflict resolved");
    const d = await deltaFor(m, h0, h1);
    expect(d.ok).toBe(true);
    if (!d.ok) return;
    expect(d.conflicted).toEqual(["a.txt"]);
    expect(d.files).toHaveLength(1);
    const f = d.files[0]!;
    expect(f).toMatchObject({ path: "a.txt", conflict: true, whole_file: true, ranges: [[5, 1]] });
    // The PR's own hunks — never the marker blob.
    expect(f.patch).not.toContain("<<<<<<<");
    expect(f.patch).toContain("-master five\n+pr five\n");
  });

  it("a revert to base shows as PR-owned change, and a reverted new file as removed", async () => {
    git(origin, "checkout", "-q", "-b", "feature");
    write("a.txt", lines(20, { 4: "pr four" }));
    write("new.txt", "brand new\n");
    const h0 = commitAll("pr");
    const m = mgr();
    await round(m, h0);
    write("a.txt", lines(20));
    git(origin, "rm", "-q", "new.txt");
    const h1 = commitAll("revert");
    const d = await deltaFor(m, h0, h1);
    expect(d.ok && d.files.map((f) => [f.path, f.status, f.ranges, f.whole_file])).toEqual([
      ["a.txt", "modified", [[4, 1]], false],
      ["new.txt", "removed", [[0, 0]], true],
    ]);
  });

  it("a pure rename has no lines; a rename with edits carries its ranges at the new path", async () => {
    git(origin, "checkout", "-q", "-b", "feature");
    write("big1.txt", lines(40));
    write("big2.txt", lines(40, { 1: "two" }));
    const h0 = commitAll("pr");
    const m = mgr();
    await round(m, h0);
    mkdirSync(join(origin, "moved"));
    git(origin, "mv", "big1.txt", "moved/big1.txt");
    git(origin, "mv", "big2.txt", "moved/big2.txt");
    write("moved/big2.txt", lines(40, { 1: "two", 30: "edited" }));
    const h1 = commitAll("move");
    const d = await deltaFor(m, h0, h1);
    expect(d.ok).toBe(true);
    if (!d.ok) return;
    expect(d.files.map((f) => [f.path, f.old_path, f.status, f.ranges, f.whole_file])).toEqual([
      ["moved/big1.txt", "big1.txt", "renamed", [], false],
      ["moved/big2.txt", "big2.txt", "renamed", [[30, 1]], false],
    ]);
  });

  it("a pure deletion is a zero-width point after the line before it", async () => {
    git(origin, "checkout", "-q", "-b", "feature");
    write("a.txt", lines(20, { 1: "pr" }));
    const h0 = commitAll("pr");
    const m = mgr();
    await round(m, h0);
    const kept = lines(20, { 1: "pr" })
      .split("\n")
      .filter((_, i) => i < 3 || i > 5)
      .join("\n");
    write("a.txt", kept);
    const h1 = commitAll("delete 4-6");
    const d = await deltaFor(m, h0, h1);
    expect(d.ok && d.files.map((f) => [f.path, f.ranges, f.additions, f.deletions])).toEqual([
      ["a.txt", [[3, 0]], 0, 3],
    ]);
  });

  it("a quoted path (space, quote, non-ASCII) keeps its real name and its ranges", async () => {
    const name = 'dir/we ird "q" é.txt';
    git(origin, "checkout", "-q", "-b", "feature");
    write(name, lines(10));
    const h0 = commitAll("pr");
    const m = mgr();
    await round(m, h0);
    write(name, lines(10, { 7: "seven" }));
    const h1 = commitAll("edit");
    const d = await deltaFor(m, h0, h1);
    expect(d.ok && d.files.map((f) => [f.path, f.ranges, f.whole_file])).toEqual([
      [name, [[7, 1]], false],
    ]);
  });

  it("a binary file is scoped whole, never dropped", async () => {
    git(origin, "checkout", "-q", "-b", "feature");
    write("img.bin", Buffer.from([0, 1, 2, 3, 0, 255]));
    const h0 = commitAll("pr");
    const m = mgr();
    await round(m, h0);
    write("img.bin", Buffer.from([0, 9, 9, 9, 0, 255]));
    const h1 = commitAll("edit");
    const d = await deltaFor(m, h0, h1);
    expect(d.ok && d.files).toEqual([
      {
        path: "img.bin",
        status: "modified",
        additions: 0,
        deletions: 0,
        ranges: [],
        whole_file: true,
        patch: "",
        binary: true,
      },
    ]);
  });

  it("an unchanged head is an empty delta, not a fallback", async () => {
    git(origin, "checkout", "-q", "-b", "feature");
    write("a.txt", lines(20, { 1: "pr" }));
    const h0 = commitAll("pr");
    const m = mgr();
    const d = await deltaFor(m, h0, h0);
    expect(d).toMatchObject({ ok: true, files: [], lines: 0, conflicted: [] });
  });

  it("an old head GitHub no longer has is old-head-missing", async () => {
    git(origin, "checkout", "-q", "-b", "feature");
    write("a.txt", lines(20, { 1: "pr" }));
    const h1 = commitAll("pr");
    const m = mgr();
    const d = await deltaFor(m, "1234567890".repeat(4), h1);
    expect(d).toEqual({ ok: false, reason: "old-head-missing" });
  });

  it("an old head the clone never fetched (force-pushed away) is fetched on miss", async () => {
    const m = mgr();
    await m.ensureBaseClone(); // the clone predates h0
    git(origin, "checkout", "-q", "-b", "feature");
    write("a.txt", lines(20, { 1: "pr" }));
    const h0 = commitAll("pr, reviewed then force-pushed away");
    git(origin, "checkout", "-q", "-B", "feature2", "master");
    write("a.txt", lines(20, { 1: "pr", 2: "more" }));
    const h1 = commitAll("rewritten pr");
    const facts = await round(m, h1);
    expect(await m.hasCommit(h0)).toBe(false);
    const d = await m.prOwnedDelta({
      pr: 7,
      from: h0,
      to: facts.head_sha,
      mergeBase: facts.merge_base,
    });
    expect(d.ok && d.files.map((f) => f.ranges)).toEqual([[[2, 1]]]);
  });

  it("a rebase onto an OLDER base is base-rewound", async () => {
    const old = git(origin, "rev-parse", "master").trim();
    write("other.txt", lines(5, { 1: "master newer" }));
    commitAll("master moves");
    git(origin, "checkout", "-q", "-b", "feature");
    write("a.txt", lines(20, { 1: "pr" }));
    const h0 = commitAll("pr on newer master");
    const m = mgr();
    await round(m, h0);
    git(origin, "checkout", "-q", "-B", "feature2", old);
    write("a.txt", lines(20, { 1: "pr" }));
    const h1 = commitAll("pr rebased onto older master");
    const d = await deltaFor(m, h0, h1);
    expect(d).toEqual({ ok: false, reason: "base-rewound" });
  });

  it("a force-pushed base is base-rewound when the reviewed round's merge base is known", async () => {
    const old = git(origin, "rev-parse", "master").trim();
    write("other.txt", lines(5, { 1: "master doomed" }));
    const doomed = commitAll("master commit later force-pushed away");
    git(origin, "checkout", "-q", "-b", "feature");
    write("a.txt", lines(20, { 1: "pr" }));
    const h0 = commitAll("pr");
    const m = mgr();
    const f0 = await round(m, h0);
    expect(f0.merge_base).toBe(doomed);
    git(origin, "checkout", "-q", "master");
    git(origin, "reset", "-q", "--hard", old);
    git(origin, "checkout", "-q", "-B", "feature2", old);
    write("a.txt", lines(20, { 1: "pr" }));
    const h1 = commitAll("pr rebased onto the rewritten master");
    const d = await deltaFor(m, h0, h1, { fromMergeBase: f0.merge_base });
    expect(d).toEqual({
      ok: false,
      reason: "base-rewound",
      detail: "recorded base not under the new base",
    });
  });

  it("refuses unusable inputs with the reason the caller logs", async () => {
    const m = mgr();
    await m.ensureBaseClone();
    const sha = git(origin, "rev-parse", "HEAD").trim();
    expect(await m.prOwnedDelta({ pr: 7, from: "", to: sha, mergeBase: sha })).toEqual({
      ok: false,
      reason: "no-reviewed-head",
    });
    expect(await m.prOwnedDelta({ pr: 7, from: sha, to: sha, mergeBase: "" })).toEqual({
      ok: false,
      reason: "no-merge-base",
    });
  });

  it.each([
    ["old git", "exit 128: old git"],
    [" \n", "exit 128"],
    ["x".repeat(600), `exit 128: ${"x".repeat(500)}`],
  ])("merge-tree failing retains bounded diagnostics: %s", async (stderr, detail) => {
    git(origin, "checkout", "-q", "-b", "feature");
    write("a.txt", lines(20, { 1: "pr" }));
    const h0 = commitAll("pr");
    const m0 = mgr();
    await round(m0, h0);
    git(origin, "checkout", "-q", "master");
    write("other.txt", lines(5, { 3: "m" }));
    commitAll("master moves");
    git(origin, "checkout", "-q", "feature");
    git(origin, "merge", "-q", "--no-edit", "master");
    const head = git(origin, "rev-parse", "HEAD").trim();
    const facts = await round(m0, head);
    const run: ExecFn = async (cmd, args, opts) =>
      args[0] === "merge-tree" ? { code: 128, stdout: "", stderr } : nodeExec(cmd, args, opts);
    const m = new WorktreeManager({ root, repo: "exampleorg/example-app", cloneUrl: origin, run });
    const d = await m.prOwnedDelta({
      pr: 7,
      from: h0,
      to: facts.head_sha,
      mergeBase: facts.merge_base,
      baseSha: facts.base_sha,
    });
    expect(d).toEqual({ ok: false, reason: "merge-tree-failed", detail });
  });
});

describe("reviewed-head pins", () => {
  it("pins a head under refs/qcr/reviewed and remove() drops only that PR's pins", async () => {
    const a = commit("a.txt", "x\n");
    publishPullHead(7, a);
    publishPullHead(70, a);
    const m = mgr();
    await m.ensureWorktree(7);
    await m.ensureWorktree(70);
    expect(await m.pinReviewedHead(7, a)).toBe(true);
    expect(await m.pinReviewedHead(7, a)).toBe(true); // idempotent
    expect(await m.pinReviewedHead(70, a)).toBe(true);
    expect(await m.pinReviewedHead(7, "nope")).toBe(false);
    expect(await m.reviewedHeadRefs(7)).toEqual([reviewedHeadRef(7, a)]);
    expect(reviewedHeadRef(7, a)).toBe(`refs/qcr/reviewed/pr-7-${a.slice(0, 12)}`);
    await m.remove(7);
    expect(await m.reviewedHeadRefs(7)).toEqual([]);
    expect(await m.reviewedHeadRefs(70)).toEqual([reviewedHeadRef(70, a)]);
  });
});
