// `qcr review start | status | stop` — detached runs for coding-CLI plugins.
//
// `start` takes the same arguments as a foreground `qcr review`, claims the
// target, launches this CLI again as a detached child that runs the review as
// JSON, and returns at once with a run id. `status [--wait] [--timeout S]`
// reports progress and, when the run is over, the findings JSON the review
// printed; `stop` cancels. Exit codes match `qcr scan`: 0 done, 1 refused
// (failed, stopped, no such run, a target already under review), 2 usage,
// 3 `status --wait` gave up: at its `--timeout`, or when it lost sight of a
// container run (`CONTAINER_BEAT_STALE_MS`, src/containerbeat.ts).
//
// The registry lives under `home`: `runs/<id>/` holds run.json (what was
// asked), output.jsonl (what the review printed), exit.json (written by the
// child when it ends) and stopped.json (written by `stop`, once);
// `locks/<hash>/` is a target's claim, a directory whose one entry is named
// after the run that holds it. A claim whose run is over or dead is stale and
// is replaced, so a crash never wedges a target. Claiming, freeing and
// replacing are each atomic (`claimTarget`, `releaseLock`): nothing frees a
// claim another run has made since it looked. The driver reads the run's
// arguments again, later: the target its review resolves must be the one the
// start locked (`confirmLocked`, a branch checked out or a diff rewritten
// meanwhile is another), or the run ends refused before it spends.
//
// A frozen driver (a synchronous loop stops every timer and signal handler in
// it) is beyond its own deadline's reach. `start` therefore also launches a
// watchdog, a second small process of its own group: it reads the driver's
// heartbeat (packages/pi-plugin/src/heartbeat.ts) and kills the driver's group, and the pi groups
// the beat names, once the deadline plus a grace has passed and the beat has
// stopped advancing, or once a `stop` has had its grace and the driver is
// still there (the stop's SIGTERM is never heard by a frozen loop).
//
// In the release image a run is a container of its own, started by the
// host wrapper (scripts/qcr-host.sh): `start` is a short call that only claims
// the target and writes the run (QCR_REVIEW_CONTAINER names the container the
// wrapper is about to start, QCR_RUN_ID is the id it chose); the wrapper then
// starts the driver as `review --container-run ID`. The container is the
// hard-kill backstop, so there is no watchdog and no pid: the run is alive
// while its container is up, which the wrapper tells every call it makes in
// QCR_LIVE_REVIEWS, and `stop` marks the run stopped and leaves the killing
// to the wrapper's `docker stop`, then `docker kill`.
//
// The contract. A run's output is kept as the review printed it, and what a
// verb prints is made for the contract its caller named (`DetachDeps.contract`,
// `qcr --schema N`): `status` restamps the stored result for the reader, and a
// reader on contract 1 is refused in words where the result has no estimate
// to state (packages/pi-plugin/src/localreview.ts `reviewForContract`). The
// contract a run was started under is kept in its record, so its driver
// refuses such a review before it spends anything.
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  appendFileSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  rmdirSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { stopLiveSessions } from "@quickchatai/pi-quickreview/src/engine/livesessions.js";
import {
  HEARTBEAT_FILE,
  readBeat,
  startHeartbeat,
} from "@quickchatai/pi-quickreview/src/heartbeat.js";
import {
  originRepo,
  resolveBranch,
  resolveUncommitted,
  reviewForContract,
} from "@quickchatai/pi-quickreview/src/localreview.js";
import { latestLiveRound, viewRound } from "@quickchatai/pi-quickreview/src/live/read.js";
import { lensActivityLine, lensElapsedMs } from "@quickchatai/pi-quickreview/src/live/lensline.js";
import { lensesInStages } from "@quickchatai/pi-quickreview/src/reviewapi.js";
import { parsePrTarget } from "@quickchatai/pi-quickreview/src/prtarget.js";
import type { ResolvedTargetId } from "@quickchatai/pi-quickreview/src/reviewtarget.js";
import {
  unknownProfile,
  type ProfilePlace,
} from "@quickchatai/pi-quickreview/src/profilelookup.js";
import { CONTAINER_BEAT_STALE_MS, containerBeatStale } from "./containerbeat.js";
import { parseReviewArgs } from "./reviewargs.js";
import {
  REVIEW_SCHEMA_VERSION,
  withSchemaVersion,
} from "@quickchatai/pi-quickreview/src/contract.js";

export const DETACHED_USAGE =
  "usage: qcr review start [branch | --uncommitted | --diff FILE | <PR number|URL>] [--repo OWNER/NAME] [--base REF] [--key K] [--limit USD] [--model PROVIDER/MODEL] [--full] [--security] [--state-machines] [--profile NAME] [--to DEST] [--out FILE] --json\n" +
  "       qcr review status [RUN_ID] [--wait [--timeout SECONDS]] --json\n" +
  "       qcr review stop [RUN_ID]";

export type Identified = { ok: true; key: string; label: string } | { ok: false; error: string };

