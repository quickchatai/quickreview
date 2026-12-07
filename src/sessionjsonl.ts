// Which JSONL is a PR session's transcript. Neutral: the daemon's lifecycle
// (src/pr-session-lifecycle.ts) and the bot worker (src/botworker.ts) must
// pick the same file, and the worker imports nothing that opens the state
// store.
import { existsSync, readdirSync, renameSync, statSync } from "node:fs";
import { join } from "node:path";

/** Every `*.jsonl` under a session's `--session-dir`, walked in name order
 * (directories sorted, a gone dir yields nothing): the one enumeration policy
 * discovery and rotation share. */
function listSessionJsonls(root: string): { path: string; name: string }[] {
  const out: { path: string; name: string }[] = [];
  const walk = (dir: string): void => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
        a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
      );
    } catch {
      return;
    }
    for (const e of entries) {
      const full = join(dir, e.name);
      if (e.isDirectory()) walk(full);
      else if (e.name.endsWith(".jsonl")) out.push({ path: full, name: e.name });
    }
  };
  walk(root);
  return out;
}

/** Newest *.jsonl anywhere under a session's `--session-dir`. Ties break on the
 * filename: pi names sessions `<timestamp>_<uuid>.jsonl`. Undefined when there
 * is none (a PR never born, or a dir that is gone). */
export function newestSessionFile(root: string): string | undefined {
  let newest: { path: string; mtime: number; name: string } | undefined;
  for (const f of listSessionJsonls(root)) {
    const mtime = statSync(f.path).mtimeMs;
    if (!newest || mtime > newest.mtime || (mtime === newest.mtime && f.name > newest.name))
      newest = { path: f.path, mtime, name: f.name };
  }
  return newest?.path;
}

/** What `rotateSessionFiles` appends to a JSONL it moves aside:
 * `<name>.jsonl.rotated-<stamp>` (or `…-<stamp>-<k>`). */
const ROTATED_INFIX = ".rotated-";
const ROTATED_JSONL = /\.jsonl\.rotated-[^/\\]+$/;

/** Is `path` one of a session's transcripts: a `*.jsonl`, or one
 * `rotateSessionFiles` moved aside (no longer resumed, still a transcript). */
export function isSessionTranscript(path: string): boolean {
  return path.endsWith(".jsonl") || ROTATED_JSONL.test(path);
}

/** One JSONL moved aside by `rotateSessionFiles`. */
export interface RotatedFile {
  from: string;
  to: string;
}

/**
 * Rotate a PR session's JSONLs: every `*.jsonl` under `root` is renamed in
 * place to `<name>.rotated-<stamp>`, so `newestSessionFile` finds none and the next
 * worker BIRTHS a session instead of resuming the old conversation. The rotated file
 * stays beside the others (the archiver moves the whole dir; `pi --session <path>`
 * still opens it). The operator's restart-session does this after it has proven the
 * old worker gone; the new session starts from the round order, which re-hands the
 * review ledger that ledger-pin mirrored to `state/ledgers/pr-<n>.md` (the rotation
 * does not touch it).
 */
export function rotateSessionFiles(root: string, stamp: string): RotatedFile[] {
  const moves: RotatedFile[] = [];
  try {
    for (const { path: full } of listSessionJsonls(root)) {
      let to = `${full}${ROTATED_INFIX}${stamp}`;
      for (let k = 2; existsSync(to); k++) to = `${full}${ROTATED_INFIX}${stamp}-${k}`;
      renameSync(full, to);
      moves.push({ from: full, to });
    }
  } catch (err) {
    // A rename that fails part-way leaves no half-rotated session: the moves
    // already made are undone before the error reaches the caller.
    restoreRotatedFiles(moves);
    throw err;
  }
  return moves;
}

/** Undo a rotation: each file back to its own name, unless something took the name. */
export function restoreRotatedFiles(moves: readonly RotatedFile[]): void {
  for (const { from, to } of [...moves].reverse())
    if (existsSync(to) && !existsSync(from)) renameSync(to, from);
}
