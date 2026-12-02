// Durable ownership journal for the TUI's deploy ceremony. Hot reload re-execs
// the TUI unconditionally, so drain ownership cannot live only in a closure:
// losing it would leave the daemon drained with no visible continuation.
//
// The journal is the deploy target's own. Two TUIs on one checkout can poll
// two daemons (two installs, two VMs, a [tui] target changed between runs),
// so the file is keyed on the target (`deployTargetId`) and the record names
// it too: a TUI never restores, clears or overwrites another daemon's
// journal — a ceremony restored from another install's journal would send its
// drain commands to this install's daemon.
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { TuiConfig } from "../config.js";
import { transportOf } from "./remote.js";

/** Every phase the journal may hold — the type and the reader's check both
 * come from this one list, so a phase the TUI can write is one it can read. */
export const DURABLE_DEPLOY_PHASES = [
  "engaging-drain",
  "abort-requested",
  "waiting-rounds",
  "syncing",
  "awaiting-lift",
  "deploy-failed",
  "drain-failed",
  "lifting-after-abort",
] as const;

export type DurableDeployPhase = (typeof DURABLE_DEPLOY_PHASES)[number];

export interface DeployCeremonyRecord {
  version: 1;
  phase: DurableDeployPhase;
  /** The release version the ceremony ships; the detached runner is started
   * with it, so a reload mid-ceremony still knows what it was shipping. */
  target_version?: string;
  /** Snapshot that proved the pre-deploy drain. Auto-lift must be observed on
   * a strictly newer daemon generation, never inferred from this one. */
  pre_deploy_snapshot_at?: string;
  /** True only after a fresh status snapshot visibly showed the drain ON. */
  drain_observed?: boolean;
  /** First fresh undrained snapshot seen after the command receipt. A second
   * newer one proves an external drain-off even if ON was never observed. */
  first_undrained_snapshot_at?: string;
  /** Stable local detached-process identity; survives mandatory TUI re-exec.
   * Minted when the ceremony starts, so every TUI following it attaches to
   * the one detached run instead of starting its own. */
  deploy_run_id?: string;
  /** The daemon this ceremony's drain commands address (`deployTargetId`).
   * Stamped by the file store on every write; absent only from an older
   * TUI's journal (taken over and stamped once, `takeOverLegacy`) and from a
   * store that keeps one journal only (the in-memory one). */
  target?: string;
  /** The drain the deploy rode is the operator's HOLD: no boot lifts it, and
   * neither may the deploy's abort. */
  held?: boolean;
  /** A first release on an empty VM (no daemon container): nothing was
   * drained, so nothing waits for a lift. */
  drainless?: boolean;
  /** How the release process ended (null = a signal), for the phases after
   * it, so a reopened failure shows its real status. */
  exit_code?: number | null;
  /** The run's last lines, for the same phases: the diagnostics a reopened
   * failure shows. Bounded by `LOG_TAIL_MAX`. */
  log_tail?: string[];
  updated_at: string;
}

/** How many of a finished run's lines the journal keeps. */
export const LOG_TAIL_MAX = 40;

/** Who a ceremony's drain commands reach: the transport, and on ssh the VM,
 * and the daemon container. The local route never reads `ssh_host`, so it is
 * not part of it. */
export function deployTargetId(cfg: TuiConfig): string {
  return transportOf(cfg) === "local"
    ? `local:${cfg.container}`
    : `ssh:${cfg.ssh_host}/${cfg.container}`;
}

/** The journal an older TUI kept, one per checkout whatever daemon it
 * polled. Taken over once by the first daemon with no journal of its own. */
export const LEGACY_CEREMONY_FILE = "tui-deploy-ceremony.json";

/** The journal file for one deploy target, under the app's state directory. */
export function ceremonyJournalPath(stateDir: string, target: string): string {
  const key = createHash("sha256").update(target).digest("hex").slice(0, 16);
  return join(stateDir, `tui-deploy-ceremony-${key}.json`);
}

export interface DeployCeremonyStore {
  read(): DeployCeremonyRecord | undefined;
  write(record: DeployCeremonyRecord): void;
  clear(): void;
  /** Why the last `read()` found no record although a journal file exists
   * (unreadable or invalid), else undefined. An absent journal is no problem. */
  readProblem?(): string | undefined;
}