export interface DetachDeps {
  /** The registry directory. */
  home: string;
  /** The host-plugin contract the caller reads (`qcr --schema N`). Absent:
   * the code's own review schema. */
  contract?: number;
  out: (line: string) => void;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  newId: () => string;
  /** Is the process with this pid alive and, when `start` is given, the one
   * that started then (`processStart`)? A pid the system has since handed
   * to another process is not the run's. Production: `processAlive`. */
  alive: (pid: number, start?: string) => boolean;
  /** Signal a run's whole process group. */
  kill: (pid: number, signal: NodeJS.Signals) => void;
  /** Which target a `start` is of, without running anything. */
  identify: (rest: readonly string[]) => Identified;
  /** Where `start --profile NAME` looks the name up (the production tree and
   * the install's profile homes), so an unknown name is refused before the
   * start claims or launches anything. Absent: only the run refuses it, and
   * `status` is where that refusal shows. */
  profiles?: { root: string; homes: readonly ProfilePlace[] };
  /** Start the detached child; it must outlive this process. A run whose
   * container is its process returns no pid, and the container's name; a
   * process's `start` (`processStart`) is what tells it from a later process
   * given the same pid. */
  launch: (l: {
    runId: string;
    dir: string;
    key: string;
    argv: string[];
  }) =>
    | { ok: true; pid: number | null; container?: string; start?: string }
    | { ok: false; error: string };
  /** The names of the review containers that are up, for runs that are one
   * (null: not told, so such a run is taken to be alive). */
  liveContainers?: () => ReadonlySet<string> | null;
  /** Start the run's watchdog once the child has a pid. A failure to start it
   * leaves the run without that backstop, which is no reason to refuse it. */
  watch?: (w: { dir: string; key: string; pid: number; start?: string }) => void;
}

export type RunState = "running" | "done" | "failed" | "stopped";

interface RunRecord {
  run_id: string;
  key: string;
  label: string;
  argv: string[];
  pid: number | null;
  /** When the process with `pid` started (`processStart`), so a later process
   * the system gives the same pid is never taken for this run's driver.
   * Absent: the launch could not read it (or the run predates it), and the
   * pid alone stands for the driver. */
  pid_start?: string;
  /** The container that is this run, when it is one (the release image). */
  container?: string;
  /** The contract the start named, when it named one: the run's driver
   * refuses a review that contract cannot state. */
  contract?: number;
  started_at: number;
}

type Emit = (code: number, human: string, data: Record<string, unknown>) => number;

const POLL_MS = 2000;

/** The wrapper starts a run's container after the call that claimed the run
 * returns; until then the run is claimed and its container is not up. */
export const CONTAINER_START_GRACE_MS = 30_000;

/** The names of the review containers that are up, as the wrapper lists them
 * (space or newline separated) in QCR_LIVE_REVIEWS; null when it did not. */
export function liveContainersFromEnv(
  env: Readonly<Record<string, string | undefined>>,
): ReadonlySet<string> | null {
  const v = env["QCR_LIVE_REVIEWS"];
  return v === undefined ? null : new Set(v.split(/\s+/).filter(Boolean));
}

/** Whether a run is still going, by the pid it has or by the container it is. */
export function runIsAlive(
  run: { pid: number | null; pid_start?: string; container?: string; started_at?: number },
  deps: Pick<DetachDeps, "alive" | "liveContainers"> & { now?: () => number },
): boolean {
  if (run.container !== undefined) {
    const live = deps.liveContainers?.() ?? null;
    if (live === null || live.has(run.container)) return true;
    return (
      run.started_at !== undefined &&
      deps.now !== undefined &&
      deps.now() - run.started_at < CONTAINER_START_GRACE_MS
    );
  }
  if (run.pid === null)
    // claimed, and the launch has not recorded a pid yet; a starter that died
    // in between leaves it so for good
    return (
      run.started_at === undefined ||
      deps.now === undefined ||
      deps.now() - run.started_at < CONTAINER_START_GRACE_MS
    );
  // the process that has the pid now, only when it is the one the launch started
  return deps.alive(run.pid, run.pid_start);
}

/** The start time of a `/proc/<pid>/stat` line (its 22nd field), read after
 * the command name, which may itself hold spaces and parentheses. */
export function startFromProcStat(stat: string): string | null {
  const close = stat.lastIndexOf(")");
  if (close < 0) return null;
  const v = stat
    .slice(close + 1)
    .trim()
    .split(/\s+/)[19];
  return v !== undefined && /^\d+$/.test(v) ? v : null;
}

/** When the process with this pid started, as the system records it: what
 * tells it from a later process given the same pid (Linux: the start time in
 * /proc; elsewhere `ps -o lstart=`). Null when it cannot be read: there is no
 * such process, or no way to read it here. */
export function processStart(
  pid: number,
  platform: NodeJS.Platform = process.platform,
): string | null {
  try {
    if (platform === "linux") return startFromProcStat(readFileSync(`/proc/${pid}/stat`, "utf8"));
    const out = execFileSync("ps", ["-o", "lstart=", "-p", String(pid)], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return out === "" ? null : out;
  } catch {
    return null;
  }
}

/** Is the process with this pid alive and, when `start` is given, the one that
 * started then? A pid can be handed to a new process once its own has ended,
 * so a run that recorded its driver's start never takes another process for it
 * (nor signals that process's group). */
export function processAlive(pid: number, start?: string): boolean {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  return start === undefined || processStart(pid) === start;
}

type Liveness = Pick<DetachDeps, "alive" | "liveContainers" | "now">;

const runsDir = (home: string): string => join(home, "runs");
const lockName = (key: string): string =>
  createHash("sha256").update(key).digest("hex").slice(0, 20);
/** A target's claim: a directory holding one entry, `<run id>.json`
 * (`{ run_id, at }`), named after the run that holds it. */
const claimPath = (home: string, key: string): string => join(home, "locks", lockName(key));
const holderEntry = (runId: string): string => `${runId}.json`;
/** A target's claim as an older build made it: one file naming its run. Read
 * only, by `start` (tests/legacy-acceptance.test.ts, fold 13). */
const legacyLockPath = (home: string, key: string): string =>
  join(home, "locks", `${lockName(key)}.json`);
/** A run id safe as a file name: the registry's own and the host wrapper's. */
const RUN_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

function readJson<T>(path: string): T | null {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as T;
  } catch {
    return null;
  }
}

/**
 * Claim a target for `runId`: true when the claim is now this run's, false
 * when another claim stands. The claim is prepared whole under a private name
 * and renamed into place, which fails while a claim with an entry is there, so
 * a claim is never seen half made, and two starts never both win it. An empty
 * claim directory (a free cut short between its two steps) is no claim: the
 * rename replaces it.
 */
