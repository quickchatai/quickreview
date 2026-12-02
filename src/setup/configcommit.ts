// Committing setup's profile writes when the config home is a git repo.
//
// Why a request and not a commit. Setup's tools run in the companion
// container, which mounts only `profiles/` and `portrait/` of the config home
// — never the home whole, because it holds `secrets/` (root rule 8) — so the
// home's `.git` is out of its reach by design. A profile write therefore
// leaves a request in the state home
// (`setup/commits/<id>.request.json`: the paths it wrote and a message), and
// the operator's own machine carries it out: the TUI on its config-mirror
// timer, and `qcr setup commit`. The answer lands beside it
// (`<id>.result.json`), where the companion's `setup_profile` reads it.
//
// What it will commit, and where. Only paths under `profiles/` — the request
// is data the container wrote, so a path is checked before git ever sees it
// (no `..`, no absolute path, nothing else in the home) — and only in a config
// home that is its own repository: a home that merely sits inside a bigger
// one (a dotfiles repo over `~/.config`) is reported, not committed into.
// New requests commit exact snapshotted bytes through a private index; legacy
// requests use `git commit -- <paths>`. Nothing else staged in the home —
// least of all `secrets/` — rides along. Not a repo is an ordinary
// answer ("not-a-repo"), not a failure: a config home is a git repo only if
// the operator made it one.
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  readlinkSync,
  closeSync,
  copyFileSync,
  openSync,
  mkdtempSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { PROFILES_DIR } from "../install.js";

/** Where requests and results live, relative to the state home. */
export const COMMITS_DIR = "setup/commits";

export interface CommitRequest {
  id: string;
  requested_at: string;
  profile: string;
  /** Config-home-relative paths the write touched. */
  paths: string[];
  message: string;
  /** The exact bytes this request asked the host to commit. Legacy requests
   * omit these and retain their original input contract. */
  hashes?: Record<string, string>;
}

export function profileContentHash(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

export type CommitState = "committed" | "nothing-to-commit" | "not-a-repo" | "refused" | "failed";

export interface CommitResult {
  id: string;
  at: string;
  state: CommitState;
  /** The commit, when one was made. */
  sha?: string;
  detail: string;
}

export const requestFile = (id: string): string => `${COMMITS_DIR}/${id}.request.json`;
export const resultFile = (id: string): string => `${COMMITS_DIR}/${id}.result.json`;

/** A commit id: a plain, sortable token (it names two files and a replay
 * baseline). Millisecond resolution, and `taken` — does a request or result
 * already carry this id? — moves a same-instant write to `_2`, `_3`, … so two
 * writes never share one id (a shared id would replace the first write's
 * baseline and let the second be skipped as already answered). */
export function commitId(
  now: Date,
  profile: string,
  taken: (id: string) => boolean = () => false,
): string {
  const stamp = now.toISOString().replace(/[-:.]/g, "").replace("T", "-").slice(0, 18);
  for (let n = 1; ; n++) {
    const id = `${stamp}${n === 1 ? "" : `_${n}`}-${profile}`;
    if (!taken(id)) return id;
  }
}

/** Why a requested path is not one this may commit, or null when it is. */
export function refusePath(path: unknown): string | null {
  if (typeof path !== "string" || path === "") return "a path is not a non-empty string";
  if (path.startsWith("/") || path.split("/").some((s) => s === ".." || s === "." || s === ""))
    return `${JSON.stringify(path)} is not a plain relative path`;
  if (!path.startsWith(`${PROFILES_DIR}/`))
    return `${JSON.stringify(path)} is outside ${PROFILES_DIR}/`;
  return null;
}

/** One git invocation in `cwd`: exit code and output, never a throw. */
export type GitRun = (
  args: string[],
  cwd: string,
  env?: Readonly<Record<string, string>>,
) => { code: number; stdout: string; stderr: string };

export const realGit: GitRun = (args, cwd, env) => {
  const r = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    ...(env ? { env: { ...process.env, ...env } } : {}),
  });
  return {
    code: r.status ?? 1,
    stdout: r.stdout ?? "",
    stderr: r.stderr ?? (r.error ? String(r.error) : ""),
  };
};

