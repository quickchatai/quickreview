// `qcr archive extract <pr> --to <dir>`: one PR's archive decompressed into
// a scratch directory, every byte verified against the sha256 its manifest
// records. Read-only over the archive, and never into a live tree.
//
// Layout under `<to>/`:
//
//   transcripts/<name>.jsonl     each archived transcript gzip, decompressed
//                                (a `session-at-close-…` name kept; a versioned
//                                `<name>.jsonl.v<k>.gz` as `<name>.v<k>.jsonl`)
//   files/<live path>            each state file too large for a bundle, and every
//                                worker round log and lens JSONL (state/live/,
//                                state/lens/; `qcr open <to>` reads them)
//   state-<pass>/<live path>     each bundle's records, at the live path they
//                                were archived from (`same_as` resolved)
//   manifest.json                the manifest as read at the start: the one
//                                the files above were extracted by
//   ledger.md, meta.json         copied as they are — plain, and carrying no
//                                hash of their own
//
// Refused before anything is written: a `--to` inside the sandbox root (its
// live trees `state/`, the pi sessions root, `inject/` and `archive/`, and its
// code), inside any of those trees wherever a symlink puts them, or one that
// would CONTAIN any of them (`/`, the root's parent). Symlinks are resolved
// first. Below `--to`, no symlink is ever followed: every directory an
// extraction writes in is a plain directory under it, and temporary files are created in a
// fresh private directory beside the target, never at another output name. Nothing is ever
// overwritten: a file already there with the same bytes is left (a re-run is
// idempotent); one with other bytes is reported, never replaced.
//
// This runs in the CLI process, never in the daemon; it takes no lock (the
// archiver only appends to a manifest and never rewrites a placed gzip).
import { constants } from "node:fs";
import {
  copyFile,
  lstat,
  mkdir,
  mkdtemp,
  realpath,
  rmdir,
  utimes,
  writeFile,
} from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { readBundleRecords } from "./bundle.js";
import { fileDigest, gunzipToFile, renameNoReplace, unlinkIfPresent } from "./fsutil.js";
import {
  MANIFEST_FILE,
  ManifestUnreadable,
  readManifestSnapshot,
  type Manifest,
} from "./manifest.js";
import { operatorDir, operatorStateDir } from "../homes.js";
import { injectDirOf } from "./prfiles.js";
import type { StepFn } from "./gzfile.js";
import { holdsArchiveFiles } from "./restore.js";

/** The suffix of a file being extracted (never left behind on a failure). */
export const EXTRACT_PARTIAL_SUFFIX = ".extract-partial";

export interface ExtractOptions {
  /** The sandbox root. */
  root: string;
  /** `<root>/<[pi] session_dir>`. */
  sessionsRoot: string;
  pr: number;
  /** The scratch directory (created when absent). */
  to: string;
  bytesPerS: number;
  signal?: AbortSignal;
  /** Tests: `extracted` once the archive files are out, before the plain
   * record is written. */
  step?: StepFn;
}

export interface ExtractedFile {
  /** Relative to `--to`. */
  path: string;
  /** The archive file it came from, relative to the PR's archive dir. */
  from: string;
  bytes: number;
  sha256: string;
  /** `written` now, or `present` already with these exact bytes. */
  outcome: "written" | "present";
}

export type ExtractResult =
  | { ok: false; reason: string }
  | {
      ok: true;
      dir: string;
      files: ExtractedFile[];
      /** The plain files copied as they are (no hash to check them by). */
      copied: string[];
      /** Files that could not be extracted (verify failure, a different file
       * already at the target, an unsafe name) — the rest still were. */
      errors: Array<{ path: string; error: string }>;
    };

/** `p` with every existing prefix resolved through symlinks. */
async function realish(p: string): Promise<string> {
  const abs = resolve(p);
  const rest: string[] = [];
  let cur = abs;
  for (;;) {
    try {
      const real = await realpath(cur);
      return rest.length > 0 ? join(real, ...rest.reverse()) : real;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
      const up = dirname(cur);
      if (up === cur) return abs;
      rest.push(basename(cur));
      cur = up;
    }
  }
}

const inside = (child: string, parent: string): boolean =>
  child === parent || child.startsWith(parent.endsWith(sep) ? parent : `${parent}${sep}`);

/**
 * Why `to` may not take an extraction, or null. Refused: inside the sandbox
 * root or any live tree (symlinks resolved), or containing any of them.
 */
export async function liveTreeRefusal(
  to: string,
  root: string,
  sessionsRoot: string,
): Promise<string | null> {
  const target = await realish(to);
  // The most specific tree first, so the refusal names it; the root last.
  // Each where the daemon keeps it (src/homes.ts): a package-manager install
  // keeps them in its daemon home, the drop-box and archive inside its state.
  const trees: Array<[string, string]> = [
    ["the pi sessions root", sessionsRoot],
    ["the wake drop-box root", dirname(injectDirOf(root, 0))],
    ["archive/", operatorDir(root, "archive")],
    ["state/", operatorStateDir(root)],
    ["the sandbox root", root],
  ];
  for (const [label, path] of trees) {
    const real = await realish(path);
    if (inside(target, real))
      return `--to ${to} is inside ${label} (${real}) — an extraction never goes into a live tree`;
    if (inside(real, target))
      return `--to ${to} contains ${label} (${real}) — an extraction never goes into a live tree`;
  }
  return null;
}