function claimTarget(home: string, key: string, runId: string, at: number): boolean {
  // the run id is new, so this name is no one else's
  const prep = join(home, "locks", `.claim-${runId}`);
  mkdirSync(prep, { recursive: true });
  writeFileSync(join(prep, holderEntry(runId)), JSON.stringify({ run_id: runId, at }));
  try {
    renameSync(prep, claimPath(home, key));
    return true;
  } catch {
    rmSync(prep, { recursive: true, force: true });
    return false;
  }
}

/** The run holding a target's claim, by its entry's name, and when it
 * claimed; null when no claim stands. An empty claim directory is removed on
 * the way (only while it is empty, so never a claim made since). */
function claimHolder(home: string, key: string): { run_id: string; at?: number } | null {
  const dir = claimPath(home, key);
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return null;
  }
  const entry = entries.find((e) => e.endsWith(".json"));
  if (entry === undefined) {
    if (entries.length === 0) {
      try {
        rmdirSync(dir);
      } catch {
        // claimed meanwhile, or already gone
      }
    }
    return null;
  }
  const at = readJson<{ at?: unknown }>(join(dir, entry))?.at;
  return { run_id: entry.slice(0, -".json".length), ...(typeof at === "number" ? { at } : {}) };
}

/** Free a target's claim, but only while it is `runId`'s: once a run reads as
 * over (stopped, or its driver gone) a new start may claim its target, and
 * that claim is the newer run's to free. Atomic, by ownership: the run's own
 * entry is removed by its name, which no other run's claim holds, and then
 * the directory only while it is empty, which a claim published since never
 * is. A start replacing a stale claim frees it the same way, on the stale
 * run's behalf. */
function releaseLock(home: string, key: string, runId: string): void {
  if (!RUN_ID_RE.test(runId)) return;
  const dir = claimPath(home, key);
  try {
    unlinkSync(join(dir, holderEntry(runId)));
  } catch {
    return; // not this run's claim (any more)
  }
  try {
    rmdirSync(dir);
  } catch {
    // a newer claim was published over the emptied one
  }
}

/** A target's lock key, from the target as it resolves: what `start` claims,
 * and what the run's driver checks the target its review resolved against
 * (`confirmLocked`). GitHub names one repository in any case, and the PR
 * target's own check compares the spellings so (prtarget.ts
 * `parsePrTarget`): `Owner/Repo#5` and `owner/repo#5` are one claim. A diff
 * is its text, as the review reads it (UTF-8). */
export function targetKey(t: ResolvedTargetId): string {
  if (t.kind === "pr") return `pr:${t.repo.toLowerCase()}#${t.number}`;
  if (t.kind === "diff") return `diff:${createHash("sha1").update(t.text).digest("hex")}`;
  return `${t.kind}:${t.repo}@${t.branch}`;
}

/** The driver's check of the target its review resolved against the one its
 * start locked (`key`): the review reads its arguments again, later, and a
 * branch checked out or a diff file rewritten meanwhile is another target,
 * which this run neither claimed nor may review under that claim. */
export function confirmLocked(key: string): (resolved: ResolvedTargetId) => string | null {
  return (resolved) => {
    const now = targetKey(resolved);
    if (now === key) return null;
    return resolved.kind === "diff"
      ? "the diff changed after this review was started: start it again to review it as it is now"
      : `the target changed after this review was started: it was ${key}, its arguments now name ${now}; start it again to review that`;
  };
}

/** The target a review is of, from its arguments alone (git only; no network). */
export function identifyTarget(rest: readonly string[], cwd: string): Identified {
  let pr: string | undefined;
  let repo: string | undefined;
  let uncommitted = false;
  let diff: string | undefined;
  let base: string | undefined;
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i]!;
    if (a === "--repo") repo = rest[++i];
    else if (a === "--base") base = rest[++i];
    else if (a === "--uncommitted") uncommitted = true;
    else if (a === "--diff") diff = rest[++i];
    // A flag's value is never the target: `--model 5` names no pull request.
    else if (
      a === "--key" ||
      a === "--limit" ||
      a === "--to" ||
      a === "--out" ||
      a === "--model" ||
      a === "--profile"
    )
      i++;
    else if (/^#?\d+$/.test(a) || /^https?:\/\//.test(a)) pr = a;
  }
  if (diff !== undefined) {
    // a detached child has no stdin to read the diff from
    if (diff === "-")
      return {
        ok: false,
        error:
          "a piped diff cannot run detached: run `qcr review --diff -` in the foreground, or `qcr review start --diff FILE`",
      };
    try {
      const text = readFileSync(resolve(cwd, diff), "utf8");
      return { ok: true, key: targetKey({ kind: "diff", text }), label: `the diff ${diff}` };
    } catch (err) {
      return {
        ok: false,
        error:
          `the diff could not be read from ${diff}: ${err instanceof Error ? err.message : String(err)}`.slice(
            0,
            300,
          ),
      };
    }
  }
  if (pr !== undefined) {
    const p = parsePrTarget(pr, {
      cwdRepo: originRepo(cwd),
      ...(repo !== undefined ? { repo } : {}),
    });
    if (!p.ok) return { ok: false, error: p.error };
    return {
      ok: true,
      key: targetKey({ kind: "pr", repo: p.repo, number: p.number }),
      label: `PR ${p.repo}#${p.number}`,
    };
  }
  const r = uncommitted ? resolveUncommitted(cwd) : resolveBranch(cwd, base);
  if (!r.ok) return { ok: false, error: r.error };
  const t = r.target;
  const key = targetKey({
    kind: uncommitted ? "uncommitted" : "branch",
    repo: t.repo,
    branch: t.branch,
  });
  return uncommitted
    ? { ok: true, key, label: `uncommitted changes on ${t.branch}` }
    : { ok: true, key, label: `${t.branch} against ${t.base}` };
}