function parseRequest(text: string): CommitRequest | string {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return "the request is not JSON";
  }
  const r = (raw ?? {}) as Partial<CommitRequest>;
  if (
    typeof r.id !== "string" ||
    typeof r.message !== "string" ||
    r.message.trim() === "" ||
    !Array.isArray(r.paths) ||
    r.paths.length === 0
  ) {
    return "the request is not {id, message, paths}";
  }
  for (const p of r.paths) {
    const why = refusePath(p);
    if (why !== null) return why;
  }
  if (
    r.hashes !== undefined &&
    (r.hashes === null ||
      typeof r.hashes !== "object" ||
      Array.isArray(r.hashes) ||
      Object.keys(r.hashes).length !== r.paths.length ||
      r.paths.some((p) => typeof r.hashes![p] !== "string" || !/^[a-f0-9]{64}$/.test(r.hashes![p])))
  )
    return "the request's hashes do not describe every requested path";
  return {
    id: r.id,
    requested_at: typeof r.requested_at === "string" ? r.requested_at : "",
    profile: typeof r.profile === "string" ? r.profile : "",
    paths: r.paths,
    message: r.message,
    ...(r.hashes === undefined ? {} : { hashes: r.hashes }),
  };
}

/** Is `configHome` the top of its own git work tree? */
function ownRepo(
  configHome: string,
  git: GitRun,
): { ok: true } | { ok: false; detail: string; failed?: boolean } {
  const top = git(["rev-parse", "--show-toplevel"], configHome);
  if (top.code !== 0)
    return {
      ok: false,
      detail: `git repository probe: ${(top.stderr || top.stdout).trim() || `exit ${top.code}`}`,
      failed: !/not a git repository/i.test(top.stderr || top.stdout),
    };
  let same = false;
  try {
    same = realpathSync(top.stdout.trim()) === realpathSync(configHome);
  } catch {
    same = false;
  }
  return same
    ? { ok: true }
    : {
        ok: false,
        detail: `${configHome} sits inside ${top.stdout.trim()}, not in a repository of its own — not committed into it`,
      };
}

function commitOne(
  req: CommitRequest,
  configHome: string,
  git: GitRun,
): Omit<CommitResult, "id" | "at"> {
  const repo = ownRepo(configHome, git);
  if (!repo.ok) return { state: repo.failed ? "failed" : "not-a-repo", detail: repo.detail };
  const receipt = `QCR-Setup-Request: ${profileContentHash(req.id)}`;
  const prior = git(["log", "--all", "-1", "--format=%H", `--grep=^${receipt}$`], configHome);
  const priorSha = prior.stdout.trim();
  if (prior.code === 0 && /^[a-f0-9]{40,64}$/.test(priorSha)) {
    // The run that made this commit may have died before it refreshed the real
    // index, which then still shows the profile as staged against the commit.
    // Bringing the request's own paths to HEAD is idempotent when it did.
    const refreshed = git(["reset", "-q", "HEAD", "--", ...req.paths], configHome);
    const stale =
      refreshed.code === 0
        ? ""
        : `; the index could not be refreshed: ${(refreshed.stderr || refreshed.stdout).trim()}`;
    return {
      state: "committed",
      sha: priorSha,
      detail: `recovered committed request ${req.id}${stale}`,
    };
  }
  if (req.hashes !== undefined) {
    const snapshot = new Map<string, string>();
    // A path whose bytes moved on was written again since: the later write's
    // own request commits it, never under this one's message. The request's
    // other paths are still this version and are committed here — left out,
    // a later commit's profile would name a file Git never got.
    const superseded: string[] = [];
    for (const path of req.paths) {
      let bytes: string;
      try {
        bytes = readFileSync(join(configHome, path), "utf8");
      } catch (err) {
        return {
          state: "failed",
          detail: `the requested profile version cannot be read: ${String(err)}`,
        };
      }
      if (profileContentHash(bytes) === req.hashes[path]) snapshot.set(path, bytes);
      else superseded.push(path);
    }
    if (snapshot.size === 0)
      return {
        state: "refused",
        detail: `${superseded.join(", ")} no longer match${superseded.length === 1 ? "es" : ""} this request's profile version — newer bytes were not committed under its message`,
      };
    const done = commitSnapshot(req, configHome, git, snapshot, receipt);
    return superseded.length === 0 || done.state === "failed"
      ? done
      : {
          ...done,
          detail: `${done.detail}; left out ${superseded.join(", ")}: changed since this request, so a later write's request commits it`,
        };
  }
  const add = git(["add", "-A", "--", ...req.paths], configHome);
  if (add.code !== 0)
    return { state: "failed", detail: `git add: ${(add.stderr || add.stdout).trim()}` };
  const staged = git(["diff", "--cached", "--quiet", "--", ...req.paths], configHome);
  if (staged.code === 0)
    return { state: "nothing-to-commit", detail: "the committed profile already matches" };
  const commit = git(
    ["commit", "--no-verify", "-m", req.message, "-m", receipt, "--", ...req.paths],
    configHome,
  );
  if (commit.code !== 0)
    return { state: "failed", detail: `git commit: ${(commit.stderr || commit.stdout).trim()}` };
  const sha = git(["rev-parse", "HEAD"], configHome).stdout.trim();
  return { state: "committed", sha, detail: `committed ${req.paths.join(", ")}` };
}

