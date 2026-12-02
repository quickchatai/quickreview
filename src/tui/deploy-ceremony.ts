// Durable ownership journal for the TUI's deploy ceremony. Hot reload re-execs
// the TUI unconditionally, so drain ownership cannot live only in a closure:
// losing it would leave the daemon drained with no visible continuation.
//
// The journal is the target daemon's own. Two TUIs on one checkout can poll
// two daemons (two installs, two VMs, a [tui] target changed between runs),
// so the file is keyed on the daemon (`ceremonyTarget`) and the record names
// it too: a TUI never restores, clears or overwrites another daemon's journal.
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { TuiConfig } from "../config.js";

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
  /** Stable local detached-process identity; survives mandatory TUI re-exec. */
  deploy_run_id?: string;
  /** The daemon this ceremony drains and ships (`ceremonyTarget`). Stamped by
   * the file store on every write; absent only from an older TUI's journal. */
  target?: string;
  updated_at: string;
}

/** The daemon a TUI's ceremony is about: its route and the container it
 * reaches. The local route never reads `ssh_host`, so it is not part of it. */
export function ceremonyTarget(cfg: Pick<TuiConfig, "target" | "ssh_host" | "container">): string {
  return cfg.target === "local" ? `local ${cfg.container}` : `ssh ${cfg.ssh_host} ${cfg.container}`;
}

/** The journal an older TUI kept, one per checkout whatever daemon it
 * polled. Taken over once by the first daemon with no journal of its own. */
export const LEGACY_CEREMONY_FILE = "tui-deploy-ceremony.json";

/** One daemon's journal in the TUI's state dir. */
export function ceremonyJournalPath(stateDir: string, target: string): string {
  const key = createHash("sha256").update(target).digest("hex").slice(0, 12);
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

function readRecord(path: string): DeployCeremonyRecord | undefined | "absent" {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "ENOENT" ? "absent" : undefined;
  }
  try {
    const value: unknown = JSON.parse(text);
    return valid(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

export class FileDeployCeremonyStore implements DeployCeremonyStore {
  private readonly path: string;

  constructor(
    private readonly stateDir: string,
    private readonly target: string,
  ) {
    this.path = ceremonyJournalPath(stateDir, target);
  }

  read(): DeployCeremonyRecord | undefined {
    const own = readRecord(this.path);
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