function valid(value: unknown): value is DeployCeremonyRecord {
  if (!value || typeof value !== "object") return false;
  const v = value as Record<string, unknown>;
  return (
    v.version === 1 &&
    typeof v.phase === "string" &&
    (DURABLE_DEPLOY_PHASES as readonly string[]).includes(v.phase) &&
    (v.target_version === undefined || typeof v.target_version === "string") &&
    (v.pre_deploy_snapshot_at === undefined || typeof v.pre_deploy_snapshot_at === "string") &&
    (v.drain_observed === undefined || typeof v.drain_observed === "boolean") &&
    (v.first_undrained_snapshot_at === undefined ||
      typeof v.first_undrained_snapshot_at === "string") &&
    (v.deploy_run_id === undefined || typeof v.deploy_run_id === "string") &&
    (v.target === undefined || typeof v.target === "string") &&
    (v.held === undefined || typeof v.held === "boolean") &&
    (v.drainless === undefined || typeof v.drainless === "boolean") &&
    (v.exit_code === undefined ||
      v.exit_code === null ||
      (typeof v.exit_code === "number" && Number.isInteger(v.exit_code))) &&
    (v.log_tail === undefined ||
      (Array.isArray(v.log_tail) && v.log_tail.every((l) => typeof l === "string"))) &&
    typeof v.updated_at === "string"
  );
}

export class MemoryDeployCeremonyStore implements DeployCeremonyStore {
  private record: DeployCeremonyRecord | undefined;
  read(): DeployCeremonyRecord | undefined {
    return this.record;
  }
  write(record: DeployCeremonyRecord): void {
    this.record = { ...record };
  }
  clear(): void {
    this.record = undefined;
  }
  readProblem(): string | undefined {
    return undefined;
  }
}

function readRecord(
  path: string,
  onProblem?: (why: string) => void,
): DeployCeremonyRecord | undefined | "absent" {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return "absent";
    onProblem?.(`unreadable (${(err as Error).message})`);
    return undefined;
  }
  try {
    const value: unknown = JSON.parse(text);
    if (valid(value)) return value;
    onProblem?.("not a valid ceremony record");
    return undefined;
  } catch {
    onProblem?.("not valid JSON");
    return undefined;
  }
}

export class FileDeployCeremonyStore implements DeployCeremonyStore {
  private readonly path: string;
  private problem: string | undefined;

  readProblem(): string | undefined {
    return this.problem;
  }

  constructor(
    private readonly stateDir: string,
    private readonly target: string,
  ) {
    this.path = ceremonyJournalPath(stateDir, target);
  }

  read(): DeployCeremonyRecord | undefined {
    this.problem = undefined;
    const own = readRecord(this.path, (why) => {
      this.problem = `the deploy journal ${this.path} is ${why}`;
    });
    if (own === "absent") return this.takeOverLegacy();
    // A record that names another daemon is never acted on from here.
    return own !== undefined && own.target === this.target ? own : undefined;
  }

  /** An older TUI's per-checkout journal (no target recorded): a reload onto
   * this build mid-ceremony must not lose the drain it owns, so the first
   * daemon with no journal of its own takes it over — moved to its own path,
   * stamped with its target — and no other daemon sees it after that. */
  private takeOverLegacy(): DeployCeremonyRecord | undefined {
    const legacyPath = join(this.stateDir, LEGACY_CEREMONY_FILE);
    const legacy = readRecord(legacyPath);
    if (legacy === "absent" || legacy === undefined || legacy.target !== undefined)
      return undefined;
    const adopted = { ...legacy, target: this.target };
    this.write(adopted);
    try {
      rmSync(legacyPath, { force: true });
    } catch {
      // Left behind, it is ignored: this daemon now reads its own journal.
    }
    return adopted;
  }

  write(record: DeployCeremonyRecord): void {
    mkdirSync(dirname(this.path), { recursive: true });
    const tmp = `${this.path}.tmp-${process.pid}`;
    const own: DeployCeremonyRecord = { ...record, target: this.target };
    writeFileSync(tmp, `${JSON.stringify(own, null, 2)}\n`, { mode: 0o600 });
    renameSync(tmp, this.path);
  }

  /** Removes this daemon's journal and nothing else. */
  clear(): void {
    try {
      rmSync(this.path, { force: true });
    } catch {
      // A journal cleanup failure cannot change daemon state. A stale journal
      // is safer than forgetting a drain and is re-evaluated on next boot.
    }
  }
}