/** Build a commit from stable requested bytes, with a private index. The
 * real index is locked and preserved, including unrelated staged paths;
 * updating HEAD is conditional on its original value. The refreshed real
 * index is written into the held lock and renamed over the index — git's own
 * protocol, in one directory, so the rename never crosses a filesystem (the
 * scratch dir under the temp dir may be on another). */
function commitSnapshot(
  req: CommitRequest,
  configHome: string,
  git: GitRun,
  snapshot: ReadonlyMap<string, string>,
  receipt: string,
): Omit<CommitResult, "id" | "at"> {
  let scratch: string | null = null;
  const run = (args: string[], env?: Readonly<Record<string, string>>): string => {
    const result = git(args, configHome, env);
    if (result.code !== 0)
      throw new Error(
        `git ${args[0]}: ${(result.stderr || result.stdout).trim() || `exit ${result.code}`}`,
      );
    return result.stdout.trim();
  };
  let lock: string | null = null;
  let committed: string | null = null;
  try {
    scratch = mkdtempSync(join(tmpdir(), "qcr-profile-commit-"));
    const index = resolve(configHome, run(["rev-parse", "--git-path", "index"]));
    const held = `${index}.lock`;
    const fd = openSync(held, "wx", 0o600);
    lock = held;
    closeSync(fd);
    const parentResult = git(["rev-parse", "--verify", "HEAD"], configHome);
    const parent = parentResult.code === 0 ? parentResult.stdout.trim() : null;
    const privateEnv = { GIT_INDEX_FILE: join(scratch, "index") };
    const savedEnv = { GIT_INDEX_FILE: held };
    run(["read-tree", parent ?? "--empty"], privateEnv);
    if (existsSync(index)) copyFileSync(index, savedEnv.GIT_INDEX_FILE);
    else run(["read-tree", parent ?? "--empty"], savedEnv);
    let n = 0;
    for (const [path, bytes] of snapshot) {
      const file = join(scratch, `blob-${n++}`);
      const full = join(configHome, path);
      // A symlink is recorded as one (mode 120000, the target as the blob),
      // as `git add` does — never as a regular file holding what it points at.
      const link = lstatSync(full).isSymbolicLink();
      writeFileSync(file, link ? readlinkSync(full) : bytes, { mode: 0o600 });
      const blob = run(["hash-object", "-w", "--no-filters", file]);
      const mode = link ? "120000" : statSync(full).mode & 0o111 ? "100755" : "100644";
      run(["update-index", "--add", "--cacheinfo", `${mode},${blob},${path}`], privateEnv);
    }
    const tree = run(["write-tree"], privateEnv);
    if (parent !== null && tree === run(["rev-parse", `${parent}^{tree}`]))
      return { state: "nothing-to-commit", detail: "the committed profile already matches" };
    const signing = git(["config", "--type=bool", "--get", "commit.gpgsign"], configHome);
    if (signing.code !== 0 && signing.code !== 1)
      throw new Error(`git signing configuration: ${signing.stderr.trim()}`);
    const sha = run([
      "commit-tree",
      tree,
      ...(parent === null ? [] : ["-p", parent]),
      ...(signing.stdout.trim() === "true" ? ["-S"] : []),
      "-m",
      req.message,
      "-m",
      receipt,
    ]);
    run([
      "update-ref",
      "-m",
      "qcr setup profile commit",
      "HEAD",
      sha,
      parent ?? "0".repeat(sha.length),
    ]);
    committed = sha;
    const paths = [...snapshot.keys()];
    run(["reset", "-q", sha, "--", ...paths], savedEnv);
    renameSync(held, index);
    // The lock is the index now: whatever holds `index.lock` next is not ours.
    lock = null;
    return { state: "committed", sha, detail: `committed ${paths.join(", ")}` };
  } catch (err) {
    return committed === null
      ? { state: "failed", detail: String(err) }
      : {
          state: "committed",
          sha: committed,
          detail: `committed; the index could not be refreshed: ${String(err)}`,
        };
  } finally {
    if (lock !== null) rmSync(lock, { force: true });
    if (scratch !== null) rmSync(scratch, { recursive: true, force: true });
  }
}

