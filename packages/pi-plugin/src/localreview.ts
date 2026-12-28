// The pieces of a local review (`qcr review`) that are not the CLI: what the
// current branch is against its base (read with git, no network), what the
// review will cost, and how its findings read in a terminal. The engine is
// the shared one-shot runner (packages/pi-plugin/src/oneshot.ts); the plan key is the scan's
// (src/setup/scan.ts planKey) so a start must quote the price it was shown.

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import type { PrFileEntry } from "./githubcore.js";
import { normalizeDisposition, recordNumber, recordString } from "./findingkey.js";
import { severityRank } from "./severityrank.js";
import { DOUBT_WORDS } from "./doubtwords.js";
import { planKey } from "./plankey.js";
import { roundAgentModels, type LensTuningMap } from "./lenstuning.js";
import {
  moveToCredentialed,
  refusalText,
  splitProvider,
  type ModelRoute,
  type ProviderInventory,
  type RouteSurface,
  type SkippedLogin,
} from "./modelroute.js";
import { splitModelSpec, TIER_LEVELS, type ModelsConfig } from "./reviewconfig.js";
import { foldTier, PASS_TIER_ORDER, type PassTier } from "./types.js";
import { parseUnifiedDiff } from "./diffinput.js";
import { nodeExec, runOrThrow } from "./execfn.js";
import { REVIEW_SCHEMA_VERSION, reviewVersionFor, toReviewNative, toReviewV1 } from "./contract.js";
import { MEASURED } from "./measured.js";

/** A git command's stdout, trimmed; throws with git's own words. */
function git(
  cwd: string,
  args: readonly string[],
  opts: { env?: Record<string, string>; input?: string; raw?: boolean } = {},
): string {
  const out = execFileSync("git", [...args], {
    cwd,
    encoding: "utf8",
    ...(opts.env ? { env: { ...process.env, ...opts.env } } : {}),
    ...(opts.input !== undefined ? { input: opts.input } : {}),
    stdio: [opts.input !== undefined ? "pipe" : "ignore", "pipe", "pipe"],
    maxBuffer: 256 * 1024 * 1024,
  });
  return opts.raw ? out : out.trim();
}

/** How long one git step of building a review tree may take. */
const TREE_GIT_TIMEOUT_MS = 10 * 60_000;

/** A git command run as a child the event loop waits on (a clone or checkout
 * of a large repo takes a while, and the caller's stop must be heard while it
 * runs); throws with git's own words, or the signal's AbortError. */
async function gitAsync(
  cwd: string,
  args: readonly string[],
  opts: { input?: string; signal?: AbortSignal } = {},
): Promise<string> {
  const res = await runOrThrow(nodeExec, "git", [...args], {
    cwd,
    timeoutMs: TREE_GIT_TIMEOUT_MS,
    ...(opts.input !== undefined ? { input: opts.input } : {}),
    ...(opts.signal ? { signal: opts.signal } : {}),
  });
  return res.stdout.trim();
}

function tryGit(cwd: string, args: readonly string[]): string | null {
  try {
    return git(cwd, args);
  } catch {
    return null;
  }
}

// ---- the target ---------------------------------------------------------------

/** The current branch against its base, as the round order takes a target. */
export interface BranchTarget {
  /** `owner/name` from the origin remote, else `local/<directory>`. */
  repo: string;
  branch: string;
  base: string;
  headSha: string;
  baseSha: string;
  mergeBase: string;
  files: PrFileEntry[];
  /** Added plus deleted lines over the diff. */
  lines: number;
  /** Set when the target is the uncommitted working tree: the tree object of
   * HEAD plus every uncommitted edit (the person's index is never touched),
   * and the binary patch from HEAD to it. The tree's objects live only in a
   * scratch store that is gone once the target is resolved, so the patch is
   * what later builds the review tree. */
  uncommitted?: { treeSha: string; patch: string };
  /** Set when the target is a unified diff handed in (`--diff`): there is no
   * branch and no head, so `headSha` is a hash of the diff's text. */
  diff?: { patch: string };
}

export type BranchResolution = { ok: true; target: BranchTarget } | { ok: false; error: string };

const STATUS: Record<string, string> = { A: "added", D: "removed", M: "modified" };

/** The base to review against: `--base`, else origin's default branch, else
 * `main`, else `master`. */
function baseOf(cwd: string, asked: string | undefined): string | null {
  const exists = (ref: string): boolean =>
    tryGit(cwd, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]) !== null;
  if (asked !== undefined) return exists(asked) ? asked : null;
  const origin = tryGit(cwd, ["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"]);
  if (origin && exists(origin)) return origin;
  for (const c of ["main", "master"]) if (exists(c)) return c;
  return null;
}

