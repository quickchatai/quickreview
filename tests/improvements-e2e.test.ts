// The improvement channel end to end against real git — beside
// worktrees.test.ts, one of the tests whose thing under test is where git
// runs (others merely init a scratch repo for a script). Every git step must
// run in the reviewed clone, whose `origin` is the reviewed repo; a step run
// in the daemon's own checkout (no remote) could never push, and a fake runner
// that discards its cwd cannot catch that. Only running the pipeline against a
// repo with a remote can. No network: a bare repo in a temp dir is the
// "GitHub" end, cloned over a file path, and the production runner (`gitRunner(nodeExec)`, the exact
// function wire.ts installs) drives every step.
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
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parseConfig, type Config } from "../src/config.js";
import { MutationGate, type MutationIntent } from "@quickchatai/pi-quickreview/src/gate.js";
import { GitHubAdapter } from "../src/github.js";
import type { TokenMinter } from "@quickchatai/pi-quickreview/src/githubAuth.js";
import { fileImprovementPr, gitRunner, type ImprovementContext } from "../src/improvements.js";
import { StateStore } from "../src/state.js";
import { nodeExec } from "../src/tmux.js";

const cfg: Config = parseConfig(
  readFileSync(join(process.cwd(), "tests/fixtures/config.toml"), "utf8"),
);
const BASE = cfg.github.base_branch;

const fakeMinter = {
  appJwt: () => "jwt",
  installationToken: async () => "tok",
  invalidate: () => {},
} as unknown as TokenMinter;

let tmp: string;
/** The bare "GitHub" end. */
let remote: string;
/** A human's clone: seeds the remote and, later, advances its base branch. */
let seed: string;
/** The reviewed repo's base clone — `WorktreeManager.basePath` in production. */
let clone: string;
let store: StateStore;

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

function commitLines(cwd: string, file: string, lines: number, message: string): string {
  mkdirSync(join(cwd, file, ".."), { recursive: true });
  writeFileSync(
    join(cwd, file),
    Array.from({ length: lines }, (_, i) => `line ${i + 1}`).join("\n") + "\n",
  );
  git(cwd, "add", file);
  git(cwd, "commit", "-q", "-m", message);
  return git(cwd, "rev-parse", "HEAD").trim();
}

/** What the EOD session does: a branch off the FRESH base with one small commit. */
function prepareBranch(branch: string, file: string, lines: number): string {
  git(clone, "fetch", "-q", "origin", `+refs/heads/${BASE}:refs/remotes/origin/${BASE}`);
  git(clone, "branch", "-q", branch, `origin/${BASE}`);
  git(clone, "checkout", "-q", branch);
  const sha = commitLines(clone, file, lines, `improve ${file}`);
  git(clone, "checkout", "-q", "--detach", `origin/${BASE}`);
  return sha;
}

/** What the EOD sweep does where the companion runs: a scratch clone of its
 * own — never the daemon's — a branch off the base with one commit, handed
 * over as the base64 of a git bundle of exactly that branch. */
function bundledBranch(
  branch: string,
  file: string,
  lines: number,
): { sha: string; bundle: string; scratch: string } {
  const scratch = join(tmp, "companion-scratch");
  if (!existsSync(scratch)) git(tmp, "clone", "-q", remote, scratch);
  git(scratch, "fetch", "-q", "origin", `+refs/heads/${BASE}:refs/remotes/origin/${BASE}`);
  git(scratch, "checkout", "-q", "-B", branch, `origin/${BASE}`);
  const sha = commitLines(scratch, file, lines, `improve ${file}`);
  const out = join(tmp, `${branch.replace(/\//g, "-")}.bundle`);
  git(scratch, "bundle", "create", "-q", out, `origin/${BASE}..${branch}`);
  return { sha, bundle: readFileSync(out).toString("base64"), scratch };
}

function remoteHeads(): Record<string, string> {
  const heads: Record<string, string> = {};
  for (const line of git(remote, "for-each-ref", "--format=%(refname) %(objectname)", "refs/heads/")
    .trim()
    .split("\n")) {
    if (!line) continue;
    const [ref, sha] = line.split(" ");
    heads[ref!] = sha!;
  }
  return heads;
}

