// Durable ownership journal for the TUI's deploy ceremony. Hot reload re-execs
// the TUI unconditionally, so drain ownership cannot live only in a closure:
// losing it would leave the daemon drained with no visible continuation.
//
// One journal per deploy target: two installs can run their TUIs from one
// checkout, and a ceremony restored from another install's journal would send
// its drain commands to this install's daemon.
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
   * Absent in a journal written before it was recorded; such a journal sits
   * in its own target's file and is read as that target's. */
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
 * and the daemon container. */
export function deployTargetId(cfg: TuiConfig): string {
  return transportOf(cfg) === "local"
    ? `local:${cfg.container}`
    : `ssh:${cfg.ssh_host}/${cfg.container}`;
}

/** The journal file for one deploy target, under the app's state directory. */
export function ceremonyJournalPath(stateDir: string, target: string): string {
  const key = createHash("sha256").update(target).digest("hex").slice(0, 16);
  return join(stateDir, `tui-deploy-ceremony-${key}.json`);
}

export interface DeployCeremonyStore {
  read(): DeployCeremonyRecord | undefined;
  write(record: DeployCeremonyRecord): void;
  clear(): void;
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
}

export class FileDeployCeremonyStore implements DeployCeremonyStore {
  constructor(private readonly path: string) {}

  read(): DeployCeremonyRecord | undefined {
    try {
      const value: unknown = JSON.parse(readFileSync(this.path, "utf8"));
      return valid(value) ? value : undefined;
    } catch {
      return undefined;
    }
  }

  write(record: DeployCeremonyRecord): void {
    mkdirSync(dirname(this.path), { recursive: true });
    const tmp = `${this.path}.tmp-${process.pid}`;
    writeFileSync(tmp, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
    renameSync(tmp, this.path);
  }

  clear(): void {
    try {
      rmSync(this.path, { force: true });
    } catch {
      // A journal cleanup failure cannot change daemon state. A stale journal
      // is safer than forgetting a drain and is re-evaluated on next boot.
    }
  }
}