/** The files and changed-line count between two trees (or commits). */
function diffFiles(
  cwd: string,
  from: string,
  to: string,
  env?: Record<string, string>,
): { files: PrFileEntry[]; lines: number } {
  // -z: NUL-terminated records with the paths verbatim, never C-quoted.
  const numstat = git(cwd, ["diff", "--no-renames", "-z", "--numstat", from, to], {
    env,
    raw: true,
  });
  const names = new Map<string, string>();
  const nameFields = git(cwd, ["diff", "--no-renames", "-z", "--name-status", from, to], {
    env,
    raw: true,
  }).split("\0");
  for (let i = 0; i + 1 < nameFields.length; i += 2)
    names.set(nameFields[i + 1]!, STATUS[nameFields[i]![0]!] ?? "modified");
  const files: PrFileEntry[] = [];
  let lines = 0;
  for (const l of numstat.split("\0").filter(Boolean)) {
    const [a, d, ...p] = l.split("\t");
    const path = p.join("\t");
    const binary = a === "-";
    const additions = binary ? 0 : Number(a);
    const deletions = binary ? 0 : Number(d);
    lines += additions + deletions;
    const patch = binary
      ? undefined
      : git(cwd, ["diff", "--no-renames", from, to, "--", path], { env });
    files.push({
      filename: path,
      additions,
      deletions,
      status: names.get(path) ?? "modified",
      ...(patch ? { patch } : {}),
    });
  }
  return { files, lines };
}

/** `owner/name` from the origin remote, or null when there is none. */
export function originRepo(cwd: string): string | null {
  const origin = tryGit(cwd, ["remote", "get-url", "origin"]);
  const m = origin?.match(/[:/]([^/:]+\/[^/]+?)(?:\.git)?\/?$/);
  return m ? m[1]! : null;
}

/** `owner/name` from the origin remote, else `local/<directory>`. */
function repoName(cwd: string): string {
  const top = tryGit(cwd, ["rev-parse", "--show-toplevel"]) ?? cwd;
  return originRepo(cwd) ?? `local/${basename(resolve(top))}`;
}

/** The repository check both resolvers start with: `cwd` is a work tree and
 * HEAD names a commit. */
function admitRepo(cwd: string): { ok: true; headSha: string } | { ok: false; error: string } {
  if (tryGit(cwd, ["rev-parse", "--is-inside-work-tree"]) !== "true")
    return { ok: false, error: `${cwd} is not a git repository` };
  const headSha = tryGit(cwd, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]);
  if (headSha === null) return { ok: false, error: "the repository has no commits yet" };
  return { ok: true, headSha };
}

/** How a branch target is read: `head` names the branch (or commit) to
 * review instead of HEAD; `uncommitted` adds the working tree's uncommitted
 * edits on top of HEAD's commits, as one review (`snapshotWorkTree`, its
 * scratch store under `scratchParent`). */
export interface BranchOptions {
  head?: string;
  uncommitted?: boolean;
  scratchParent?: string;
}

export function resolveBranch(
  cwd: string,
  asked?: string,
  o: BranchOptions = {},
): BranchResolution {
  const admitted = admitRepo(cwd);
  if (!admitted.ok) return admitted;
  let headSha = admitted.headSha;
  if (o.head !== undefined) {
    const named = tryGit(cwd, ["rev-parse", "--verify", "--quiet", `${o.head}^{commit}`]);
    if (named === null)
      return { ok: false, error: `${o.head} is not a branch or commit in this repository` };
    headSha = named;
  }
  const headRef = o.head ?? "HEAD";
  const base = baseOf(cwd, asked);
  if (base === null)
    return {
      ok: false,
      error:
        asked !== undefined
          ? `base ${asked} is not a commit in this repository`
          : "no base to review against: no origin default branch, main or master — pass --base REF",
    };
  const baseSha = git(cwd, ["rev-parse", `${base}^{commit}`]);
  const mergeBase = tryGit(cwd, ["merge-base", base, headRef]);
  if (mergeBase === null)
    return {
      ok: false,
      error: `${headRef} and ${base} share no history, so there is no branch to review`,
    };
  const branch = o.head ?? tryGit(cwd, ["rev-parse", "--abbrev-ref", "HEAD"]) ?? "HEAD";
  // The working tree's edits ride on HEAD only: a named branch is its commits.
  if (o.uncommitted && o.head === undefined) {
    const snap = snapshotWorkTree(cwd, headSha, mergeBase, o.scratchParent);
    if (snap.edited) {
      if (snap.files.length === 0)
        return {
          ok: false,
          error: `nothing to review: ${branch} has no changes against ${base}, committed or not`,
        };
      return {
        ok: true,
        target: {
          repo: repoName(cwd),
          branch,
          base,
          headSha,
          baseSha,
          mergeBase,
          files: snap.files,
          lines: snap.lines,
          uncommitted: { treeSha: snap.treeSha, patch: snap.patch },
        },
      };
    }
  }
  const { files, lines } = diffFiles(cwd, mergeBase, headSha);
  if (files.length === 0)
    return {
      ok: false,
      error: `nothing to review: ${branch} has no changes against ${base}${o.uncommitted && o.head === undefined ? ", committed or not" : ""}`,
    };
  return {
    ok: true,
    target: {
      repo: repoName(cwd),
      branch,
      base,
      headSha,
      baseSha,
      mergeBase,
      files,
      lines,
    },
  };
}