function context(gate: MutationGate, adapter: GitHubAdapter): ImprovementContext {
  return {
    cfg,
    adapter,
    gate,
    store,
    run: gitRunner(nodeExec),
    ensureRepoDir: async () => clone,
  };
}

/** Everything a filing must leave alone in the clone: its worktree registry,
 * its checked-out HEAD and its working tree. The channel reads refs and
 * pushes — it never checks anything out. */
function cloneShape(): { worktrees: string; head: string; status: string } {
  return {
    worktrees: git(clone, "worktree", "list", "--porcelain"),
    head: git(clone, "rev-parse", "HEAD").trim(),
    status: git(clone, "status", "--porcelain"),
  };
}

function dryRunIntents(dir: string): MutationIntent[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .sort()
    .map((f) => JSON.parse(readFileSync(join(dir, f), "utf8")) as MutationIntent);
}

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "qcr-improve-e2e-"));
  remote = join(tmp, "remote.git");
  seed = join(tmp, "seed");
  clone = join(tmp, "example-app");
  git(tmp, "init", "-q", "--bare", "-b", BASE, remote);
  git(tmp, "init", "-q", "-b", BASE, seed);
  git(seed, "remote", "add", "origin", remote);
  commitLines(seed, "README.md", 3, "seed");
  git(seed, "push", "-q", "-u", "origin", BASE);
  // The production shape: a clone whose `origin` IS the reviewed repo.
  git(tmp, "clone", "-q", remote, clone);
  store = new StateStore(":memory:");
});

afterEach(() => {
  store.close();
  rmSync(tmp, { recursive: true, force: true });
});