interface Observed {
  run: RunRecord;
  dir: string;
  state: RunState;
  exitCode: number | null;
  /** When it ended, ms since the epoch: its exit's or its stop's time (a run
   * recorded before the exit carried one has none). */
  endedAt: number | null;
  result: unknown;
}

function observe(home: string, runId: string, deps: Liveness): Observed | null {
  // a run id from the command line never leaves the registry
  if (!RUN_ID_RE.test(runId)) return null;
  const dir = join(runsDir(home), runId);
  const run = readJson<RunRecord>(join(dir, "run.json"));
  if (run === null) return null;
  const exit = readJson<{ code: number; at?: number }>(join(dir, "exit.json"));
  const stoppedAt = readJson<{ at?: number }>(join(dir, "stopped.json"));
  const stopped = stoppedAt !== null || existsSync(join(dir, "stopped.json"));
  let state: RunState;
  // A run that was stopped and unwinds records a failing exit of its own on the
  // way out (an aborted turn has no result); `stop` is what ended it, so that
  // is what it reports. A run that finished cleanly stays done.
  if (exit !== null && exit.code === 0) state = "done";
  else if (stopped) state = "stopped";
  else if (exit !== null) state = "failed";
  else if (runIsAlive(run, deps)) state = "running";
  else state = "failed";
  let result: unknown = null;
  try {
    const lines = readFileSync(join(dir, "output.jsonl"), "utf8").split("\n").filter(Boolean);
    for (let i = lines.length - 1; i >= 0 && result === null; i--) {
      try {
        const v = JSON.parse(lines[i]!) as unknown;
        if (v !== null && typeof v === "object") result = v;
      } catch {
        // a stray non-JSON line
      }
    }
  } catch {
    // no output yet
  }
  const at = (v: unknown): number | null =>
    typeof v === "number" && Number.isFinite(v) ? v : null;
  const endedAt =
    state === "running"
      ? null
      : state === "stopped"
        ? (at(stoppedAt?.at) ?? at(exit?.at))
        : at(exit?.at);
  return { run, dir, state, exitCode: exit?.code ?? null, endedAt, result };
}

/** Every run in the registry, oldest first. No runs directory is a registry
 * that never started one: none. A runs directory that cannot be read is not
 * an empty one: that throws, with why. */
function allRuns(home: string, deps: Liveness): Observed[] {
  let ids: string[];
  try {
    ids = readdirSync(runsDir(home));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw err;
  }
  return ids
    .map((id) => observe(home, id, deps))
    .filter((o): o is Observed => o !== null)
    .sort((a, b) => a.run.started_at - b.run.started_at);
}

/** What a running review is doing, from its LiveEvent log projected to
 * round-progress v2 (packages/pi-plugin/src/live/projection.ts): the same
 * snapshot the bot's supervisor reads. Each lens carries what it is doing as
 * it happens: its tool count, its current tool and the path that tool is on,
 * and its time so far (a running lens's counts on from its start between
 * updates). `line` is the same entry as one line a person reads. */
interface LiveProgress {
  round: number;
  parent_status: "active" | "settled";
  last_activity: string;
  updated_at: string;
  active_tool?: string;
  agents: Array<{
    agent: string;
    status: string;
    duration_ms: number;
    tool_count: number;
    current_tool?: string;
    current_target?: string;
    line: string;
  }>;
}

interface Progress {
  lenses_started: string[];
  live?: LiveProgress;
}

/** How far a run got: the lenses its stage record names (written when the round
 * ends) and, while it runs, its live log. */
function progress(dir: string, now: number): Progress | null {
  const work = join(dir, "work");
  let dirs: string[] = [];
  try {
    dirs = readdirSync(work);
  } catch {
    return null;
  }
  const started = new Set<string>();
  let known = false;
  let live: LiveProgress | undefined;
  for (const d of dirs) {
    const stages = readJson<{ calls?: Array<{ agents?: string[]; kind?: string }> }>(
      join(work, d, "out", "stages.json"),
    );
    if (stages) {
      known = true;
      for (const a of lensesInStages(stages)) started.add(a);
    }
    const ref = latestLiveRound(join(work, d));
    const snapshot = ref ? viewRound(ref).snapshot : undefined;
    if (ref && snapshot) {
      known = true;
      for (const a of snapshot.agents) started.add(a.agent);
      live = {
        round: ref.round,
        parent_status: snapshot.parent_status,
        last_activity: snapshot.last_activity,
        updated_at: snapshot.updated_at,
        ...(snapshot.active_tool ? { active_tool: snapshot.active_tool } : {}),
        agents: snapshot.agents.map((a) => ({
          agent: a.agent,
          status: a.status,
          duration_ms: lensElapsedMs(a, now) ?? a.duration_ms,
          tool_count: a.tool_count,
          ...(a.current_tool ? { current_tool: a.current_tool } : {}),
          ...(a.current_target ? { current_target: a.current_target } : {}),
          line: lensActivityLine(a, { nowMs: now }),
        })),
      };
    }
  }
  return known ? { lenses_started: [...started], ...(live ? { live } : {}) } : null;
}

function view(o: Observed, now: number): Record<string, unknown> {
  return {
    ok: o.state === "running" || o.state === "done",
    run_id: o.run.run_id,
    state: o.state,
    target: o.run.label,
    started_at: o.run.started_at,
    ...(o.endedAt !== null ? { ended_at: o.endedAt } : {}),
    elapsed_s: Math.max(0, Math.round(((o.endedAt ?? now) - o.run.started_at) / 1000)),
    exit_code: o.exitCode,
    ...(o.state === "running" ? { progress: progress(o.dir, now) } : { result: o.result }),
    ...(o.state === "failed" && o.exitCode === null
      ? { errors: [`the review process ended without a result; see ${join(o.dir, "driver.log")}`] }
      : {}),
  };
}

