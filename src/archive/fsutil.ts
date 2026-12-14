// The archiver's file primitives:
// every one async — file I/O and fsync through `fs.promises` (the libuv
// threadpool), gzip on node:zlib's async streams (also the threadpool), a
// token-bucket rate cap, and the atomic tmp + fsync + rename +
// directory-fsync write the manifests use. Hashing runs on the event loop's
// thread, one stream chunk at a time.
//
// A temporary name always ends in `.partial` (never `.jsonl`), so crash
// recovery can delete strays by suffix and neither the receipt scan nor
// authwatch ever reads a half-written file.
import { createHash, type Hash } from "node:crypto";
import { constants, createReadStream, createWriteStream } from "node:fs";
import { copyFile, link, lstat, open, rename, rmdir, unlink, utimes } from "node:fs/promises";
import { basename, dirname, join, relative, resolve } from "node:path";
import { Transform, Writable, type TransformCallback } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createGunzip, createGzip } from "node:zlib";

/** The suffix every in-progress archive file carries. */
export const PARTIAL_SUFFIX = ".partial";

/** Read chunks of 1 MiB. */
export const CHUNK_BYTES = 1024 * 1024;

/** fsync one file (its data and metadata) on the threadpool. */
export async function fsyncFile(path: string): Promise<void> {
  const fh = await open(path, "r");
  try {
    await fh.sync();
  } finally {
    await fh.close();
  }
}

/** fsync a directory, so a rename or a new entry in it is durable. */
export async function fsyncDir(dir: string): Promise<void> {
  const fh = await open(dir, "r");
  try {
    await fh.sync();
  } finally {
    await fh.close();
  }
}

/** Unlink `path`; a missing file is not an error. */
export async function unlinkIfPresent(path: string): Promise<boolean> {
  try {
    await unlink(path);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw err;
  }
}

/**
 * Write JSON atomically: `<path>.partial`, fsync, rename over `<path>`, fsync
 * the directory. A crash leaves either the old file or the new one, never a
 * torn one (and at worst a stray `.partial` that recovery deletes).
 */
export async function writeJsonAtomic(path: string, value: unknown): Promise<void> {
  await writeTextAtomic(path, jsonText(value));
}

/** The one text form of an archive JSON file (one-space indent, trailing
 * newline); the manifest and the atomic JSON writer both use it. */
export const jsonText = (value: unknown): string => `${JSON.stringify(value, null, 1)}\n`;

/** The same for text already serialised (a caller that measures its own
 * synchronous stringify). */
export async function writeTextAtomic(path: string, text: string): Promise<void> {
  const tmp = `${path}${PARTIAL_SUFFIX}`;
  const fh = await open(tmp, "w");
  try {
    await fh.writeFile(text, "utf8");
    await fh.sync();
  } finally {
    await fh.close();
  }
  await rename(tmp, path);
  await fsyncDir(dirname(path));
}

/** `query` of the nearest existing ancestor of `path` (itself first): a
 * directory not created yet will be created on that one's filesystem. Any
 * failure but a missing path is thrown, and so is a missing root. */
export async function atNearestExisting<T>(
  path: string,
  query: (p: string) => Promise<T>,
): Promise<T> {
  let p = resolve(path);
  for (;;) {
    try {
      return await query(p);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
      const up = dirname(p);
      if (up === p) throw err;
      p = up;
    }
  }
}

/** The name a link-less placement stages its copy under: never the final name,
 * so a crash mid-copy cannot leave a torn file there. */
export const PLACE_STAGING_SUFFIX = ".place-partial";
export const placeStagingOf = (to: string): string => `${to}${PLACE_STAGING_SUFFIX}`;

/** Codes for a filesystem that cannot make a hard link. */
const NO_LINK = new Set(["EPERM", "ENOTSUP", "EOPNOTSUPP", "ENOSYS"]);

/**
 * Move `from` to `to` WITHOUT replacing anything already at `to`: a hard link
 * (which fails on EEXIST), then the old name unlinked. Returns "exists" — with
 * `from` left in place — when `to` is taken. On a filesystem without hard
 * links it copies the verified source to a staging name it creates
 * exclusively, syncs it, reserves `to` with an exclusive create, and renames
 * the copy over that reservation only while it is still its own empty file;
 * then it removes the old name. Neither a file already at the staging name
 * nor one at `to` is ever removed or replaced. A crash between the link and
 * the unlink leaves both names on one inode, which recovery's stray-partial
 * sweep tidies; a crash between the reservation and its rename leaves an
 * empty file at `to`, which no later placement replaces.
 */