/** Where an archive gzip extracts to, relative to `--to`: its name without
 * `.gz`, a versioned JSONL's `.v<k>` moved before the extension
 * (`a.jsonl.v2.gz` → `a.v2.jsonl`), so every revision of a transcript is a
 * `*.jsonl` that `qcr open` reads. */
export const extractedName = (archive: string): string =>
  archive.replace(/\.jsonl\.(v\d+)\.gz$/, ".$1.jsonl").replace(/\.gz$/, "");

/** A name from the archive, safe to place under `to`: relative, no `..`. */
function safeUnder(to: string, rel: string): string | null {
  if (rel.length === 0 || rel.includes("\0") || isAbsolute(rel)) return null;
  if (rel.split(/[\\/]/).some((seg) => seg === "..")) return null;
  const target = resolve(to, rel);
  return inside(target, resolve(to)) && target !== resolve(to) ? target : null;
}

/**
 * The partial `target` is written through, made safe to create: every
 * directory from `to` down to the target's is created or found as a PLAIN
 * directory (a symlink there is refused, so a write never leaves `--to`).
 */
async function preparePartial(to: string, target: string): Promise<void> {
  const rel = relative(to, dirname(target));
  let cur = to;
  for (const seg of rel === "" ? [] : rel.split(sep)) {
    cur = join(cur, seg);
    try {
      await mkdir(cur);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    }
    if (!(await lstat(cur)).isDirectory())
      throw new Error(`${cur} is not a plain directory — an extraction never follows a link`);
  }
}

/**
 * Write one target through its partial: `preparePartial`, then `write` (which
 * creates the partial and places it). Any failure removes the partial — never
 * through a directory that was refused — and is returned as its message; a
 * stop is thrown.
 */
async function throughPartial(
  to: string,
  target: string,
  signal: AbortSignal | undefined,
  write: (partial: string) => Promise<void>,
): Promise<string | null> {
  let staging: string | undefined;
  let partial: string | undefined;
  try {
    await preparePartial(to, target);
    staging = await mkdtemp(join(dirname(target), ".qcr-extract-"));
    partial = join(staging, `payload${EXTRACT_PARTIAL_SUFFIX}`);
    await write(partial);
    return null;
  } catch (err) {
    if (signal?.aborted) throw err;
    return (err as Error).message;
  } finally {
    if (partial) await unlinkIfPresent(partial).catch(() => false);
    if (staging) await rmdir(staging).catch(() => {});
  }
}

/** Place `partial` at `target` without replacing anything: a target already
 * holding the same bytes is `present`; one holding others is an error. */
async function place(
  partial: string,
  target: string,
  got: { bytes: number; sha256: string },
  mtimeMs: number | null,
  bytesPerS: number,
  signal?: AbortSignal,
): Promise<"written" | "present"> {
  if (mtimeMs !== null) await utimes(partial, mtimeMs / 1000, mtimeMs / 1000);
  if ((await renameNoReplace(partial, target)) === "placed") return "written";
  await unlinkIfPresent(partial);
  // What is there is read only when it is a plain file: a link is never
  // followed out of `--to`, and a FIFO never blocks the read.
  if (!(await lstat(target)).isFile())
    throw new Error(`${target} exists and is not a plain file — never followed or overwritten`);
  const there = await fileDigest(target, { bytesPerS, ...(signal ? { signal } : {}) });
  if (there.bytes === got.bytes && there.sha256 === got.sha256) return "present";
  throw new Error(`${target} already holds other bytes — never overwritten`);
}