function text(v: Record<string, unknown>): string {
  const bits = [`Review ${String(v["run_id"])} (${String(v["target"])}): ${String(v["state"])}`];
  const p = v["progress"] as Partial<Progress> | null | undefined;
  if (p?.lenses_started?.length) bits.push(`lenses started: ${p.lenses_started.join(", ")}`);
  if (p?.live) {
    const by = (s: string): string[] =>
      p.live!.agents.filter((a) => a.status === s).map((a) => a.agent);
    for (const s of ["running", "completed", "failed"]) {
      const names = by(s);
      if (names.length > 0) bits.push(`${s}: ${names.join(", ")}`);
    }
    for (const a of p.live.agents) if (a.status === "running") bits.push(`  ${a.line}`);
    bits.push(`now: ${p.live.last_activity}`);
  }
  const errs = v["errors"] as string[] | undefined;
  if (errs) bits.push(...errs);
  return bits.join("\n");
}

/** One run as `status --json` reports it, with the review's own arguments. */
export interface RunView {
  view: Record<string, unknown>;
  argv: readonly string[];
}

/** Every run in the registry at `home`, oldest first, each as `status`
 * reports it: what a host re-attaches to after a restart. Throws when the
 * registry's runs cannot be read (allRuns). */
export function listRunViews(home: string, deps: Liveness): RunView[] {
  return allRuns(home, deps).map((o) => ({ view: view(o, deps.now()), argv: o.run.argv }));
}

/** One run as `status` reports it; null when there is no such run. */
export function runView(home: string, runId: string, deps: Liveness): RunView | null {
  const o = observe(home, runId, deps);
  return o === null ? null : { view: view(o, deps.now()), argv: o.run.argv };
}

/** Run one `start | status | stop`; resolves its exit code. */
export async function runDetachedVerb(
  verb: "start" | "status" | "stop",
  rest: readonly string[],
  json: boolean,
  deps: DetachDeps,
): Promise<number> {
  const emit: Emit = (code, human, data) => {
    if (!json) {
      deps.out(human);
      return code;
    }
    // Printed for the reader's contract: a result contract 1 cannot carry
    // goes out as its refusal, and the call fails.
    const printed = reviewForContract(deps.contract, data);
    deps.out(JSON.stringify(printed.data));
    return printed.refused !== null && code === 0 ? 1 : code;
  };
  const usage = (why: string): number => {
    const msg = `${DETACHED_USAGE}\n(${why})`;
    return emit(2, msg, { ok: false, errors: [msg] });
  };
  const refuse = (errors: string[]): number =>
    emit(1, errors.map((e) => `✗ ${e}`).join("\n"), { ok: false, errors });

  if (verb === "start") return start(rest, deps, emit, usage, refuse);

  let wait = false;
  let timeout: number | undefined;
  let id: string | undefined;
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i]!;
    if (verb === "status" && a === "--wait") wait = true;
    else if (verb === "status" && a === "--timeout") {
      const n = Number(rest[++i]);
      if (!Number.isFinite(n) || n <= 0)
        return usage("--timeout needs a positive number of seconds");
      timeout = n;
    } else if (!a.startsWith("-") && id === undefined) id = a;
    else return usage(`unknown argument ${a}`);
  }
  if (timeout !== undefined && !wait) return usage("--timeout needs --wait");

  let o: Observed | null;
  try {
    o = id !== undefined ? observe(deps.home, id, deps) : (allRuns(deps.home, deps).at(-1) ?? null);
  } catch (err) {
    // a registry that cannot be read is never one with no run in it
    return refuse([
      `can't read the review runs in ${deps.home}: ${err instanceof Error ? err.message : String(err)}`,
    ]);
  }
  if (o === null) return refuse([id ? `no review run ${id}` : "no review run to report on"]);

  if (verb === "stop") {
    if (o.state !== "running")
      return refuse([`review ${o.run.run_id} is not running (${o.state})`]);
    // The stop is made once: its mark is created exclusively, and a stop that
    // finds one there is as late as one that read the run stopped.
    try {
      writeFileSync(join(o.dir, "stopped.json"), JSON.stringify({ at: deps.now() }), {
        flag: "wx",
      });
    } catch {
      return refuse([`review ${o.run.run_id} is not running (stopped)`]);
    }
    // The driver is signalled only while it is still the run's own live
    // process, checked again right before the signal: one that has ended since
    // this stop read it running (its exit written, or its pid handed to
    // another process) is never signalled. A kill cannot be one step with that
    // check (Node has no process handle to signal through), so this is the
    // narrowest the window gets. A container run has no pid: the wrapper
    // stops the container after this.
    try {
      const pid = o.run.pid;
      if (pid !== null && !existsSync(join(o.dir, "exit.json")) && deps.alive(pid, o.run.pid_start))
        deps.kill(pid, "SIGTERM");
    } catch {
      // already gone
    }
    releaseLock(deps.home, o.run.key, o.run.run_id);
    return emit(0, `Stopped review ${o.run.run_id}.`, {
      ok: true,
      run_id: o.run.run_id,
      state: "stopped",
    });
  }

  let cur = o;
  const t0 = deps.now();
  const deadline = timeout !== undefined ? t0 + timeout * 1000 : undefined;
  while (wait && cur.state === "running") {
    const left = deadline === undefined ? POLL_MS : deadline - deps.now();
    if (left <= 0) {
      const v = view(cur, deps.now());
      return emit(3, `${text(v)}\nstill running after ${timeout}s`, { ...v, timed_out: true });
    }
    // A container run's listing is as old as this call: once its driver has
    // stopped beating, the wait cannot tell a container that is gone from one
    // that is busy, and gives up for a fresh call, with a fresh list, to ask.
    if (cur.run.container !== undefined && containerBeatStale(cur.dir, t0, deps.now())) {
      const v = view(cur, deps.now());
      return emit(
        3,
        `${text(v)}\nstopped waiting: its driver has written no heartbeat for ${CONTAINER_BEAT_STALE_MS / 1000}s, ` +
          `and this call cannot see whether its container is still up; \`qcr review status ${cur.run.run_id}\` asks again`,
        { ...v, timed_out: true },
      );
    }
    // The last sleep ends at the deadline, never a whole poll past it.
    await deps.sleep(Math.min(POLL_MS, left));
    cur = observe(deps.home, cur.run.run_id, deps) ?? cur;
  }
  const v = view(cur, deps.now());
  return emit(cur.state === "running" || cur.state === "done" ? 0 : 1, text(v), v);
}