/** The working tree as one tree object: HEAD plus every uncommitted edit
 * (staged, unstaged and new files, not ignored), built in a throwaway index
 * whose objects go to a throwaway store borrowing the repo's as an alternate,
 * so nothing is written into the reviewed repository and a read-only checkout
 * works. `files` are the tree against `from`; `patch` is the binary patch
 * from HEAD to it (empty when the tree is HEAD's, `edited` false). The scratch
 * store goes under `scratchParent` (default: the OS temp dir) and is gone
 * when this returns. */
function snapshotWorkTree(
  cwd: string,
  headSha: string,
  from: string,
  scratchParent?: string,
): { treeSha: string; files: PrFileEntry[]; lines: number; patch: string; edited: boolean } {
  if (scratchParent !== undefined) mkdirSync(scratchParent, { recursive: true });
  const scratch = mkdtempSync(join(scratchParent ?? tmpdir(), "qcr-snap-"));
  try {
    const objects = join(scratch, "objects");
    mkdirSync(objects);
    const commonDir = resolve(cwd, git(cwd, ["rev-parse", "--git-common-dir"]));
    const env = {
      GIT_INDEX_FILE: join(scratch, "index"),
      GIT_OBJECT_DIRECTORY: objects,
      GIT_ALTERNATE_OBJECT_DIRECTORIES: join(commonDir, "objects"),
    };
    const top = git(cwd, ["rev-parse", "--show-toplevel"]);
    // Start from the person's own index (copied, never touched): its cached
    // stat data keeps `add -A` from re-hashing every unchanged file, and git
    // refreshes the mtime of each object it writes again, even one that sits
    // in the alternate store. An index that is absent or unreadable falls back
    // to HEAD's tree.
    const index = resolve(cwd, git(cwd, ["rev-parse", "--git-path", "index"]));
    try {
      copyFileSync(index, env.GIT_INDEX_FILE);
      // git re-hashes a file whose stat matches its entry only while the index
      // file is no newer than that entry (the racy check): the copy keeps the
      // original's mtime, a microsecond earlier, or a same-size edit made in
      // the tick of the last index write would be read as unchanged
      const t = (Math.floor(statSync(index).mtimeMs * 1000) - 1) / 1e6;
      utimesSync(env.GIT_INDEX_FILE, t, t);
    } catch {
      git(top, ["read-tree", headSha], { env });
    }
    git(top, ["add", "-A"], { env });
    const treeSha = git(top, ["write-tree"], { env });
    const edited = treeSha !== git(cwd, ["rev-parse", `${headSha}^{tree}`]);
    const { files, lines } = diffFiles(cwd, from, treeSha, env);
    const patch = edited
      ? git(cwd, ["diff", "--binary", "--no-renames", headSha, treeSha], { env, raw: true })
      : "";
    return { treeSha, files, lines, patch, edited };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

/** The uncommitted working tree against HEAD: staged, unstaged and new
 * (untracked, not ignored) files, read without touching the person's index or
 * files (the snapshot is `snapshotWorkTree`'s). */
export function resolveUncommitted(
  cwd: string,
  o: { scratchParent?: string } = {},
): BranchResolution {
  const head = admitRepo(cwd);
  if (!head.ok) return head;
  const headSha = head.headSha;
  const snap = snapshotWorkTree(cwd, headSha, headSha, o.scratchParent);
  const { treeSha, files, lines, patch } = snap;
  if (files.length === 0)
    return { ok: false, error: "nothing to review: the working tree has no uncommitted changes" };
  const branch = tryGit(cwd, ["rev-parse", "--abbrev-ref", "HEAD"]) ?? "HEAD";
  return {
    ok: true,
    target: {
      repo: repoName(cwd),
      branch,
      base: "HEAD",
      headSha,
      baseSha: headSha,
      mergeBase: headSha,
      files,
      lines,
      uncommitted: { treeSha, patch },
    },
  };
}

/** A unified diff handed in, as a target. The repository around `cwd` is not
 * needed: when there is one it is only named (the repo, for the report), never
 * written to. */
export function resolveDiff(cwd: string, text: string): BranchResolution {
  const { files, lines } = parseUnifiedDiff(text);
  if (files.length === 0)
    return { ok: false, error: "nothing to review: no file changes were found in the diff" };
  const id = createHash("sha1").update(text).digest("hex");
  const inRepo = tryGit(cwd, ["rev-parse", "--is-inside-work-tree"]) === "true";
  return {
    ok: true,
    target: {
      repo: inRepo ? repoName(cwd) : "local/diff",
      branch: "diff",
      base: "diff",
      headSha: id,
      baseSha: id,
      mergeBase: id,
      files,
      lines,
      diff: { patch: text },
    },
  };
}

/** The review's tree for a diff target: a plain directory, never a git
 * worktree, so a read-only checkout is enough and nothing is written to its
 * git dir. With a repository around `cwd` the tree starts as a copy of HEAD
 * (`git archive`, a read) and the diff is applied on top when it applies;
 * otherwise, or when it does not, the tree is the HEAD copy (or empty) and
 * the review reads the changes from the diff itself. Returns a warning when
 * the diff did not apply. The HEAD archive is staged beside `dir`. */
export function addDiffTree(cwd: string, dir: string, t: BranchTarget): string | null {
  mkdirSync(dir, { recursive: true });
  const top = tryGit(cwd, ["rev-parse", "--show-toplevel"]);
  const head =
    top === null ? null : tryGit(top, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]);
  if (top === null || head === null) return null;
  const scratch = mkdtempSync(join(dirname(resolve(dir)), ".qcr-diff-"));
  try {
    const tarball = join(scratch, "head.tar");
    git(top, ["archive", "--format=tar", "-o", tarball, head]);
    execFileSync("tar", ["-xf", tarball, "-C", dir], { stdio: "ignore" });
    if (!t.diff) return null;
    try {
      // the ceiling keeps git from finding a repository above the scratch tree
      git(dir, ["apply", "--whitespace=nowarn"], {
        input: t.diff.patch,
        env: { GIT_CEILING_DIRECTORIES: dirname(resolve(dir)) },
      });
      return null;
    } catch {
      return "the diff does not apply to this repository's HEAD, so the repository is context only and the review reads the changes from the diff";
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

/** The review's tree for an uncommitted target: HEAD, then the edits on top,
 * committed inside the throwaway checkout so the snapshot has a commit the
 * instructions can name (`git diff <merge-base> <snapshot>` then holds the
 * edits and new files too). Returns that commit, or `t.headSha` when there
 * were no edits. `commit-tree`, not `commit`: no hook runs and nothing is
 * signed. */
export async function addUncommittedTree(
  cwd: string,
  dir: string,
  t: BranchTarget,
  o: { signal?: AbortSignal } = {},
): Promise<string> {
  await addReviewTree(cwd, dir, t.headSha, o);
  if (!t.uncommitted?.patch) return t.headSha;
  const signal = o.signal ? { signal: o.signal } : {};
  await gitAsync(dir, ["apply", "--index", "--whitespace=nowarn"], {
    input: t.uncommitted.patch,
    ...signal,
  });
  const tree = await gitAsync(dir, ["write-tree"], signal);
  const snapshot = await gitAsync(
    dir,
    [
      "-c",
      "user.name=quickreview",
      "-c",
      "user.email=quickreview@localhost",
      "commit-tree",
      "--no-gpg-sign",
      tree,
      "-p",
      t.headSha,
      "-m",
      "quickreview: the uncommitted changes under review",
    ],
    signal,
  );
  await gitAsync(dir, ["update-ref", "--no-deref", "HEAD", snapshot], signal);
  return snapshot;
}

/** A throwaway detached checkout of `sha`, for the review to read. A shared
 * clone, not a worktree: its objects come from the repository by alternates, so
 * nothing is written into the reviewed repo's .git (the wrapper and the Action
 * mount it read-only), and the tree is still a git checkout the lenses can ask. */
export async function addReviewTree(
  cwd: string,
  dir: string,
  sha: string,
  o: { signal?: AbortSignal } = {},
): Promise<void> {
  const common = git(cwd, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
  const signal = o.signal ? { signal: o.signal } : {};
  await gitAsync(cwd, ["clone", "--quiet", "--shared", "--no-checkout", common, dir], signal);
  await gitAsync(dir, ["checkout", "--quiet", "--detach", sha], signal);
}

export function removeReviewTree(_cwd: string, dir: string): void {
  rmSync(dir, { recursive: true, force: true });
}

// ---- the repo's settings and the price -----------------------------------------------

/** The three rates an estimate is made of. */
export interface ReviewRates {
  /** Dollars a review costs before any lens runs. */
  usd_base: number;
  /** Dollars one planned lens costs, whatever the diff. */
  usd_per_lens: number;
  /** Dollars the diff adds per thousand changed lines, once, not per lens. */
  usd_per_kline: number;
}

/** What a repo has decided about local reviews, kept in its git dir (never
 * tracked, never shared): the estimate under which a review starts without
 * asking, the spend at which a review with no estimate stops, and, when the
 * repo has measured its own, the three rates of the estimate. */
export interface ReviewSettings extends Partial<ReviewRates> {
  auto_limit_usd: number;
  /** Where a review on a model with no measured estimate stops, unless the
   * run names its own stop (`--limit`). */
  unmeasured_limit_usd: number;
}

/** The defaults hold no rate: the fitted estimate is data about one measured
 * model (measured.ts `MEASURED`), and a repo's own rates are the repo's to
 * state. `unmeasured_limit_usd` lets 97% of the recorded reviews finish at
 * up to three times what they cost on the measured model, and caps a
 * surprise at about six average reviews. */
export const DEFAULT_REVIEW_SETTINGS: ReviewSettings = {
  auto_limit_usd: 2,
  unmeasured_limit_usd: 15,
};

const RATE_KEYS = ["usd_base", "usd_per_lens", "usd_per_kline"] as const;

/** A review stops hard at this many times its estimate. The estimate is the
 * expected cost, so stopping at it would cut about half the reviews short. */
export const HARD_STOP_FACTOR = 2;

export const SETTINGS_GIT_PATH = "qcr-review.json";

export function settingsPath(cwd: string): string | null {
  const p = tryGit(cwd, ["rev-parse", "--git-path", SETTINGS_GIT_PATH]);
  return p === null ? null : resolve(cwd, p);
}

/** The repo's settings over the defaults. A key that is not a positive number
 * is ignored, so a typo never turns the limit off. */
export function loadReviewSettings(cwd: string): ReviewSettings {
  const out: ReviewSettings = { ...DEFAULT_REVIEW_SETTINGS };
  const path = settingsPath(cwd);
  if (path === null || !existsSync(path)) return out;
  try {
    const raw = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
    const keys: Array<keyof ReviewSettings> = [
      ...(Object.keys(DEFAULT_REVIEW_SETTINGS) as Array<keyof ReviewSettings>),
      ...RATE_KEYS,
    ];
    for (const k of keys) {
      const v = raw[k];
      if (typeof v === "number" && Number.isFinite(v) && v > 0) out[k] = v;
    }
  } catch {
    // unreadable settings are the defaults
  }
  return out;
}

/** The repo's own rates, which price a review on any model; null when the
 * repo sets none. A rate it leaves out is the measured one. */
export function repoRates(s: ReviewSettings): ReviewRates | null {
  if (RATE_KEYS.every((k) => s[k] === undefined)) return null;
  return {
    usd_base: s.usd_base ?? MEASURED.usd_base,
    usd_per_lens: s.usd_per_lens ?? MEASURED.usd_per_lens,
    usd_per_kline: s.usd_per_kline ?? MEASURED.usd_per_kline,
  };
}

/** The estimated cost of reviewing `lines` changed lines with `lenses` lenses:
 * a base, a fixed cost per lens and one term for the diff. Rounded UP to the
 * cent shown. */
export function priceReview(lenses: number, lines: number, s: ReviewRates): number {
  const usd = s.usd_base + s.usd_per_lens * lenses + (s.usd_per_kline * lines) / 1000;
  return Math.max(0.01, Math.ceil(usd * 100 - 1e-9) / 100);
}

/** The most a review may spend before it is stopped, from its estimate. */
export function hardStopFor(estimateUsd: number): number {
  return Math.ceil(estimateUsd * HARD_STOP_FACTOR * 100 - 1e-9) / 100;
}

/** What a start must quote: change the branch, the plan, the price or the
 * models the run is on and the key moves. */
export function reviewKey(parts: {
  headSha: string;
  baseSha: string;
  lenses: readonly string[];
  lines: number;
  cap_usd: number;
  /** The model specs the run will use (`runModels`): the main session's and
   * each planned lens's, level included. Their order and repeats say nothing,
   * so the key reads them sorted and distinct. */
  models: readonly string[];
  /** A delta review: the head it reviews from. */
  since?: string;
  /** `billedKey` (plankey.ts). */
  when_billed?: "go";
}): string {
  return planKey({
    ...parts,
    models: [...new Set(parts.models)].sort(),
    cap: Math.round(parts.cap_usd * 100),
  });
}

// ---- the models a run is on ----------------------------------------------------------

/** What a spec is resolved against: the run's route (null: none resolved) and
 * the providers pi has a usable credential for. */
export interface RunRoute {
  route: ModelRoute | null;
  inventory: readonly ProviderInventory[];
  /** The remembered provider: it breaks a tie between unrelated candidates
   * when a spec moves off a provider with no credential. */
  prefer?: string;
  /** The stored logins left out as too short for the run: a spec on one of
   * their providers is not moved, since the run refuses it as such. */
  skipped?: readonly SkippedLogin[];
}

/**
 * A model spec as it will run (engine/pisdk.ts `resolveModel` decides the
 * same way at the start). One that names no model runs on the route, at
 * its own level, else at `level`. One whose provider has no credential here
 * runs on the provider the route's own rule moves it to
 * (modelroute.ts `moveToCredentialed`), and stays as written where that rule
 * has no answer or the provider's login was left out as too short: the run
 * refuses it then. With nothing to resolve against (`on` null, or no route
 * for a spec that names no model) the spec stays as written, so what is not
 * known is never filled in.
 */
export function specAsRun(spec: string, on: RunRoute | null, level?: string | null): string {
  const { model, thinking } = splitModelSpec(spec);
  if (model === "") {
    const at = thinking ?? level ?? null;
    return `${on?.route?.spec ?? ""}${at ? `:${at}` : ""}`;
  }
  if (on === null) return spec;
  const named = splitProvider(model);
  if (named === null || on.inventory.some((e) => e.provider === named.provider)) return spec;
  // A login that exists and is too short is refused as such, never moved.
  if (on.skipped?.some((l) => l.provider === named.provider)) return spec;
  const move = moveToCredentialed(
    { provider: named.provider, id: named.rest },
    on.inventory,
    on.prefer,
  );
  if (move === null || !("provider" in move)) return spec;
  return `${move.provider}/${named.rest}${thinking ? `:${thinking}` : ""}`;
}

/** The tier a built agent's name ends in (`pass-x--deep`), in either spelling. */
function tierOfAgent(agent: string): PassTier | undefined {
  const at = agent.lastIndexOf("--");
  return at < 0 ? undefined : foldTier(agent.slice(at + 2));
}

/**
 * The models one run is on: the main session's spec, each tier's, and every
 * spec the run will use (the main session's and each planned lens's), all as
 * they will run (`specAsRun`). A lens's spec is the one its built agent
 * carries (`roundAgentModels`, else its tier's).
 */
export function runModels(
  cfg: {
    models: Pick<ModelsConfig, "model" | "tiers" | "effort_max" | "pass_tiers" | "pass_models">;
    lenses?: LensTuningMap | undefined;
    review: { sweep_light_tier?: "" | PassTier };
  },
  lenses: readonly string[],
  on: RunRoute | null,
): { main: string; tiers: Record<PassTier, string>; all: string[] } {
  const main = specAsRun(cfg.models.model, on, on?.route?.thinking);
  const tiers = Object.fromEntries(
    PASS_TIER_ORDER.map((tier) => [tier, specAsRun(cfg.models.tiers[tier], on, TIER_LEVELS[tier])]),
  ) as Record<PassTier, string>;
  const variants = roundAgentModels(cfg);
  const ofLens = (agent: string): string => {
    const tier = tierOfAgent(agent);
    const spec = variants[agent] ?? (tier !== undefined ? cfg.models.tiers[tier] : "");
    return specAsRun(spec, on, tier !== undefined ? TIER_LEVELS[tier] : null);
  };
  return { main, tiers, all: [...new Set([main, ...lenses.map(ofLens)])].sort() };
}

/** The stored logins a run's specs (each as it will run, `runModels`) lean
 * on that were left out as too short for the run: a tier or a lens the
 * config pins to such a provider would fail when its session is opened, so
 * the run is refused before anything starts. A provider that still has a
 * credential here (an environment key beside the short login) is not one of
 * them: its sessions open on that credential, as the route itself resolved.
 * Empty when there are none. */
export function tooShortFor(specs: readonly string[], on: RunRoute | null): SkippedLogin[] {
  const skipped = on?.skipped ?? [];
  if (skipped.length === 0) return [];
  const providers = new Set<string>();
  for (const spec of specs) {
    const named = splitProvider(splitModelSpec(spec).model);
    if (named !== null) providers.add(named.provider);
  }
  const held = new Set((on?.inventory ?? []).map((e) => e.provider));
  return skipped.filter((l) => providers.has(l.provider) && !held.has(l.provider));
}

// ---- the contract a caller reads -----------------------------------------------------

/** Why contract 1 cannot carry a review that has no estimate, in the words
 * its caller prints. `measured` is a spec the caller could run on to get one
 * (measured.ts `measuredSpec`); null when no credentialed provider serves it. */
export function contractOneNoPrice(spec: string, measured: string | null): string {
  return (
    `this review would run on ${spec === "" ? "a model" : spec}, which has no measured price, and contract 1 cannot say so. ` +
    `Update the QuickReview skills (qcr plugin install)` +
    (measured !== null ? `, or run on a measured model: --model ${measured}` : "") +
    "."
  );
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** What a version-2 reader is told of a result an older qcr stored under
 * version 1, whose preview lacks what version 2 states (`toReviewNative`). */
export const OLDER_RESULT_REFUSAL =
  "this review's result was written by an older qcr in review schema 1, and its preview " +
  "names no model, alternatives, tiers or price_basis, which version 2 states: read it " +
  "with `qcr --schema 1`";

/**
 * A review payload as the caller's contract reads it (contract.ts): under the
 * code's own version for a caller that named none or the current one; for
 * contract 1 the projection, which exists only while every estimate in the
 * payload is a number. A payload contract 1 cannot carry is never printed
 * under it: the caller gets a refusal in contract 1's own shape instead,
 * `{ schema_version: 1, ok: false, errors }` (a detached run's status keeps
 * its own fields and loses the result), and `refused` holds the words. With
 * no model route behind the preview the words are the login refusal, which
 * the host skills key on; otherwise they say the review has no measured
 * price. The same holds the other way round: a result an older qcr stored
 * under version 1 is never restamped into a version 2 its preview does not
 * satisfy (`toReviewNative`); its version-2 reader is refused in version 2's
 * shape, with `OLDER_RESULT_REFUSAL`.
 */
export function reviewForContract(
  contract: number | undefined,
  payload: Record<string, unknown>,
  surface: RouteSurface = "app",
): { data: Record<string, unknown>; refused: string | null } {
  const wrapped = isRecord(payload["result"]) ? payload["result"] : payload;
  /** The refusal in the payload's place: a status keeps what it says of the
   * run, a review's own payload keeps nothing. */
  const refusing = (version: number, refused: string) => {
    const { schema_version: _was, result: _result, preview: _preview, ...own } = payload;
    const kept = wrapped === payload ? {} : own;
    return { data: { schema_version: version, ...kept, ok: false, errors: [refused] }, refused };
  };
  if (reviewVersionFor(contract) !== 1) {
    const native = toReviewNative(payload);
    return native !== null
      ? { data: native, refused: null }
      : refusing(REVIEW_SCHEMA_VERSION, OLDER_RESULT_REFUSAL);
  }
  const projected = toReviewV1(payload);
  if (projected !== null) return { data: projected, refused: null };
  const preview = isRecord(wrapped["preview"]) ? wrapped["preview"] : {};
  const model = preview["model"];
  const spec = isRecord(model) && typeof model["spec"] === "string" ? model["spec"] : "";
  // "unknown" is the one basis with no model route behind it.
  const refused =
    preview["price_basis"] === "unknown"
      ? refusalText({ code: "no-credential" }, surface)
      : contractOneNoPrice(spec, null);
  return refusing(1, refused);
}

// ---- the findings in a terminal ------------------------------------------------------

export interface TerminalFinding {
  path: string | null;
  line: number | null;
  severity: string;
  title: string;
  lens: string | null;
}

/** A candidate the validator doubted: never a finding, listed apart with
 * the validator's word and reason. Its title is the candidate's own (or its
 * evidence's first line), never the refutation. */
export interface DoubtedFinding extends TerminalFinding {
  word: string | null;
  reason: string | null;
}

/** Dispositions that never reach a reader as findings: the review's own
 * kills, and a candidate the validator doubted ("may not be valid", never
 * posted — findingkey.ts), which `doubtedFindings` lists apart. */
const HIDDEN = new Set(["killed", "withheld", "merged", "folded", "conceded", "doubted"]);

/** A raw record's entries: `findings`, else the `candidates` alias. */
function recordEntriesOf(record: unknown): Array<Record<string, unknown>> {
  return record !== null &&
    typeof record === "object" &&
    Array.isArray((record as { findings?: unknown }).findings)
    ? ((record as { findings: unknown[] }).findings as Array<Record<string, unknown>>)
    : record !== null &&
        typeof record === "object" &&
        Array.isArray((record as { candidates?: unknown }).candidates)
      ? ((record as { candidates: unknown[] }).candidates as Array<Record<string, unknown>>)
      : [];
}

/** The severity a reader sees, with its rank on the scale (undefined off it). */
function readerSeverity(raw: unknown): { severity: string; rank: number | undefined } {
  const sev = typeof raw === "string" ? raw.trim() : "";
  const rank = severityRank(sev);
  return {
    rank,
    severity:
      rank === undefined ? "other" : sev.toUpperCase() === "NIT" ? "nit" : sev.toUpperCase(),
  };
}

/** The candidates the validator doubted, in record order. A validity veto
 * recorded as a kill is a doubt too, as the findings record parser folds it
 * (findingsrecord.ts). */
export function doubtedFindings(record: unknown): DoubtedFinding[] {
  const out: DoubtedFinding[] = [];
  const str = recordString;
  for (const e of recordEntriesOf(record)) {
    if (e === null || typeof e !== "object") continue;
    const d = normalizeDisposition(e["disposition"]);
    const word = str(e["word"]) ?? str(e["reason_word"]);
    const vetoed = d === "killed" && word !== null && DOUBT_WORDS.includes(word.toLowerCase());
    if (d !== "doubted" && !vetoed) continue;
    const evidence = str(e["evidence"])?.split("\n")[0]?.trim() ?? "";
    out.push({
      path: str(e["path"]),
      line: recordNumber(e["line"]),
      severity: readerSeverity(e["severity"]).severity,
      title:
        str(e["title"]) ??
        (evidence === ""
          ? "(untitled candidate)"
          : evidence.length > 120
            ? `${evidence.slice(0, 119)}…`
            : evidence),
      lens: str(e["lens"]) ?? str(e["name"]),
      word,
      reason: str(e["reason"]),
    });
  }
  return out;
}

/** The findings a reader sees, grouped by severity, worst first (P0 … nit;
 * a spelling outside the scale after them, as "other"). */
export function groupFindings(record: unknown): Record<string, TerminalFinding[]> {
  const entries = recordEntriesOf(record);
  const rows: Array<TerminalFinding & { rank: number }> = [];
  for (const e of entries) {
    if (e === null || typeof e !== "object") continue;
    if (HIDDEN.has(normalizeDisposition(e["disposition"]))) continue;
    const { severity, rank } = readerSeverity(e["severity"]);
    const str = recordString;
    rows.push({
      rank: rank ?? 99,
      path: str(e["path"]),
      line: recordNumber(e["line"]),
      severity,
      title: str(e["title"]) ?? str(e["reason"]) ?? "(untitled finding)",
      lens: str(e["lens"]) ?? str(e["name"]),
    });
  }
  rows.sort((a, b) => a.rank - b.rank);
  const out: Record<string, TerminalFinding[]> = {};
  for (const { rank: _r, ...f } of rows) (out[f.severity] ??= []).push(f);
  return out;
}

export function renderGrouped(groups: Record<string, TerminalFinding[]>): string[] {
  const lines: string[] = [];
  for (const [sev, list] of Object.entries(groups)) {
    lines.push(`${sev} (${list.length})`);
    for (const f of list) {
      const where = f.path ? `${f.path}${f.line !== null ? `:${f.line}` : ""}` : "(no location)";
      lines.push(`  ${where}  ${f.title}`);
    }
  }
  return lines;
}

/** The heading of the doubted candidates' section, terminal and markdown alike. */
export const doubtedHeading = (n: number): string =>
  `Doubted by the validator (${n}) — may not be valid`;

/** The validator's word and reason, as a doubted candidate's line ends. */
export const doubtWhy = (d: DoubtedFinding): string =>
  [d.word, d.reason].filter((x): x is string => x !== null).join(": ");

/** The doubted candidates after the severity groups, outside their count:
 * nothing when there are none. */
export function renderDoubted(doubted: readonly DoubtedFinding[]): string[] {
  if (doubted.length === 0) return [];
  return [
    "",
    doubtedHeading(doubted.length),
    ...doubted.map((d) => {
      const where = d.path ? `${d.path}${d.line !== null ? `:${d.line}` : ""}` : "(no location)";
      const why = doubtWhy(d);
      return `  ${where}  ${d.title}${why ? ` (${why})` : ""}`;
    }),
  ];
}
