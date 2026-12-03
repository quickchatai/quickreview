/**
 * Where a session's on-disk files live: the one place the layout is spelled.
 * `PrSessionLifecycle` (sessionDir / ledgerPath) and the verdict watcher's
 * usage and ledger readers all derive from these, so the layout cannot drift
 * between the owner and a reader that is handed no lifecycle instance.
 */
import { join } from "node:path";

/** Every session's `--session-dir` lives under `<root>/<pi.session_dir>`. */
export function sessionsRootPath(root: string, sessionDirName: string): string {
  return join(root, sessionDirName);
}

export function sessionDirPath(root: string, sessionDirName: string, session: string): string {
  return join(sessionsRootPath(root, sessionDirName), session);
}

/** The mirrored ledger snapshot of one session. */
export function ledgerFilePath(root: string, session: string): string {
  return join(root, "state", "ledgers", `${session}.md`);
}