function start(
  rest: readonly string[],
  deps: DetachDeps,
  emit: Emit,
  usage: (why: string) => number,
  refuse: (errors: string[]) => number,
): number {
  if (rest.includes("--help") || rest.includes("-h")) {
    deps.out(DETACHED_USAGE);
    return 0;
  }
  if (rest.includes("--preview"))
    return usage("a preview runs at once: use `qcr review --preview`, not start");
  // Same grammar as a foreground review; its own parser decides.
  let profile: string | undefined;
  try {
    const parsed = parseReviewArgs(rest);
    if (!parsed.help && parsed.debugPi)
      return usage(
        "--debug-pi runs the round in your terminal: use `qcr review --debug-pi`, not start",
      );
    if (!parsed.help) profile = parsed.profile;
  } catch (err) {
    return usage(err instanceof Error ? err.message : String(err));
  }
  // An unknown profile is refused here, in the run's own words and with its
  // exit code (2, as a foreground `qcr review --profile` refuses it), before
  // the target is claimed: a start that launched it would exit 0 and leave
  // the refusal to `status`.
  if (profile !== undefined && deps.profiles !== undefined) {
    const unknown = unknownProfile({ ...deps.profiles, profile });
    if (unknown !== null) return emit(2, `✗ ${unknown}`, { ok: false, errors: [unknown] });
  }

  const id = deps.identify(rest);
  if (!id.ok) return refuse([id.error]);
  const runId = deps.newId();
  if (!RUN_ID_RE.test(runId)) return refuse([`the run id ${runId} is not a usable name`]);
  if (existsSync(join(runsDir(deps.home), runId)))
    return refuse([`the run id ${runId} is already used`]);
  const alreadyRunning = (o: Observed): number =>
    refuse([
      `a review of ${id.label} is already running (run ${o.run.run_id}): ` +
        `\`qcr review status ${o.run.run_id}\` follows it, \`qcr review stop ${o.run.run_id}\` cancels it`,
    ]);
  // A claim an older build made (one file naming its run) still holds the
  // target while its run is running; that build's own run frees it.
  const older = readJson<{ run_id?: unknown }>(legacyLockPath(deps.home, id.key))?.run_id;
  if (typeof older === "string") {
    const o = observe(deps.home, older, deps);
    if (o !== null && o.state === "running") return alreadyRunning(o);
  }
  mkdirSync(join(deps.home, "locks"), { recursive: true });
  for (let attempt = 0; ; attempt++) {
    if (claimTarget(deps.home, id.key, runId, deps.now())) break;
    const held = claimHolder(deps.home, id.key);
    if (held !== null) {
      const o = observe(deps.home, held.run_id, deps);
      // a starter that has the claim and has not yet published its run
      if (o === null && held.at !== undefined && deps.now() - held.at < CONTAINER_START_GRACE_MS)
        return refuse(["another start of this review is in progress; try again"]);
      if (o !== null && o.state === "running") return alreadyRunning(o);
    }
    if (attempt > 0) return refuse(["could not claim the review target; try again"]);
    // Stale: freed on its run's behalf, by ownership (`releaseLock`), so only
    // while it is still that run's claim: a claim another start has made since
    // this one looked stands, and the next attempt reads it.
    if (held !== null) releaseLock(deps.home, id.key, held.run_id);
  }
  const dir = join(runsDir(deps.home), runId);
  mkdirSync(dir, { recursive: true });
  const run: RunRecord = {
    run_id: runId,
    key: id.key,
    label: id.label,
    argv: [...rest],
    pid: null,
    ...(deps.contract !== undefined ? { contract: deps.contract } : {}),
    started_at: deps.now(),
  };
  writeFileSync(join(dir, "run.json"), JSON.stringify(run));
  const l = deps.launch({ runId, dir, key: id.key, argv: [...rest] });
  if (!l.ok) {
    releaseLock(deps.home, id.key, runId);
    rmSync(dir, { recursive: true, force: true });
    return refuse([`the review could not be started: ${l.error}`]);
  }
  writeFileSync(
    join(dir, "run.json"),
    JSON.stringify({
      ...run,
      pid: l.pid,
      ...(l.pid !== null && l.start !== undefined ? { pid_start: l.start } : {}),
      ...(l.container !== undefined ? { container: l.container } : {}),
    }),
  );
  try {
    if (l.pid !== null)
      deps.watch?.({
        dir,
        key: id.key,
        pid: l.pid,
        ...(l.start !== undefined ? { start: l.start } : {}),
      });
  } catch {
    // see DetachDeps.watch
  }
  return emit(0, `Review ${runId} started on ${id.label}. \`qcr review status --wait ${runId}\``, {
    ok: true,
    run_id: runId,
    state: "running",
    target: id.label,
  });
}

// ---- the child -----------------------------------------------------------------

