// Retention and a disk cap for the per-round worker trees:
//
//   state/live/<pr-n>/r<k>/     the round's LiveEvent logs (main + one per lens)
//   state/lens/<pr-n>/r<k>/     the lens passes' session JSONLs and their ledger
//
// A closed PR's pass archives both (`prfiles.ts`, OWN_GZIP_CLASSES) and removes
// each source once its copy verifies. This sweep is the other half, for the
// files that outlive that pass (a round a restored or reopened PR wrote after
// its archive, a leftover of an interrupted unlink): a round that has been quiet for
// `live_retention_days` loses a file ONLY when the PR's manifest records exactly
// that file (device, inode, length, mtime) and its archive gzip is on disk —
// the test the archiver itself applies before an unlink. Everything else is
// counted and kept: an open PR's round logs are archived with the PR, never
// before, so nothing here can delete unarchived data. A round's age is its
// newest write in EITHER tree (its logs and its lens sessions are one round),
// and each removal is stamped in the manifest (`source_removed_at`), as the
// archiver's own unlinks are.
//
// The cap is a measurement, not a deletion rule. `state/live/` plus `state/lens/`
// past `live_cap_gb` is an alert (the archiver raises `archive_live_cap`), and
// the files stay: a person decides what an over-cap tree is worth.
import { rmdir } from "node:fs/promises";
import { join, relative } from "node:path";
import { yieldToLoop } from "@quickchatai/pi-quickreview/src/yieldloop.js";
import { heldAsRecorded } from "./archivewrite.js";
import { unlinkIfIdentity } from "./gzfile.js";
import { identityOf, type FileIdentity } from "./fsutil.js";
import {
  ManifestUnreadable,
  cloneManifest,
  readManifestIfPresent,
  settledIndex,
  writeManifest,
} from "./manifest.js";
import { LIVE_TREES, PR_DIR, listDir, walkFiles } from "./prfiles.js";

/** What one pass over the two trees found and did. */
export interface LiveSweepResult {
  /** When the pass ran (ISO). */
  at: string;
  /** Bytes and files under both trees, before the pass removed anything. */
  bytes: number;
  files: number;
  /** Bytes left under both trees after the pass. */
  bytes_after: number;
  /** Quiet past the retention and archived verified: removed (0 when the pass
   * only measured). */
  removed_files: number;
  removed_bytes: number;
  /** Quiet past the retention but with no verified archive copy: kept. */
  unarchived_files: number;
  unarchived_bytes: number;
  /** PRs whose manifest could not be read: their files were kept untouched. */
  manifest_unreadable: number[];
  /** Why each of those manifests could not be read, by PR number. */
  manifest_errors: Record<string, string>;
  /** PRs whose removed files could not be stamped in their manifest, with why
   * (the files are gone; the manifest does not say so). */
  stamp_errors: Record<string, string>;
  /** The pass ended at an `interrupted` boundary: its figures cover only what
   * it reached (what it removed stays removed). */
  interrupted?: boolean;
}

export interface LiveSweepOptions {
  root: string;
  now: Date;
  retentionMs: number;
  /** Remove what retention allows (mode `on`); false only measures. */
  remove: boolean;
  signal?: AbortSignal;
  /** Asked before each PR dir and each file: true ends the pass there. */
  interrupted?: () => boolean;
}

interface Found {
  path: string;
  /** The tree's `pr-<n>` dir the file is under. */
  dir: string;
  /** Under that dir: the round dir's name, or the file's own name. */
  group: string;
  id: FileIdentity;
}

/** The files of one `pr-<n>` dir, with their identities; null when `cut`
 * answered true before a file. */
async function filesOf(
  prDir: string,
  cut: () => boolean,
  signal?: AbortSignal,
): Promise<Found[] | null> {
  const paths: string[] = [];
  await walkFiles(prDir, paths, signal);
  const out: Found[] = [];
  for (const path of paths) {
    signal?.throwIfAborted();
    if (cut()) return null;
    const id = await identityOf(path);
    if (id) out.push({ path, dir: prDir, group: relative(prDir, path).split("/")[0]!, id });
    await yieldToLoop();
  }
  return out;
}

/** Stamp `source_removed_at` on every unstamped transcript, file or reused
 * entry whose source is in `removed` (worker logs are never bundled). */
async function stampRemoved(
  archiveDir: string,
  removed: ReadonlySet<string>,
  at: string,
): Promise<void> {
  const prev = await readManifestIfPresent(archiveDir);
  if (!prev) return;
  const next = cloneManifest(prev);
  let stamped = false;
  for (const e of next.entries)
    if (
      (e.kind === "transcript" || e.kind === "file" || e.kind === "reused") &&
      e.source_removed_at === undefined &&
      removed.has(e.source)
    ) {
      e.source_removed_at = at;
      stamped = true;
    }
  if (stamped) await writeManifest(archiveDir, prev, next);
}