export async function renameNoReplace(from: string, to: string): Promise<"placed" | "exists"> {
  try {
    await link(from, to);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code ?? "";
    if (code === "EEXIST") return "exists";
    if (!NO_LINK.has(code)) throw err;
    return placeByCopy(from, to);
  }
  await unlink(from);
  return "placed";
}

/** The link-less half of `renameNoReplace`. */
async function placeByCopy(from: string, to: string): Promise<"placed" | "exists"> {
  const source = await lstat(from);
  const staging = placeStagingOf(to);
  try {
    await copyFile(from, staging, constants.COPYFILE_EXCL);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "EEXIST")
      throw new Error(
        `${staging} already exists — a placement never removes a file it did not create`,
        { cause: e },
      );
    await unlinkIfPresent(staging).catch(() => undefined);
    throw e;
  }
  // `to` is published only over the empty file this call created there.
  let reserved: FileIdentity | null = null;
  const stillReserved = async (): Promise<boolean> => {
    const now = await identityOrGone(to);
    return now !== null && now.size === 0 && sameIdentity(reserved, now);
  };
  try {
    await utimes(staging, source.atime, source.mtime);
    await fsyncFile(staging);
    reserved = await createEmpty(to);
    if (reserved === null || !(await stillReserved())) {
      await unlink(staging);
      return "exists";
    }
    await rename(staging, to);
    reserved = null;
  } catch (e) {
    await unlinkIfPresent(staging).catch(() => undefined);
    if (reserved && (await stillReserved().catch(() => false)))
      await unlinkIfPresent(to).catch(() => undefined);
    throw e;
  }
  await unlink(from);
  return "placed";
}

/** Create `path` as an empty file, exclusively: its identity, or null when
 * something is already there. */
async function createEmpty(path: string): Promise<FileIdentity | null> {
  let fh;
  try {
    fh = await open(path, "wx");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EEXIST") return null;
    throw err;
  }
  try {
    const st = await fh.stat();
    return { dev: st.dev, ino: st.ino, size: st.size, mtimeMs: st.mtimeMs };
  } finally {
    await fh.close();
  }
}

/** `identityOf`, with a missing path as null. */
async function identityOrGone(path: string): Promise<FileIdentity | null> {
  try {
    return await identityOf(path);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
}

/** A file's identity: a change in any of these between the hash and the
 * unlink means the bytes hashed may not be the bytes on disk. */
export interface FileIdentity {
  dev: number;
  ino: number;
  size: number;
  mtimeMs: number;
}

/** `lstat` as an identity; null when the path is not a regular file. */
export async function identityOf(path: string): Promise<FileIdentity | null> {
  const st = await lstat(path);
  if (!st.isFile()) return null;
  return { dev: st.dev, ino: st.ino, size: st.size, mtimeMs: st.mtimeMs };
}

/** Is nothing at `path` at all — no file, directory or link? A nonregular
 * entry there is present, never absent. */
export async function pathAbsent(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return false;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return true;
    throw err;
  }
}

export const sameIdentity = (a: FileIdentity | null, b: FileIdentity | null): boolean =>
  a !== null &&
  b !== null &&
  a.dev === b.dev &&
  a.ino === b.ino &&
  a.size === b.size &&
  a.mtimeMs === b.mtimeMs;

/** Does a recorded identity (a manifest entry's fields) name exactly this
 * live file? An unrecorded dev or ino never matches. */
export const sameRecordedIdentity = (
  rec: { dev: number | null; ino: number | null; bytes: number; mtime_ms: number } | undefined,
  id: FileIdentity | null,
): boolean =>
  rec !== undefined &&
  rec.dev !== null &&
  rec.ino !== null &&
  sameIdentity({ dev: rec.dev, ino: rec.ino, size: rec.bytes, mtimeMs: rec.mtime_ms }, id);

/** Is the file at `now` still the one `expected` named, with exactly the bytes
 * that were read from it? The one stability test after a completed read. */
export const unchangedAfterRead = (
  expected: FileIdentity,
  now: FileIdentity | null,
  bytesRead: number,
): boolean => sameIdentity(expected, now) && bytesRead === expected.size;

/** The item for a session file named in a session's meta: the one whose
 * root-relative path is the file's, else the first with the same base name.
 * The one matching rule of the legacy-transcript migration. */