/** Extract one PR's archive into `opts.to` (see the header). */
export async function extractPr(opts: ExtractOptions): Promise<ExtractResult> {
  const { root, pr, bytesPerS, signal } = opts;
  const refusal = await liveTreeRefusal(opts.to, root, opts.sessionsRoot);
  if (refusal) return { ok: false, reason: refusal };
  const dir = join(operatorDir(root, "archive"), `pr-${pr}`);
  let snapshot: { manifest: Manifest; bytes: Buffer } | null;
  try {
    snapshot = await readManifestSnapshot(dir);
  } catch (err) {
    if (err instanceof ManifestUnreadable) return { ok: false, reason: err.message };
    throw err;
  }
  if (snapshot === null) {
    return {
      ok: false,
      reason: (await holdsArchiveFiles(dir))
        ? `${join(dir, MANIFEST_FILE)} is missing beside archived files — what they hold cannot be verified`
        : `pr-${pr} has no archive manifest — nothing of it was archived`,
    };
  }
  const { manifest } = snapshot;
  const to = resolve(opts.to);
  await mkdir(to, { recursive: true });
  const files: ExtractedFile[] = [];
  const errors: Array<{ path: string; error: string }> = [];

  // Each archive gzip once (a reused entry points at an existing one).
  const gzips = new Map<string, { bytes: number; sha256: string; mtime_ms: number }>();
  for (const e of manifest.entries)
    if ((e.kind === "transcript" || e.kind === "file") && !gzips.has(e.archive))
      gzips.set(e.archive, { bytes: e.bytes, sha256: e.sha256, mtime_ms: e.mtime_ms });
  for (const [archive, expect] of gzips) {
    signal?.throwIfAborted();
    const rel = extractedName(archive);
    const target = safeUnder(to, rel);
    if (!target || !archive.endsWith(".gz") || !safeUnder(dir, archive)) {
      errors.push({ path: archive, error: "an unsafe archive name — skipped" });
      continue;
    }
    const error = await throughPartial(to, target, signal, async (partial) => {
      const got = await gunzipToFile(join(dir, archive), partial, {
        bytesPerS,
        signal,
        exclusive: true,
      });
      if (got.bytes !== expect.bytes || got.sha256 !== expect.sha256)
        throw new Error(
          `${archive} decompressed to ${got.bytes} bytes / ${got.sha256.slice(0, 12)}…, the manifest records ${expect.bytes} / ${expect.sha256.slice(0, 12)}…`,
        );
      const outcome = await place(partial, target, got, expect.mtime_ms, bytesPerS, signal);
      files.push({ path: relative(to, target), from: archive, ...got, outcome });
    });
    if (error !== null) errors.push({ path: rel, error });
  }

  // Each bundle's records, under `state-<pass>/`.
  for (const e of manifest.entries) {
    if (e.kind !== "bundle") continue;
    signal?.throwIfAborted();
    const bundleDir = e.archive.replace(/\.jsonl\.gz$/, "");
    if (!safeUnder(dir, e.archive) || !safeUnder(to, bundleDir) || bundleDir === e.archive) {
      errors.push({ path: e.archive, error: "an unsafe bundle name — skipped" });
      continue;
    }
    let records: Awaited<ReturnType<typeof readBundleRecords>>;
    try {
      records = await readBundleRecords(join(dir, e.archive), null, {
        bytesPerS,
        ...(signal ? { signal } : {}),
      });
    } catch (err) {
      if (signal?.aborted) throw err;
      errors.push({ path: e.archive, error: `does not verify: ${(err as Error).message}` });
      continue;
    }
    for (const f of e.files) {
      const target = safeUnder(to, join(bundleDir, f.path));
      if (!target || !safeUnder(to, f.path)) {
        errors.push({ path: f.path, error: "an unsafe record path — skipped" });
        continue;
      }
      const rec = records.get(f.path);
      const sha = rec?.record.sha256 ?? null;
      if (!rec || rec.data.length !== f.bytes || sha !== f.sha256) {
        errors.push({
          path: relative(to, target),
          error: rec
            ? `${e.archive} holds ${rec.data.length} bytes / ${sha!.slice(0, 12)}… for it, the manifest records ${f.bytes} / ${f.sha256.slice(0, 12)}…`
            : `${e.archive} holds no record for ${f.path}`,
        });
        continue;
      }
      const error = await throughPartial(to, target, signal, async (partial) => {
        await writeFile(partial, rec.data, { flag: "wx" });
        const got = { bytes: rec.data.length, sha256: sha };
        const outcome = await place(partial, target, got, f.mtime_ms, bytesPerS, signal);
        files.push({ path: relative(to, target), from: e.archive, ...got, outcome });
      });
      if (error !== null) errors.push({ path: relative(to, target), error });
    }
  }

  await opts.step?.("extracted", { pr });

  // The plain record: the manifest these files were extracted by (the archiver
  // may have appended to the live one since), then the rest as they are.
  const copied: string[] = [];
  const manifestTarget = join(to, MANIFEST_FILE);
  const manifestError = await throughPartial(to, manifestTarget, signal, async (partial) => {
    await writeFile(partial, snapshot.bytes, { flag: "wx" });
    const got = await fileDigest(partial, { bytesPerS, ...(signal ? { signal } : {}) });
    await place(partial, manifestTarget, got, null, bytesPerS, signal);
    copied.push(MANIFEST_FILE);
  });
  if (manifestError !== null) errors.push({ path: MANIFEST_FILE, error: manifestError });
  for (const name of ["ledger.md", "meta.json"]) {
    const src = join(dir, name);
    try {
      if (!(await lstat(src)).isFile()) continue;
    } catch (err) {
      // Absent is a record the archive never had; any other failure is an
      // incomplete extraction the operator must see.
      if ((err as NodeJS.ErrnoException).code === "ENOENT") continue;
      errors.push({ path: name, error: (err as Error).message });
      continue;
    }
    const target = join(to, name);
    const error = await throughPartial(to, target, signal, async (partial) => {
      await copyFile(src, partial, constants.COPYFILE_EXCL);
      const got = await fileDigest(partial, { bytesPerS, ...(signal ? { signal } : {}) });
      await place(partial, target, got, null, bytesPerS, signal);
      copied.push(name);
    });
    if (error !== null) errors.push({ path: name, error });
  }
  return { ok: true, dir: to, files, copied, errors };
}
