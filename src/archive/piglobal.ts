// The PI-GLOBAL store (docs/archiving.md §5): pi's default global session
// store (`<agent dir>/sessions/`: `$PI_CODING_AGENT_DIR`, else `~/.pi/agent`,
// the pihome volume) — older lens transcripts
// from pass children that ran without `--session-dir`, and any interactive pi
// run in the container. Pass children now keep no session file, so what is
// there is history. `measureUsage` stats this tree at every round end and
// authwatch stats it every minute, so it leaves the live tree.
//
//   - A `*.jsonl` leaves once its mtime is more than `PI_GLOBAL_MIN_AGE_MS`
//     (a day) old: no round window is that long, and measureUsage reads only
//     files inside the running round's window. Anything younger, and any
//     other file, stays.
//   - Into `archive/pi-global/<path relative to the store>.gz`, under the same
//     per-file protocol and its own append-only manifest
//     (`archive/pi-global/manifest.json`, then `manifest-2.json`, … — sharded,
//     `STORE_SHARD_ENTRIES` entries each, so no write grows with the store's
//     history; `source`s are relative to the store, not the sandbox root —
//     the store lives on another volume).
//   - Emptied directories go with a non-recursive rmdir, deepest first; the
//     store's own directory never does.
//
// Nothing is restored from here (nothing reads it live). Daemon bookkeeping
// only (rule 9).
import { rmdir } from "node:fs/promises";
import { join, relative } from "node:path";
import { piAgentDir } from "../piagentdir.js";
import type { FileIdentity } from "./fsutil.js";
import { identityOrNull } from "./gzfile.js";
import { type SpanMeter, walkFiles } from "./prfiles.js";
import {
  StoreWriter,
  emptyStoreResult,
  endStorePass,
  settleStore,
  type StoreFile,
  type StorePassDeps,
  type StorePassResult,
  type StoreTally,
  unlinkStopOf,
} from "./storepass.js";

/** The archive dir's (and the manifest subject's) name. */
export const PI_GLOBAL_STORE = "pi-global";

/** A file must be at least this old to leave the global store. */
export const PI_GLOBAL_MIN_AGE_MS = 86_400_000;

/** pi's default global session store: `sessions/` in the agent dir pi
 * itself reads (`$PI_CODING_AGENT_DIR`, else `~/.pi/agent`; in the container,
 * the pihome volume) — the one the auth watch also reads. */
export function piGlobalSessionsDir(
  env: Readonly<Record<string, string | undefined>> = process.env,
): string {
  return join(piAgentDir(env), "sessions");
}

/** The store's `*.jsonl` files, split by the age rule. */
async function listPiGlobal(
  storeDir: string,
  nowMs: number,
  signal?: AbortSignal,
  measure: <T>(fn: () => T) => T = (fn) => fn(),
): Promise<{
  old: Array<{ path: string; id: FileIdentity }>;
  young: Array<{ path: string; id: FileIdentity }>;
  dirs: string[];
}> {
  const paths: string[] = [];
  const dirs: string[] = [];
  await walkFiles(storeDir, paths, signal, dirs);
  const cutoff = nowMs - PI_GLOBAL_MIN_AGE_MS;
  const old: Array<{ path: string; id: FileIdentity }> = [];
  const young: Array<{ path: string; id: FileIdentity }> = [];
  for (const p of paths) {
    if (!p.endsWith(".jsonl")) continue;
    const id = await identityOrNull(p);
    if (!id) continue;
    (id.mtimeMs < cutoff ? old : young).push({ path: p, id });
  }
  // One synchronous span that grows with the store: measured.
  measure(() => old.sort((a, b) => a.id.mtimeMs - b.id.mtimeMs || a.path.localeCompare(b.path)));
  return { old, young, dirs };
}

/** pi's global store as the plan sees it (read-only). */
export async function measurePiGlobal(deps: {
  storeDir: string;
  now: () => Date;
  signal?: AbortSignal;
  /** Measures the listing's synchronous span (the plan's meter). */
  meter?: SpanMeter;
}): Promise<StoreTally> {
  try {
    const { old, young } = await listPiGlobal(
      deps.storeDir,
      deps.now().getTime(),
      deps.signal,
      (fn) => (deps.meter ? deps.meter.measure(fn) : fn()),
    );
    const all = [...old, ...young];
    return {
      state: "measured",
      files: all.length,
      bytes: all.reduce((n, f) => n + f.id.size, 0),
      movable_files: old.length,
      movable_bytes: old.reduce((n, f) => n + f.id.size, 0),
      legacy_copies: 0,
      legacy_bytes: 0,
    };
  } catch (err) {
    if (deps.signal?.aborted) throw err;
    return { state: "unreadable", error: (err as Error).message };
  }
}

export interface PiGlobalPassDeps extends Omit<StorePassDeps, "dir" | "subject" | "liveOf"> {
  root: string;
  /** pi's global session store (`piGlobalSessionsDir`). */
  storeDir: string;
}

/** Cleanup converges independently of whether this pass found old files. */
async function removeEmptyDirs(dirs: string[]): Promise<void> {
  for (const dir of [...dirs].reverse()) {
    try {
      await rmdir(dir);
    } catch {
      /* nonempty, changed or gone: keep it */
    }
  }
}

/** One pi-global pass. Never throws for a refusal; an unexpected I/O failure
 * throws, and the next pass resumes. */
export async function archivePiGlobal(deps: PiGlobalPassDeps): Promise<StorePassResult> {
  const { storeDir } = deps;
  const {
    old,
    young: youngFiles,
    dirs,
  } = await listPiGlobal(storeDir, deps.now().getTime(), deps.signal, (fn) =>
    deps.meter ? deps.meter.measure(fn) : fn(),
  );
  const young = youngFiles.length;
  const storeDeps = {
    ...deps,
    dir: join(deps.root, "archive", PI_GLOBAL_STORE),
    subject: PI_GLOBAL_STORE,
    liveOf: (source: string) => join(storeDir, source),
  };
  if (old.length === 0) {
    const r = await settleStore(storeDeps);
    r.keptLive = young;
    await removeEmptyDirs(dirs);
    return r;
  }
  const writer = await StoreWriter.open(storeDeps);
  if (!writer) return emptyStoreResult("held", "manifest_unreadable");
  const res = writer.result;
  res.keptLive = young;
  const files: StoreFile[] = old.map((o) => {
    const source = relative(storeDir, o.path);
    return { path: o.path, source, archive: `${source}.gz`, identity: o.id };
  });
  const pass = await writer.archiveAll(files);
  // A file older than a day stays older than a day: the identity check
  // before each unlink (an appended file has a new size and mtime) is the
  // re-check. None once a restore waits for the mutex.
  const { removed, stop: unlinkStop } = await writer.unlinkAll(pass.unlinks, () =>
    deps.signal.aborted ? "stopping" : unlinkStopOf(deps.stopReason()),
  );
  res.unsettled = !(await writer.finish(removed, []));
  // Emptied directories, deepest first, never recursively, never the store.
  await removeEmptyDirs(dirs);
  const stop = pass.stop ?? unlinkStop;
  const incomplete = pass.incomplete || pass.unlinks.some((u) => !removed.has(u.source));
  return endStorePass(res, stop, incomplete);
}
