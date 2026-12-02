// The daemon's mode as an ops card states it, in one place: the CLI's metrics
// text (metrics.ts) and the TUI's metrics tab (tui/metricstab.ts) both read it,
// so an unknown-mode policy change lands once. A leaf: no imports, so the TUI
// can load it without the sqlite-backed state module.

/** The two ops fields the mode is read from (structurally `OpsInfo`'s). */
export interface OpsModeInput {
  heartbeat: string | null;
  dry_run: boolean | null;
}

/** Unknown without a snapshot or a mode in it — "live" is the one label that
 * must never be guessed. */
export function opsMode(ops: OpsModeInput): "unknown" | "dry-run" | "live" {
  if (ops.heartbeat === null || ops.dry_run === null) return "unknown";
  return ops.dry_run ? "dry-run" : "live";
}