/**
 * Carry out every pending request (one without a result), oldest first, and
 * write each one's result. Host-side only — it needs the config home whole.
 * Total: a missing directory is no requests; a malformed request is answered
 * "refused" and never retried. A request whose git step FAILED (an index
 * lock, a signing agent away) is carried out again only with `retryFailed` —
 * the operator's `qcr setup commit`, run once the cause is cleared — so a
 * standing failure is not re-run, and re-announced, on every timer tick.
 */
export function processProfileCommits(opts: {
  stateHome: string;
  configHome: string;
  git?: GitRun;
  clock?: () => Date;
  retryFailed?: boolean;
}): CommitResult[] {
  const git = opts.git ?? realGit;
  const clock = opts.clock ?? (() => new Date());
  const dir = join(opts.stateHome, COMMITS_DIR);
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  // One processor at a time (the TUI's mirror timer and `qcr setup commit`
  // both run this): a second pass would re-answer a request the first just
  // committed and publish "nothing-to-commit" over its sha. A lock older than
  // PROCESS_LOCK_STALE_MS is a dead holder's and is taken over.
  const lock = join(dir, PROCESS_LOCK);
  if (!takeLock(lock, clock())) return [];
  try {
    return processLocked(
      dir,
      names,
      opts.stateHome,
      opts.configHome,
      git,
      clock,
      opts.retryFailed === true,
    );
  } finally {
    rmSync(lock, { force: true });
  }
}

const PROCESS_LOCK = ".processing.lock";
const PROCESS_LOCK_STALE_MS = 10 * 60 * 1000;

function takeLock(path: string, now: Date): boolean {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      writeFileSync(path, `${process.pid} ${now.toISOString()}\n`, { flag: "wx" });
      return true;
    } catch {
      let age: number;
      try {
        age = Date.now() - statSync(path).mtimeMs;
      } catch {
        continue; // released between the two calls: try again
      }
      if (age < PROCESS_LOCK_STALE_MS) return false;
      rmSync(path, { force: true });
    }
  }
  return false;
}

/** The state a written result records, or null when it cannot be read. */
function answeredState(path: string): CommitState | null {
  try {
    const r = JSON.parse(readFileSync(path, "utf8")) as Partial<CommitResult>;
    return typeof r.state === "string" ? r.state : null;
  } catch {
    return null;
  }
}

function processLocked(
  dir: string,
  names: string[],
  stateHome: string,
  configHome: string,
  git: GitRun,
  clock: () => Date,
  retryFailed: boolean,
): CommitResult[] {
  const done: CommitResult[] = [];
  for (const name of names.filter((n) => n.endsWith(".request.json")).sort()) {
    const id = name.slice(0, -".request.json".length);
    // Re-read, not the listing: a result may have landed since it was taken.
    const priorResult = join(stateHome, resultFile(id));
    if (names.includes(basename(priorResult)) || existsSync(priorResult)) {
      if (!retryFailed || answeredState(priorResult) !== "failed") continue;
    }
    let text: string | null = null;
    let unreadable: string | null = null;
    try {
      text = readFileSync(join(dir, name), "utf8");
    } catch (err) {
      // A request that vanished since the listing is gone; one that cannot be
      // read (permissions, not a file) is answered "failed", not skipped
      // forever: the operator's `qcr setup commit` retries it once fixed.
      if ((err as NodeJS.ErrnoException).code === "ENOENT") continue;
      unreadable = String(err);
    }
    const req = text === null ? null : parseRequest(text);
    const outcome =
      req === null
        ? { state: "failed" as const, detail: `the request cannot be read: ${unreadable}` }
        : typeof req === "string"
          ? { state: "refused" as const, detail: req }
          : req.id !== id
            ? {
                state: "refused" as const,
                detail: `the request's id ${JSON.stringify(req.id)} is not its file's`,
              }
            : commitOne(req, configHome, git);
    const result: CommitResult = { id, at: clock().toISOString(), ...outcome };
    const target = join(stateHome, resultFile(id));
    mkdirSync(dirname(target), { recursive: true });
    const tmp = `${target}.${process.pid}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(result, null, 2)}\n`);
    renameSync(tmp, target);
    done.push(result);
  }
  return done;
}
