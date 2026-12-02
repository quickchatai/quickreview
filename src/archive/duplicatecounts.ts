import { basename, dirname, join } from "node:path";
import { lstat } from "node:fs/promises";
// A duplicate's unlink and the live SQLite counter cannot share a transaction.
// Persist its identity first; settle the receipt and counter together once the
// source is confirmed gone. A changed source cancels that removal attempt.
// Receipts are scoped: a PR's (its legacy `archive/pr-<n>/session.jsonl`) by
// the PR number, the overseer store's (its legacy rotation copies) by
// `overseer`.
import { createHash } from "node:crypto";
import type { StateStore } from "../state.js";
import { identityOrNull } from "./gzfile.js";
import { sameIdentity, type FileIdentity } from "./fsutil.js";
import { OVERSEER_STORE, ROTATION_DIR } from "./overseer.js";
import { bumpMark } from "./rows.js";

interface Pending {
  path: string;
  identity: FileIdentity;
}
/** Whose duplicate a receipt counts: a PR, or the overseer store. */
export type DuplicateScope = number | typeof OVERSEER_STORE;
const NAMESPACE = "duplicate.unlink.";
const SCOPE_OF_KEY = new RegExp(
  `^${NAMESPACE.replaceAll(".", "\\.")}([1-9][0-9]*|${OVERSEER_STORE})\\.`,
);
const prefix = (scope: DuplicateScope): string => `${NAMESPACE}${scope}.`;
/** The inverse of `prefix`: the scope a receipt key belongs to, or null. */
function scopeOfKey(name: string): DuplicateScope | null {
  const match = SCOPE_OF_KEY.exec(name)?.[1];
  if (match === OVERSEER_STORE) return OVERSEER_STORE;
  if (match !== undefined && Number.isSafeInteger(Number(match))) return Number(match);
  return null;
}

export function prepareDuplicateCount(
  store: StateStore,
  scope: DuplicateScope,
  value: Pending,
): string {
  const key = prefix(scope) + createHash("sha256").update(JSON.stringify(value)).digest("hex");
  store.db
    .prepare("INSERT OR IGNORE INTO archive_marks (name,value) VALUES (?,?)")
    .run(key, JSON.stringify(value));
  return key;
}

export function finishDuplicateCount(store: StateStore, key: string, removed: boolean): void {
  store.db.transaction(() => {
    const deleted = store.db.prepare("DELETE FROM archive_marks WHERE name=?").run(key).changes;
    if (deleted && removed) bumpMark(store, "duplicates.removed", 1);
  })();
}

/** Settle the receipts of `scope`; `accepts` says which paths its copies may
 * have (any other is an unreadable receipt). */
export async function recoverDuplicateCounts(
  store: StateStore,
  scope: DuplicateScope,
  accepts: (path: string) => boolean,
): Promise<number> {
  const pending = store.db
    .prepare("SELECT name,value FROM archive_marks WHERE name GLOB ?")
    .all(`${prefix(scope)}*`) as Array<{ name: string; value: string }>;
  let recovered = 0;
  for (const row of pending) {
    const value = JSON.parse(row.value) as Pending;
    if (
      typeof value.path !== "string" ||
      !accepts(value.path) ||
      !value.identity ||
      ![value.identity.dev, value.identity.ino, value.identity.size, value.identity.mtimeMs].every(
        Number.isFinite,
      )
    )
      throw new Error("unreadable duplicate removal receipt");
    const current = await identityOrNull(value.path);
    if (current === null) {
      // A nonregular replacement is changed, not absent.
      try {
        await lstat(value.path);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        finishDuplicateCount(store, row.name, true);
        recovered++;
        continue;
      }
      finishDuplicateCount(store, row.name, false);
    } else if (!sameIdentity(value.identity, current)) finishDuplicateCount(store, row.name, false);
  }
  return recovered;
}

/** The paths a scope's duplicates may have: a PR's legacy copy, or an
 * overseer rotation's `archive/overseer/<date>/session.jsonl`. */
export function duplicatePaths(root: string, scope: DuplicateScope): (path: string) => boolean {
  if (typeof scope === "number") {
    const legacy = join(root, "archive", `pr-${scope}`, "session.jsonl");
    return (path) => path === legacy;
  }
  const dir = join(root, "archive", OVERSEER_STORE);
  return (path) =>
    basename(path) === "session.jsonl" &&
    dirname(dirname(path)) === dir &&
    ROTATION_DIR.test(basename(dirname(path)));
}

/** Pending unlink accounting survives a reopen as well as a stopped pass. */
export async function recoverAllDuplicateCounts(
  store: StateStore,
  root: string,
  failed: (scope: DuplicateScope, error: unknown) => void,
): Promise<number> {
  const rows = store.db
    .prepare("SELECT name FROM archive_marks WHERE name GLOB ?")
    .all(`${NAMESPACE}*`) as Array<{ name: string }>;
  const scopes = new Set<DuplicateScope>();
  for (const row of rows) {
    const scope = scopeOfKey(row.name);
    if (scope !== null) scopes.add(scope);
  }
  let recovered = 0;
  for (const scope of scopes) {
    try {
      recovered += await recoverDuplicateCounts(store, scope, duplicatePaths(root, scope));
    } catch (error) {
      failed(scope, error);
    }
  }
  return recovered;
}