export function findBySessionFile<T>(
  items: Iterable<T>,
  pathOf: (item: T) => string,
  root: string,
  sessionFile: string,
): T | undefined {
  const list = [...items];
  const rel = relative(root, sessionFile);
  const name = basename(sessionFile);
  return list.find((i) => pathOf(i) === rel) ?? list.find((i) => basename(pathOf(i)) === name);
}

/** Non-recursive rmdir: an emptied dir goes (true); a dir with anything left,
 * changed or already gone stays (false). */
export async function removeEmptyDir(dir: string): Promise<boolean> {
  try {
    await rmdir(dir);
    return true;
  } catch {
    return false;
  }
}

/** A pass-through that hashes and counts what flows by. */
export class HashTap extends Transform {
  private readonly hash: Hash = createHash("sha256");
  bytes = 0;
  private digestHex: string | null = null;

  override _transform(chunk: Buffer, _enc: BufferEncoding, cb: TransformCallback): void {
    this.hash.update(chunk);
    this.bytes += chunk.length;
    cb(null, chunk);
  }

  /** The sha256 of everything that passed (valid once the stream ended). */
  digest(): string {
    this.digestHex ??= this.hash.digest("hex");
    return this.digestHex;
  }
}

/**
 * A token-bucket rate cap on a stream's throughput: a chunk is passed on no
 * earlier than its share of `bytesPerS` allows. The wait is a timer, so the
 * loop runs other work meanwhile; an abort ends the wait at once.
 */
export class RateLimit extends Transform {
  private sent = 0;
  private readonly started: number;

  constructor(
    private readonly bytesPerS: number,
    private readonly signal?: AbortSignal,
    private readonly clock: () => number = () => Date.now(),
  ) {
    super();
    this.started = clock();
  }

  override _transform(chunk: Buffer, _enc: BufferEncoding, cb: TransformCallback): void {
    this.sent += chunk.length;
    const due = this.started + (this.sent / this.bytesPerS) * 1000;
    const wait = due - this.clock();
    if (!(wait > 0) || !Number.isFinite(this.bytesPerS) || this.bytesPerS <= 0) {
      cb(null, chunk);
      return;
    }
    if (this.signal?.aborted) {
      cb(this.signal.reason instanceof Error ? this.signal.reason : new Error("aborted"));
      return;
    }
    const t = setTimeout(() => {
      this.signal?.removeEventListener("abort", onAbort);
      cb(null, chunk);
    }, wait);
    const onAbort = (): void => {
      clearTimeout(t);
      cb(this.signal!.reason instanceof Error ? this.signal!.reason : new Error("aborted"));
    };
    this.signal?.addEventListener("abort", onAbort, { once: true });
  }
}

/** A pass-through that hashes the first `limit` bytes it sees. */
class PrefixTap extends Transform {
  private readonly hash: Hash = createHash("sha256");
  private seen = 0;
  constructor(private readonly limit: number) {
    super();
  }
  override _transform(chunk: Buffer, _enc: BufferEncoding, cb: TransformCallback): void {
    if (this.seen < this.limit) {
      const take = Math.min(chunk.length, this.limit - this.seen);
      this.hash.update(take === chunk.length ? chunk : chunk.subarray(0, take));
      this.seen += take;
    }
    cb(null, chunk);
  }
  /** The prefix's sha256, or null when fewer than `limit` bytes passed. */
  digest(): string | null {
    return this.seen === this.limit ? this.hash.digest("hex") : null;
  }
}

/** A sink that drops what it is handed (the verify read needs only the tap). */
const discard = (): Writable =>
  new Writable({
    write(_chunk, _enc, cb) {
      cb();
    },
  });

export interface GzipResult {
  /** The source's length and sha256, as read. */
  bytes: number;
  sha256: string;
  /** sha256 of the source's first `prefixBytes` bytes (null when the source
   * is shorter or none was asked for). */
  prefixSha256: string | null;
  /** The gzip file's length. */
  gzBytes: number;
}

/**
 * Stream `src` through the rate cap, a sha256 tap (and, with `prefixBytes`, a
 * sha256 of its first bytes) and gzip into `dest`, then fsync `dest`. Every
 * byte is read and compressed on the threadpool in 1 MiB chunks; the signal
 * destroys the streams (the partial is the caller's to remove).
 */