/** What a container run was claimed with, for the driver the wrapper starts in
 * that container (`review --container-run ID`): the run's directory, its target
 * key and the review's own arguments. Null when the run is not a container run
 * of this container, or has already ended. */
export function readContainerRun(
  home: string,
  runId: string,
  container: string,
): { dir: string; key: string; argv: string[]; contract?: number } | null {
  if (!RUN_ID_RE.test(runId)) return null;
  const dir = join(runsDir(home), runId);
  const run = readJson<RunRecord>(join(dir, "run.json"));
  if (run === null || run.container !== container) return null;
  if (existsSync(join(dir, "exit.json")) || existsSync(join(dir, "stopped.json"))) return null;
  const contract = contractOf(run);
  return { dir, key: run.key, argv: run.argv, ...(contract !== undefined ? { contract } : {}) };
}

/** The container a run is, when it is one (a run the release image's host
 * wrapper started): `stop` only marks such a run, and the wrapper stops its
 * container. Null for a run with a process of its own, or no such run. */
export function runContainer(home: string, runId: string): string | null {
  if (!RUN_ID_RE.test(runId)) return null;
  return readJson<RunRecord>(join(runsDir(home), runId, "run.json"))?.container ?? null;
}

function contractOf(run: RunRecord | null): number | undefined {
  return typeof run?.contract === "number" && Number.isInteger(run.contract)
    ? run.contract
    : undefined;
}

/** The contract the run in `dir` was started under; undefined when its start
 * named none (or the record cannot be read): the code's own. */
export function runContract(dir: string): number | undefined {
  return contractOf(readJson<RunRecord>(join(dir, "run.json")));
}

/** Launch a command as a detached process-group leader that outlives this one,
 * its output going to the run's own log. */