/** Remove `dirs` that are empty, deepest first; a dir with anything left is kept. */
async function pruneEmpty(dirs: readonly string[]): Promise<void> {
  for (const d of [...dirs].sort((a, b) => b.length - a.length)) {
    try {
      await rmdir(d);
    } catch {
      // not empty, or already gone
    }
  }
}

/**
 * Measure `state/live/` and `state/lens/`, and (with `remove`) apply the
 * retention. Throws only on a listing that could not be read — never reads an
 * unreadable manifest as "nothing archived".
 */
export async function sweepLiveTrees(o: LiveSweepOptions): Promise<LiveSweepResult> {
  const res: LiveSweepResult = {
    at: o.now.toISOString(),
    bytes: 0,
    files: 0,
    bytes_after: 0,
    removed_files: 0,
    removed_bytes: 0,
    unarchived_files: 0,
    unarchived_bytes: 0,
    manifest_unreadable: [],
    manifest_errors: {},
    stamp_errors: {},
  };
  const unreadable = new Set<number>();
  const cut = (): boolean => {
    if (!res.interrupted && o.interrupted?.()) res.interrupted = true;
    return res.interrupted === true;
  };
  // Each dir name with its dir in each tree that has one.
  const dirsOf = new Map<string, string[]>();
  for (const [, tree] of LIVE_TREES) {
    const treeDir = join(o.root, "state", tree);
    for (const e of await listDir(treeDir)) {
      if (!e.isDirectory()) continue;
      const dirs = dirsOf.get(e.name) ?? dirsOf.set(e.name, []).get(e.name)!;
      dirs.push(join(treeDir, e.name));
    }
  }
  names: for (const name of [...dirsOf.keys()].sort()) {
    o.signal?.throwIfAborted();
    if (cut()) break;
    const found: Found[] = [];
    for (const dir of dirsOf.get(name)!) {
      const files = await filesOf(dir, cut, o.signal);
      if (files === null) break names;
      found.push(...files);
    }
    for (const f of found) {
      res.bytes += f.id.size;
      res.files += 1;
    }
    const pr = PR_DIR.exec(name);
    // A round is as old as its newest write in either tree, so one round goes
    // whole or stays whole.
    const newest = new Map<string, number>();
    for (const f of found) newest.set(f.group, Math.max(newest.get(f.group) ?? 0, f.id.mtimeMs));
    const expired = found.filter((f) => o.now.getTime() - newest.get(f.group)! >= o.retentionMs);
    // Not a bot PR's dir (a review run's key): measured, never swept.
    if (expired.length === 0) continue;
    const archiveDir = pr ? join(o.root, "archive", `pr-${pr[1]}`) : null;
    let held: ReturnType<typeof settledIndex> | null = null;
    if (archiveDir) {
      try {
        const m = await readManifestIfPresent(archiveDir);
        held = m ? settledIndex(m) : null;
      } catch (err) {
        if (!(err instanceof ManifestUnreadable)) throw err;
        unreadable.add(Number(pr![1]));
        res.manifest_errors[pr![1]!] = err.message;
      }
    }
    const removed = new Set<string>();
    const removedIn = new Set<string>();
    for (const f of expired) {
      o.signal?.throwIfAborted();
      if (cut()) break;
      const rel = relative(o.root, f.path);
      const rec = held?.get(rel);
      const archived =
        archiveDir !== null &&
        rec?.via === "archive" &&
        (await heldAsRecorded(archiveDir, rec, f.id));
      if (!archived) {
        res.unarchived_files += 1;
        res.unarchived_bytes += f.id.size;
      } else if (o.remove) {
        // The identity is read again at the unlink: a file written to since the
        // inventory is no longer the bytes the archive holds.
        const out = await unlinkIfIdentity(f.path, {
          dev: rec.dev,
          ino: rec.ino,
          bytes: rec.bytes,
          mtime_ms: rec.mtime_ms,
        });
        if (out === "removed") {
          res.removed_files += 1;
          res.removed_bytes += f.id.size;
          removed.add(rel);
          removedIn.add(f.dir);
        }
      }
      await yieldToLoop();
    }
    if (archiveDir && removed.size > 0) {
      try {
        await stampRemoved(archiveDir, removed, res.at);
      } catch (err) {
        res.stamp_errors[pr![1]!] = (err as Error).message;
      }
    }
    // Only a dir this pass removed a file from is pruned.
    for (const dir of removedIn) {
      const dirs: string[] = [];
      await walkFiles(dir, [], o.signal, dirs);
      await pruneEmpty([...dirs, dir]);
    }
    if (res.interrupted) break;
  }
  res.bytes_after = res.bytes - res.removed_bytes;
  res.manifest_unreadable = [...unreadable].sort((a, b) => a - b);
  return res;
}

/** Is the trees' size past the cap? A cap of 0 is "off". */
export const overLiveCap = (bytes: number, capBytes: number): boolean =>
  capBytes > 0 && bytes > capBytes;