describe("improvement channel end to end — real git, a repo with a remote", () => {
  it("DRY-RUN: the whole path runs — fresh base, branch check, diffstat, gate — and the push lands in state/dryrun/, never on the remote", async () => {
    const dryrun = join(tmp, "state", "dryrun");
    const gate = new MutationGate(true, dryrun, async () => {
      throw new Error("executor must not run in dry-run");
    });
    const adapter = new GitHubAdapter(cfg, fakeMinter, gate, (async () => {
      throw new Error("no direct fetch expected");
    }) as unknown as typeof fetch);
    const before = remoteHeads();
    const sha = prepareBranch("wip/docs", "docs/readme.md", 10);
    const shape = cloneShape();

    const out = await fileImprovementPr(
      {
        branch: "wip/docs",
        title: "Docs: clarify retry",
        body: "rationale",
        slug: "clarify-retry",
      },
      context(gate, adapter),
    );

    expect(out).toMatchObject({
      ok: true,
      branch: "bot/improve-clarify-retry",
      files: 1,
      lines: 10,
      pushed: false,
      pr: null,
      dry_run: true,
    });
    const intents = dryRunIntents(dryrun);
    expect(intents.map((i) => i.kind)).toEqual(["push_branch", "create_pull", "add_label"]);
    expect(intents[0]).toMatchObject({
      method: "git",
      path: `git push origin ${sha}:refs/heads/bot/improve-clarify-retry`,
      body: {
        remote: "origin",
        source: "refs/heads/wip/docs",
        commit: sha,
        target: "bot/improve-clarify-retry",
      },
    });
    // Suppressed means suppressed: the remote is byte-for-byte what it was.
    expect(remoteHeads()).toEqual(before);
    expect(git(clone, "rev-parse", "wip/docs").trim()).toBe(sha);
    // Nothing was checked out: no worktree added, HEAD and the tree untouched.
    expect(cloneShape()).toEqual(shape);
    expect(store.filedSince("improvement_pr", "1970-01-01T00:00:00.000Z")).toBe(1);
  });

  it("filings never wedge each other: a second filing succeeds after a first, and neither leaves a checkout behind", async () => {
    // No step materialises a checkout: a scratch worktree left behind by a
    // daemon killed mid-filing is a populated directory `worktree add --force`
    // does not clear, which would fail every later filing on "already exists".
    const dryrun = join(tmp, "state", "dryrun");
    const gate = new MutationGate(true, dryrun, async () => {
      throw new Error("executor must not run in dry-run");
    });
    const adapter = new GitHubAdapter(cfg, fakeMinter, gate, (async () => {
      throw new Error("no direct fetch expected");
    }) as unknown as typeof fetch);
    prepareBranch("wip/one", "docs/one.md", 2);
    prepareBranch("wip/two", "docs/two.md", 3);
    const shape = cloneShape();

    const first = await fileImprovementPr(
      { branch: "wip/one", title: "t", body: "b", slug: "one" },
      context(gate, adapter),
    );
    expect(first).toMatchObject({ ok: true, files: 1, lines: 2 });
    // A fresh ledger for the second call: the day cap (1/day) is not what is
    // under test here.
    store.close();
    store = new StateStore(":memory:");
    const second = await fileImprovementPr(
      { branch: "wip/two", title: "t", body: "b", slug: "two" },
      context(gate, adapter),
    );
    expect(second).toMatchObject({ ok: true, files: 1, lines: 3 });

    expect(
      dryRunIntents(dryrun)
        .filter((i) => i.kind === "push_branch")
        .map((i) => (i.body as { target: string }).target),
    ).toEqual(["bot/improve-one", "bot/improve-two"]);
    expect(cloneShape()).toEqual(shape);
    expect(existsSync(join(tmp, "state", "scratch-improve"))).toBe(false);
  });

  it("LIVE: the push completes through the gate — exactly one new ref on the remote, bot/improve-<slug>, the base untouched", async () => {
    const seen: string[] = [];
    const gate = new MutationGate(false, join(tmp, "state", "dryrun"), async (i) => {
      if (i.method === "git") throw new Error("the REST executor must never perform a git push");
      return { number: 77 };
    });
    gate.setGuard({
      before: async (i) => {
        seen.push(i.kind);
        return {};
      },
    });
    const adapter = new GitHubAdapter(cfg, fakeMinter, gate, (async () => {
      throw new Error("no direct fetch expected");
    }) as unknown as typeof fetch);
    const before = remoteHeads();
    const sha = prepareBranch("wip/docs", "docs/readme.md", 10);

    const out = await fileImprovementPr(
      {
        branch: "wip/docs",
        title: "Docs: clarify retry",
        body: "rationale",
        slug: "clarify-retry",
      },
      context(gate, adapter),
    );

    expect(out).toMatchObject({
      ok: true,
      branch: "bot/improve-clarify-retry",
      pushed: true,
      pr: 77,
      dry_run: false,
    });
    expect(seen).toEqual(["push_branch", "create_pull", "add_label"]);
    const after = remoteHeads();
    // Rule 4, observed on the remote rather than read off the intent: the
    // ONLY ref that appeared is bot/improve-<slug>, at the prepared commit,
    // and the base branch is exactly where it was.
    expect(after).toEqual({ ...before, "refs/heads/bot/improve-clarify-retry": sha });
    expect(after[`refs/heads/${BASE}`]).toBe(before[`refs/heads/${BASE}`]);
    expect(store.filedSince("improvement_pr", "1970-01-01T00:00:00.000Z")).toBe(1);
    const kinds = store.eventsOn(new Date().toISOString().slice(0, 10)).map((e) => e.kind);
    expect(kinds).toContain("branch_pushed");
    expect(kinds).toContain("improvement_pr_filed");
  });

  it("LIVE: the pushed commit is the VALIDATED one — a branch advanced after the diffstat does not ride the push", async () => {
    // The session that prepared the branch shares the clone. If it moves the
    // branch after the daemon's diffstat passed, re-resolving the name at push
    // time would ship a tip the caps and the denylist never saw.
    const bigSha = prepareBranch("wip/big", "src/big.ts", 200);
    const sha = prepareBranch("wip/docs", "docs/readme.md", 10);
    const gate = new MutationGate(false, join(tmp, "state", "dryrun"), async () => ({
      number: 79,
    }));
    gate.setGuard({
      before: async (i) => {
        if (i.kind === "push_branch") git(clone, "update-ref", "refs/heads/wip/docs", bigSha);
        return {};
      },
    });
    const adapter = new GitHubAdapter(cfg, fakeMinter, gate, (async () => {
      throw new Error("no direct fetch expected");
    }) as unknown as typeof fetch);

    const out = await fileImprovementPr(
      { branch: "wip/docs", title: "t", body: "b", slug: "pinned" },
      context(gate, adapter),
    );

    expect(out).toMatchObject({ ok: true, pushed: true, lines: 10 });
    // MUTATION: push `refs/heads/<branch>` by name again — this fails with bigSha.
    expect(remoteHeads()["refs/heads/bot/improve-pinned"]).toBe(sha);
  });

  it("LIVE: a push the remote refuses is a loud rejection — no branch_pushed, no PR, nothing filed", async () => {
    // A git step that fails must FAIL. The daemon's first runner returned
    // stdout whatever the exit code, so a refused push would have been
    // recorded as pushed and a PR opened against a branch that did not exist.
    writeFileSync(
      join(remote, "hooks", "pre-receive"),
      "#!/bin/sh\necho 'policy: refused' >&2\nexit 1\n",
    );
    chmodSync(join(remote, "hooks", "pre-receive"), 0o755);
    const seen: string[] = [];
    const gate = new MutationGate(false, join(tmp, "state", "dryrun"), async () => ({
      number: 78,
    }));
    gate.setGuard({
      before: async (i) => {
        seen.push(i.kind);
        return {};
      },
    });
    const adapter = new GitHubAdapter(cfg, fakeMinter, gate, (async () => {
      throw new Error("no direct fetch expected");
    }) as unknown as typeof fetch);
    const before = remoteHeads();
    prepareBranch("wip/docs", "docs/readme.md", 10);

    const out = await fileImprovementPr(
      {
        branch: "wip/docs",
        title: "Docs: clarify retry",
        body: "rationale",
        slug: "clarify-retry",
      },
      context(gate, adapter),
    );

    expect(out.ok).toBe(false);
    expect(out.reason).toContain("improvement-PR pipeline failed");
    expect(out.reason).toContain("policy: refused");
    expect(seen).toEqual(["push_branch"]);
    expect(remoteHeads()).toEqual(before);
    const kinds = store.eventsOn(new Date().toISOString().slice(0, 10)).map((e) => e.kind);
    expect(kinds).not.toContain("branch_pushed");
    expect(kinds).toContain("improvement_pr_rejected");
    expect(store.filedSince("improvement_pr", "1970-01-01T00:00:00.000Z")).toBe(0);
  });

  it("a RENAME cannot smuggle a file past the denylist: moving onto .env or into migrations/ is refused, with rename detection on", async () => {
    // `git diff --numstat` detects renames by default and prints them as ONE
    // display string (`src/cfg.txt => .env`, `{src => migrations}/x.sql`),
    // which no path segment of matches `.env` or `migrations`. The diffstat
    // must see both sides of a move as real paths.
    const dryrun = join(tmp, "state", "dryrun");
    const gate = new MutationGate(true, dryrun, async () => {
      throw new Error("executor must not run in dry-run");
    });
    const adapter = new GitHubAdapter(cfg, fakeMinter, gate, (async () => {
      throw new Error("no direct fetch expected");
    }) as unknown as typeof fetch);
    commitLines(seed, "src/cfg.txt", 3, "base cfg");
    commitLines(seed, "src/x.sql", 3, "base sql");
    git(seed, "push", "-q", "origin", BASE);
    git(clone, "config", "diff.renames", "true");
    const before = remoteHeads();

    const move = (branch: string, from: string, to: string): void => {
      git(clone, "fetch", "-q", "origin", `+refs/heads/${BASE}:refs/remotes/origin/${BASE}`);
      git(clone, "branch", "-q", branch, `origin/${BASE}`);
      git(clone, "checkout", "-q", branch);
      mkdirSync(join(clone, to, ".."), { recursive: true });
      git(clone, "mv", from, to);
      git(clone, "commit", "-q", "-m", `move ${from}`);
      git(clone, "checkout", "-q", "--detach", `origin/${BASE}`);
    };

    move("wip/env", "src/cfg.txt", ".env");
    const env = await fileImprovementPr(
      { branch: "wip/env", title: "t", body: "b", slug: "env" },
      context(gate, adapter),
    );
    expect(env.ok).toBe(false);
    expect(env.reason).toContain("path denylist");
    expect(env.reason).toContain(".env");

    move("wip/mig", "src/x.sql", "migrations/x.sql");
    const mig = await fileImprovementPr(
      { branch: "wip/mig", title: "t", body: "b", slug: "mig" },
      context(gate, adapter),
    );
    expect(mig.ok).toBe(false);
    expect(mig.reason).toContain("path denylist");
    expect(mig.reason).toContain("migrations/x.sql");

    expect(dryRunIntents(dryrun)).toEqual([]);
    expect(remoteHeads()).toEqual(before);
  });

  it("the caps bind on the real diffstat: 51 lines refused, a denylisted path refused, nothing reaches the gate or the remote", async () => {
    const dryrun = join(tmp, "state", "dryrun");
    const gate = new MutationGate(true, dryrun, async () => {
      throw new Error("executor must not run in dry-run");
    });
    const adapter = new GitHubAdapter(cfg, fakeMinter, gate, (async () => {
      throw new Error("no direct fetch expected");
    }) as unknown as typeof fetch);
    const before = remoteHeads();

    prepareBranch("wip/big", "src/big.ts", 51);
    const big = await fileImprovementPr(
      { branch: "wip/big", title: "t", body: "b", slug: "big" },
      context(gate, adapter),
    );
    expect(big.ok).toBe(false);
    expect(big.reason).toContain("51 changed lines > cap 50");

    prepareBranch("wip/infra", "infra/main.tf", 1);
    const infra = await fileImprovementPr(
      { branch: "wip/infra", title: "t", body: "b", slug: "infra" },
      context(gate, adapter),
    );
    expect(infra.ok).toBe(false);
    expect(infra.reason).toContain("path denylist");

    // And the boundary itself, on real git: exactly 50 lines is filed.
    prepareBranch("wip/fifty", "src/fifty.ts", 50);
    const fifty = await fileImprovementPr(
      { branch: "wip/fifty", title: "t", body: "b", slug: "fifty" },
      context(gate, adapter),
    );
    expect(fifty).toMatchObject({ ok: true, files: 1, lines: 50, dry_run: true });

    expect(
      dryRunIntents(dryrun).map(
        (i) => `${i.kind}:${String((i.body as { target?: string }).target ?? "")}`,
      ),
    ).toEqual(["push_branch:bot/improve-fifty", "create_pull:", "add_label:"]);
    expect(remoteHeads()).toEqual(before);
  });

  it("the diffstat is against the FRESH base (origin/<base>), not the clone's frozen local branch", async () => {
    // The base clone's local `<base>` is checked out at clone time and never
    // advanced — every round fetches into refs/remotes/origin/<base>. A
    // diffstat against the local name would count everything the base gained
    // since the clone as the session's own change.
    const gate = new MutationGate(true, join(tmp, "state", "dryrun"), async () => {
      throw new Error("executor must not run in dry-run");
    });
    const adapter = new GitHubAdapter(cfg, fakeMinter, gate, (async () => {
      throw new Error("no direct fetch expected");
    }) as unknown as typeof fetch);
    // The base moves on after the clone: 200 lines in three files.
    for (const f of ["src/a.ts", "src/b.ts", "src/c.ts"])
      commitLines(seed, f, 200, `base grows ${f}`);
    git(seed, "push", "-q", "origin", BASE);
    // The session's branch is off the fresh base with one 4-line change.
    prepareBranch("wip/docs", "docs/readme.md", 4);

    const out = await fileImprovementPr(
      { branch: "wip/docs", title: "t", body: "b", slug: "docs" },
      context(gate, adapter),
    );

    expect(out).toMatchObject({ ok: true, files: 1, lines: 4 });
    expect(git(clone, "rev-parse", BASE).trim()).not.toBe(
      git(clone, "rev-parse", `origin/${BASE}`).trim(),
    );
  });

  it("a branch the session never prepared is a loud rejection, nothing filed", async () => {
    const dryrun = join(tmp, "state", "dryrun");
    const gate = new MutationGate(true, dryrun, async () => {
      throw new Error("executor must not run in dry-run");
    });
    const adapter = new GitHubAdapter(cfg, fakeMinter, gate, (async () => {
      throw new Error("no direct fetch expected");
    }) as unknown as typeof fetch);

    const out = await fileImprovementPr(
      { branch: "wip/nothing", title: "t", body: "b", slug: "nothing" },
      context(gate, adapter),
    );

    expect(out.ok).toBe(false);
    expect(out.reason).toBe(
      "branch 'wip/nothing' does not exist in the reviewed repo's clone — the session never prepared it",
    );
    expect(dryRunIntents(dryrun)).toEqual([]);
    expect(store.filedSince("improvement_pr", "1970-01-01T00:00:00.000Z")).toBe(0);
  });

  it("only a LOCAL branch of the clone is 'the branch the session prepared': a resolvable remote-tracking name is refused, nothing pushed", async () => {
    // `origin/<base>` resolves in the clone and would diff clean against
    // itself — but it is a human's branch, not one the session prepared, and
    // addressing the branch as refs/heads/<name> makes it unreachable here.
    const dryrun = join(tmp, "state", "dryrun");
    const gate = new MutationGate(true, dryrun, async () => {
      throw new Error("executor must not run in dry-run");
    });
    const adapter = new GitHubAdapter(cfg, fakeMinter, gate, (async () => {
      throw new Error("no direct fetch expected");
    }) as unknown as typeof fetch);
    const before = remoteHeads();
    expect(git(clone, "rev-parse", "--verify", `origin/${BASE}`).trim()).toBe(
      before[`refs/heads/${BASE}`],
    );

    const out = await fileImprovementPr(
      { branch: `origin/${BASE}`, title: "t", body: "b", slug: "base" },
      context(gate, adapter),
    );

    expect(out.ok).toBe(false);
    expect(out.reason).toContain(`branch 'origin/${BASE}' does not exist`);
    expect(dryRunIntents(dryrun)).toEqual([]);
    expect(remoteHeads()).toEqual(before);
  });

  // The EOD sweep runs in the companion, whose scratch clone the daemon cannot
  // see (the reviewed checkout it reads is mounted read-only, and the
  // daemon's clone may be on another machine). The branch therefore travels
  // inside the command, as a bundle the daemon fetches into its own clone —
  // where the local-ref check, the diffstat and the gated push then run
  // exactly as for a branch a session made there.
  // MUTATION: ignore payload.bundle — the branch never reaches the clone and
  // the filing is refused as "the session never prepared it".
  it("LIVE: a branch made in another clone arrives as a bundle, and its commit is the one pushed", async () => {
    const gate = new MutationGate(false, join(tmp, "state", "dryrun"), async () => ({
      number: 81,
    }));
    const adapter = new GitHubAdapter(cfg, fakeMinter, gate, (async () => {
      throw new Error("no direct fetch expected");
    }) as unknown as typeof fetch);
    const before = remoteHeads();
    const shape = cloneShape();
    const { sha, bundle } = bundledBranch("bot/improve-handed", "docs/handed.md", 6);
    // Nothing of it is in the daemon's clone yet.
    expect(() => git(clone, "cat-file", "-e", sha)).toThrow();

    const out = await fileImprovementPr(
      { branch: "bot/improve-handed", title: "t", body: "b", slug: "handed", bundle },
      context(gate, adapter),
    );

    expect(out).toMatchObject({ ok: true, pushed: true, files: 1, lines: 6, pr: 81 });
    expect(remoteHeads()).toEqual({ ...before, "refs/heads/bot/improve-handed": sha });
    // The clone's checkout and worktrees are untouched; the branch is a ref.
    expect(cloneShape()).toEqual(shape);
    expect(git(clone, "rev-parse", "refs/heads/bot/improve-handed").trim()).toBe(sha);
  });

  it("a bundle is held to the same checks: a missing branch, a foreign base or the base branch itself is refused, nothing pushed", async () => {
    const dryrun = join(tmp, "state", "dryrun");
    const gate = new MutationGate(true, dryrun, async () => {
      throw new Error("executor must not run in dry-run");
    });
    const adapter = new GitHubAdapter(cfg, fakeMinter, gate, (async () => {
      throw new Error("no direct fetch expected");
    }) as unknown as typeof fetch);
    const before = remoteHeads();
    const baseTip = git(clone, "rev-parse", `refs/heads/${BASE}`).trim();
    const { bundle, scratch } = bundledBranch("wip/one", "docs/one.md", 2);

    // The bundle does not carry the branch the command names.
    const other = await fileImprovementPr(
      { branch: "wip/other", title: "t", body: "b", slug: "other", bundle },
      context(gate, adapter),
    );
    expect(other.ok).toBe(false);
    expect(other.reason).toContain("bundle");

    // A branch cut from history the reviewed repo never had.
    git(scratch, "checkout", "-q", "--orphan", "wip/foreign");
    commitLines(scratch, "docs/foreign.md", 2, "foreign root");
    const base2 = commitLines(scratch, "docs/foreign2.md", 2, "on foreign");
    const out2 = join(tmp, "foreign.bundle");
    git(scratch, "bundle", "create", "-q", out2, `${base2}~1..wip/foreign`);
    const foreign = await fileImprovementPr(
      {
        branch: "wip/foreign",
        title: "t",
        body: "b",
        slug: "foreign",
        bundle: readFileSync(out2).toString("base64"),
      },
      context(gate, adapter),
    );
    expect(foreign.ok).toBe(false);
    expect(foreign.reason).toContain("bundle");

    // The base branch is never a handed-over branch.
    const baseHanded = await fileImprovementPr(
      { branch: BASE, title: "t", body: "b", slug: "base", bundle },
      context(gate, adapter),
    );
    expect(baseHanded.ok).toBe(false);
    expect(baseHanded.reason).toContain("base branch");
    expect(git(clone, "rev-parse", `refs/heads/${BASE}`).trim()).toBe(baseTip);

    expect(dryRunIntents(dryrun)).toEqual([]);
    expect(remoteHeads()).toEqual(before);
    expect(store.filedSince("improvement_pr", "1970-01-01T00:00:00.000Z")).toBe(0);
  });

  it("an option-shaped branch name never reaches git: refused before the first git call, the clone and the remote untouched", async () => {
    // git itself may accept an option-shaped name (`git worktree add … --quiet`
    // makes a detached worktree at HEAD), so the channel refuses it up front.
    const dryrun = join(tmp, "state", "dryrun");
    const gate = new MutationGate(true, dryrun, async () => {
      throw new Error("executor must not run in dry-run");
    });
    const adapter = new GitHubAdapter(cfg, fakeMinter, gate, (async () => {
      throw new Error("no direct fetch expected");
    }) as unknown as typeof fetch);
    const before = remoteHeads();
    const shape = cloneShape();
    const fetched = () => existsSync(join(clone, ".git", "FETCH_HEAD"));
    expect(fetched()).toBe(false);

    for (const branch of ["--quiet", "+wip/docs", `wip/docs:refs/heads/${BASE}`]) {
      const out = await fileImprovementPr(
        { branch, title: "t", body: "b", slug: "opt" },
        context(gate, adapter),
      );
      expect(out.ok, branch).toBe(false);
      expect(out.reason, branch).toContain("bad branch name");
    }
    // No fetch, no worktree, no push: git was never invoked.
    expect(fetched()).toBe(false);
    expect(cloneShape()).toEqual(shape);
    expect(dryRunIntents(dryrun)).toEqual([]);
    expect(remoteHeads()).toEqual(before);
  });
});