export function launchDetached(o: {
  command: string;
  args: string[];
  dir: string;
  env: NodeJS.ProcessEnv;
  cwd?: string;
  /** The log file in `dir`; default driver.log. */
  log?: string;
}): { ok: true; pid: number; start?: string } | { ok: false; error: string } {
  try {
    const fd = openSync(join(o.dir, o.log ?? "driver.log"), "a");
    const child = spawn(o.command, o.args, {
      detached: true,
      stdio: ["ignore", fd, fd],
      env: o.env,
      ...(o.cwd !== undefined ? { cwd: o.cwd } : {}),
    });
    closeSync(fd);
    // an asynchronous spawn failure (ENOENT, EACCES) keeps its cause in the log
    child.on("error", (err) => {
      try {
        appendFileSync(join(o.dir, o.log ?? "driver.log"), `launch failed: ${err.message}\n`);
      } catch {
        /* the run's directory is gone: nothing to tell */
      }
    });
    child.unref();
    if (child.pid === undefined) return { ok: false, error: "no process was created" };
    // read at once, while the child is certainly the process with this pid
    const start = processStart(child.pid);
    return { ok: true, pid: child.pid, ...(start !== null ? { start } : {}) };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/** The driver's SIGINT/SIGTERM (what `qcr review stop` sends).
 *
 * The sessions are in this process, so the first signal aborts them, disposes
 * them and exits 130 (`stopSessions`); the native lens tool's children share
 * the driver's group, which `stop`'s kill reaches, and the abort stops them
 * through the tool call's signal. A second signal exits at once. */
export function driverSignals(io: {
  exit: (code: number) => void;
  /** Abort, then dispose, the running SDK sessions. */
  stopSessions?: () => Promise<void>;
}): () => void {
  let seen = 0;
  return () => {
    seen++;
    if (seen === 1) {
      void (io.stopSessions?.() ?? Promise.resolve()).catch(() => {}).finally(() => io.exit(130));
      return;
    }
    io.exit(130);
  };
}

/** The detached child's body: run the review, keep what it prints, record how it
 * ended and free the target. A throw is an exit code 1 with the error as output. */
export async function runDetachedChild(o: {
  dir: string;
  key: string;
  run: (out: (line: string) => void) => Promise<number>;
  /** The process whose signals stop the run (tests inject one). */
  proc?: Pick<NodeJS.Process, "on" | "off" | "exit">;
}): Promise<void> {
  const proc = o.proc ?? process;
  const outFile = join(o.dir, "output.jsonl");
  const out = (line: string): void => appendFileSync(outFile, `${line}\n`);
  const onSignal = driverSignals({
    exit: (code) => proc.exit(code),
    stopSessions: () => stopLiveSessions(),
  });
  proc.on("SIGINT", onSignal);
  proc.on("SIGTERM", onSignal);
  const stopBeat = startHeartbeat(join(o.dir, HEARTBEAT_FILE));
  let code: number;
  try {
    code = await o.run(out);
  } catch (err) {
    out(
      JSON.stringify(
        withSchemaVersion(REVIEW_SCHEMA_VERSION, {
          ok: false,
          errors: [`the review crashed: ${String(err).slice(0, 300)}`],
        }),
      ),
    );
    code = 1;
  } finally {
    stopBeat();
    proc.off("SIGINT", onSignal);
    proc.off("SIGTERM", onSignal);
  }
  writeFileSync(join(o.dir, "exit.json"), JSON.stringify({ code, at: Date.now() }));
  // only this run's own claim: a stop frees the lock for a newer run
  releaseLock(dirname(dirname(o.dir)), o.key, basename(o.dir));
}

// ---- the watchdog ----------------------------------------------------------------

/** How long past a turn's deadline the driver may still be running before the
 * watchdog steps in: the in-process budget gets its own graces first. */
export const WATCHDOG_GRACE_MS = 30_000;
/** A beat older than this has stopped advancing (the driver writes every 2 s). */
export const WATCHDOG_STALE_MS = 15_000;
/** How long a driver has to end once `stop` asked it to (its SIGTERM aborts
 * and disposes the sessions, then exits): a driver still there after it did
 * not hear the stop, as a frozen loop never runs its signal handler. */
export const WATCHDOG_STOP_GRACE_MS = 15_000;
/** Exit code the watchdog records for a run it killed: `timeout(1)`'s. */
export const WATCHDOG_EXIT_CODE = 124;

export interface WatchdogDeps {
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  /** As `DetachDeps.alive`: the driver is the process with its pid that
   * started at its `start`, when the run recorded one. */
  alive: (pid: number, start?: string) => boolean;
  /** Signal a whole process group. */
  kill: (pgid: number, signal: NodeJS.Signals) => void;
  pollMs?: number;
  graceMs?: number;
  staleMs?: number;
  stopGraceMs?: number;
}

/** Watch one detached run until its driver is gone. Resolves "killed" after
 * it SIGKILLs (with the pi groups its beat names whose leaders are still the
 * processes that started then) a driver that is past its deadline plus the
 * grace with a heartbeat that has stopped advancing, or one still there the stop grace
 * after `stop` marked the run (a stop is a request the driver must hear, and
 * a frozen one never does), and records that as the run's end (exit.json, an
 * output line, the target freed while it is still this run's). Resolves
 * "ended" when the driver records its exit or is gone. A driver that is past
 * its deadline but still beating, and was not stopped, is the in-process
 * budget's to stop, not this one's. */
export async function runWatchdog(
  w: { dir: string; key: string; pid: number; start?: string },
  deps: WatchdogDeps,
): Promise<"ended" | "killed"> {
  const graceMs = deps.graceMs ?? WATCHDOG_GRACE_MS;
  const staleMs = deps.staleMs ?? WATCHDOG_STALE_MS;
  const stopGraceMs = deps.stopGraceMs ?? WATCHDOG_STOP_GRACE_MS;
  // When this watchdog first saw the run stopped: the stop's SIGTERM has had
  // since then to be heard.
  let stopSeenAt: number | null = null;
  for (;;) {
    if (existsSync(join(w.dir, "exit.json")) || !deps.alive(w.pid, w.start)) return "ended";
    const beat = readBeat(join(w.dir, HEARTBEAT_FILE));
    const now = deps.now();
    if (stopSeenAt === null && existsSync(join(w.dir, "stopped.json"))) stopSeenAt = now;
    const overdue =
      beat !== null &&
      beat.deadline_at !== null &&
      now > beat.deadline_at + graceMs &&
      now - beat.at > staleMs;
    const unheard = stopSeenAt !== null && now - stopSeenAt >= stopGraceMs;
    if (overdue || unheard) {
      // A pgid is a pid: a group the beat names is the run's only while its
      // leader is the process that started then (`pgid_starts`), as the driver
      // is `alive(w.pid, w.start)` above. A group named with no start (an
      // older driver's beat) stands by its number, as a run that recorded no
      // driver start does.
      const groups = (beat?.pgids ?? []).filter((pgid) =>
        deps.alive(pgid, beat?.pgid_starts[String(pgid)]),
      );
      for (const pgid of [...groups, w.pid]) {
        try {
          deps.kill(pgid, "SIGKILL");
        } catch {
          // already gone
        }
      }
      appendFileSync(
        join(w.dir, "output.jsonl"),
        `${JSON.stringify(
          withSchemaVersion(REVIEW_SCHEMA_VERSION, {
            ok: false,
            errors: [
              overdue
                ? "the review stopped responding past its deadline and was killed by its watchdog"
                : "the review did not stop when asked and was killed by its watchdog",
            ],
          }),
        )}\n`,
      );
      writeFileSync(
        join(w.dir, "exit.json"),
        JSON.stringify({ code: WATCHDOG_EXIT_CODE, at: deps.now() }),
      );
      releaseLock(dirname(dirname(w.dir)), w.key, basename(w.dir));
      return "killed";
    }
    await deps.sleep(deps.pollMs ?? 2_000);
  }
}

/** The CLI entry the detached driver re-runs: the bin's front door, `qcrbin`
 * beside this module, which reaches `qcr review` without loading the state
 * store (src/qcrbin.ts), so a run starts where the SQLite driver cannot load.
 * Read from where this module is, not from `process.argv[1]`, which is
 * whatever the person launched (a bin symlink, a wrapper, a test runner). */
export function detachedEntry(metaUrl: string = import.meta.url): string {
  return fileURLToPath(new URL(`./qcrbin${extname(fileURLToPath(metaUrl))}`, metaUrl));
}

/** The process `qcr review start` detaches: this node, this entry, the run's
 * directory and key, the review's own arguments. */
export function detachedCommand(
  l: { dir: string; key: string; argv: readonly string[] },
  o: { entry?: string; execPath?: string; execArgv?: readonly string[] } = {},
): { command: string; args: string[] } {
  return {
    command: o.execPath ?? process.execPath,
    args: [
      ...(o.execArgv ?? process.execArgv),
      o.entry ?? detachedEntry(),
      "review",
      "--detached-run",
      l.dir,
      l.key,
      ...l.argv,
      "--json",
    ],
  };
}

/** The watchdog `qcr review start` detaches beside the run: this node, this
 * entry, the run's directory, key and driver pid, and the driver's start when
 * the launch read it. */
export function watchdogCommand(
  w: { dir: string; key: string; pid: number; start?: string },
  o: { entry?: string; execPath?: string; execArgv?: readonly string[] } = {},
): { command: string; args: string[] } {
  return {
    command: o.execPath ?? process.execPath,
    args: [
      ...(o.execArgv ?? process.execArgv),
      o.entry ?? detachedEntry(),
      "review",
      "--watchdog",
      w.dir,
      w.key,
      String(w.pid),
      ...(w.start !== undefined ? [w.start] : []),
    ],
  };
}