export async function gzipFile(
  src: string,
  dest: string,
  opts: { level: number; bytesPerS: number; signal?: AbortSignal; prefixBytes?: number },
): Promise<GzipResult> {
  const tap = new HashTap();
  const prefix = opts.prefixBytes !== undefined ? new PrefixTap(opts.prefixBytes) : null;
  const stages: Transform[] = [new RateLimit(opts.bytesPerS, opts.signal), tap];
  if (prefix) stages.push(prefix);
  await pipeline(
    createReadStream(src, { highWaterMark: CHUNK_BYTES }),
    ...(stages as [Transform, ...Transform[]]),
    createGzip({ level: opts.level }),
    createWriteStream(dest),
    { signal: opts.signal },
  );
  await fsyncFile(dest);
  const gz = await identityOf(dest);
  return {
    bytes: tap.bytes,
    sha256: tap.digest(),
    prefixSha256: prefix?.digest() ?? null,
    gzBytes: gz?.size ?? 0,
  };
}

/** Stream a file — decompressed first with `gz` — through the rate cap and
 * report the length and sha256 of its bytes, and (with `prefixBytes`) the
 * sha256 of their first `prefixBytes`. */
export async function fileDigestWithPrefix(
  path: string,
  opts: { bytesPerS: number; signal?: AbortSignal; prefixBytes?: number; gz?: boolean },
): Promise<{ bytes: number; sha256: string; prefixSha256: string | null }> {
  const tap = new HashTap();
  const prefix = opts.prefixBytes !== undefined ? new PrefixTap(opts.prefixBytes) : null;
  const stages: Transform[] = [new RateLimit(opts.bytesPerS, opts.signal)];
  if (opts.gz) stages.push(createGunzip());
  stages.push(tap);
  if (prefix) stages.push(prefix);
  await pipeline(
    createReadStream(path, { highWaterMark: CHUNK_BYTES }),
    ...(stages as [Transform, ...Transform[]]),
    discard(),
    { signal: opts.signal },
  );
  return { bytes: tap.bytes, sha256: tap.digest(), prefixSha256: prefix?.digest() ?? null };
}

/** Stream-decompress `gz` and report the length and sha256 of what came out. */
export async function gunzipDigest(
  gz: string,
  opts: { bytesPerS: number; signal?: AbortSignal },
): Promise<{ bytes: number; sha256: string }> {
  const { bytes, sha256 } = await fileDigestWithPrefix(gz, { ...opts, gz: true });
  return { bytes, sha256 };
}

/** Stream a plain file's length and sha256. */
export async function fileDigest(
  path: string,
  opts: { bytesPerS: number; signal?: AbortSignal },
): Promise<{ bytes: number; sha256: string }> {
  const { bytes, sha256 } = await fileDigestWithPrefix(path, opts);
  return { bytes, sha256 };
}

/** Is `err` zlib refusing the stream (a `Z_*` code: bad header, bad data, a
 * truncated end) — as opposed to the file not being readable? */
export function isZlibError(err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === "string" && code.startsWith("Z_");
}

/** `<dir>/<name>` → `<dir>/<name>.partial`. */
export const partialOf = (path: string): string =>
  join(dirname(path), `${basename(path)}${PARTIAL_SUFFIX}`);

export type GzipVerification =
  | { kind: "verified" }
  | { kind: "error"; error: Error }
  | { kind: "mismatch"; actual: { bytes: number; sha256: string } };

/** One round-trip policy for ordinary files and sealed databases. */
export async function verifyGzip(
  path: string,
  expected: { bytes: number; sha256: string },
  opts: { bytesPerS: number; signal?: AbortSignal },
): Promise<GzipVerification> {
  let actual: { bytes: number; sha256: string };
  try {
    actual = await gunzipDigest(path, opts);
  } catch (error) {
    if (opts.signal?.aborted) throw error;
    return { kind: "error", error: error instanceof Error ? error : new Error(String(error)) };
  }
  return actual.bytes === expected.bytes && actual.sha256 === expected.sha256
    ? { kind: "verified" }
    : { kind: "mismatch", actual };
}

/** Stream the same bounded, rate-limited decompression for restore/extract. */
export async function gunzipToFile(
  gz: string,
  output: string,
  opts: { bytesPerS: number; signal?: AbortSignal; exclusive?: boolean },
): Promise<{ bytes: number; sha256: string }> {
  const tap = new HashTap();
  await pipeline(
    createReadStream(gz, { highWaterMark: CHUNK_BYTES }),
    new RateLimit(opts.bytesPerS, opts.signal),
    createGunzip(),
    tap,
    createWriteStream(output, { flags: opts.exclusive ? "wx" : "w" }),
    { signal: opts.signal },
  );
  return { bytes: tap.bytes, sha256: tap.digest() };
}
