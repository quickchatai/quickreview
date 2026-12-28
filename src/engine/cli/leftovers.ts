// What a run has on disk while its sessions are open, on record, so that a run that was
// killed leaves nothing behind for good: the next run on that engine, or a look at its
// status, clears what the dead one could not. That is what the CLI keeps of a session,
// and the run's own folders, which hold instructions and tool results.
//
// One small file per session, in `openDir`, written before the CLI starts and removed
// once nothing of the session is left, and one for the run itself, whose folders are
// there before the first session and after the last. The file's name begins with the pid of the
// process it belongs to, so that even one cut short by a crash says whose it was.
import { createHash, randomUUID } from "node:crypto";
import {
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  rmdirSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { hostname, tmpdir } from "node:os";
import { basename, dirname, join, relative } from "node:path";
import type { Env } from "./contract.js";
import { realPath } from "./path.js";
import { hostTag, ONCE_DIR } from "./process.js";

/** Facts about processes, and this one's own: the caller has them already, for the
 * runs it keeps in the background. */
export interface ProcessFacts {
  readonly pid: number;
  /** When this process started, as the system records it; null when it cannot be read. */
  readonly start: string | null;
  /** Is the process with this pid alive and, when `start` is given, the one that started then? */
  alive(pid: number, start?: string): boolean;
}

export interface Leftovers {
  /** On disk before the CLI starts in `work`. `kept`: the CLI keeps something of the
   * session, and deletes it when asked. */
  add(work: string, kept: boolean): void;
  /** The session is over, and the CLI keeps nothing of it. */
  drop(work: string): void;
}

interface OpenRecord {
  /** The machine or container its pid counts in. */
  host: string;
  start: string | null;
  scratch: string;
  work: string;
  /** The CLI is to be asked to forget it. */
  kept: boolean;
  /** Where the CLI kept it: `varsOf` at the time, null for one that was not set. */
  vars: Readonly<Record<string, string | null>>;
}

/** The variables that name the folder a CLI keeps its sessions in, as `env` has them. */
export const varsOf = (names: readonly string[] = [], env: Env): Env =>
  Object.fromEntries(names.map((name) => [name, env[name]]));

/** `command` for a person's own shell, which has `shell`'s variables at best: with `vars`
 * in front, since it looks in another folder without them. */
export function commandWith(vars: Env, shell: Env, command: string): string {
  const all = Object.entries(vars);
  const off = all.filter(([name, v]) => v === undefined && shell[name] !== undefined);
  return [
    ...(off.length > 0 ? ["env", ...off.map(([name]) => `-u ${name}`)] : []),
    ...all.flatMap(([name, v]) =>
      v === undefined ? [] : [`${name}='${v.replaceAll("'", `'\\''`)}'`],
    ),
    command,
  ].join(" ");
}

/** A record's file name: the pid, and something of its own. */
const RECORD = /^(\d+)-[0-9a-f-]+\.json$/;

/** Longest path a unix socket may have, on the system that allows least. */
const SOCKET_PATH_BYTES = 100;

/** Where a run's tool sockets are: a folder of its own under the system's temporary
 * one, since a socket's path must be short and a run's folder seldom is. Its name
 * follows from the run's folder, so whoever clears that knows this one too, and
 * nobody can guess it who does not. */
export function socketDirFor(scratch: string): string {
  const name = `qcr-${createHash("sha256").update(scratch).digest("hex").slice(0, 16)}`;
  const at = join(realPath(tmpdir()), name);
  return Buffer.byteLength(join(at, "00000000.sock")) < SOCKET_PATH_BYTES ? at : join("/tmp", name);
}

/** Take a run's socket folder away: the sockets in it and then the folder, never a tree. */
export function removeSocketDir(dir: string): void {
  try {
    for (const name of readdirSync(dir)) if (name.endsWith(".sock")) unlinkSync(join(dir, name));
    rmdirSync(dir);
  } catch {
    // not there, or not ours
  }
}

/** The record of the process `proc`, whose run's private folder is `scratch`. */
export function recordLeftovers(o: {
  openDir: string;
  scratch: string;
  proc: ProcessFacts;
  /** `varsOf` this run's environment. */
  vars?: Env;
}): Leftovers {
  const files = new Map<string, string>();
  return {
    add(work, kept) {
      if (files.has(work)) return;
      mkdirSync(o.openDir, { recursive: true, mode: 0o700 });
      const file = join(o.openDir, `${o.proc.pid}-${randomUUID()}.json`);
      const record: OpenRecord = {
        host: hostname(),
        start: o.proc.start,
        scratch: realPath(o.scratch),
        work,
        kept,
        vars: Object.fromEntries(Object.entries(o.vars ?? {}).map(([n, v]) => [n, v ?? null])),
      };
      writeFileSync(file, JSON.stringify(record), { mode: 0o600, flag: "wx" });
      files.set(work, file);
    },
    drop(work) {
      const file = files.get(work);
      if (file === undefined) return;
      files.delete(work);
      rmSync(file, { force: true });
    },
  };
}

function readRecord(file: string): OpenRecord | null {
  try {
    const r = JSON.parse(readFileSync(file, "utf8")) as Partial<OpenRecord>;
    if (typeof r.scratch !== "string" || typeof r.work !== "string") return null;
    return {
      host: typeof r.host === "string" ? r.host : hostname(),
      start: typeof r.start === "string" ? r.start : null,
      scratch: r.scratch,
      work: r.work,
      kept: r.kept !== false,
      vars: Object.fromEntries(
        Object.entries(r.vars ?? {}).filter(([, v]) => v === null || typeof v === "string"),
      ),
    };
  } catch {
    return null;
  }
}

/** Longer ago than a run goes on, but for a long scan. */
const isOld = (file: string): boolean => {
  const at = statSync(file, { throwIfNoEntry: false })?.mtimeMs;
  return at !== undefined && Date.now() - at > 3 * 24 * 60 * 60_000;
};

const list = (dir: string): string[] => {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
};

/** Are these the folders of a run? What a record names is lost: the run's folder here,
 * and all the CLI has of the session's, which for any other folder is a person's own
 * work. And a record is a file that whoever runs as this person can write, the
 * reviewer's shell too. So it is believed only of a folder that lies where runs get
 * theirs, under a name they get there, and of a session's folder in it. Both with links
 * followed, since a link may stand there that leads anywhere. */
function ofARun(r: OpenRecord, tmpDir: string): boolean {
  const scratch = realPath(r.scratch);
  return (
    dirname(scratch) === realPath(tmpDir) &&
    /^(?:review|scan)-/.test(basename(scratch)) &&
    /^cli[\\/]\d+[\\/]work$/.test(relative(scratch, realPath(r.work)))
  );
}

/**
 * Clear what dead processes left: ask the CLI to `forget` each session it kept, then
 * remove the run's folders and then its records. Resolves with the lines a person must
 * act on; what could not be forgotten stays on record and is tried again. A record that
 * names no folders of a run is only removed. The folders of single calls go as well.
 * Where nothing ever ran it is two looks for a folder.
 *
 * A record is all that leads to a run's folders, so it goes after them, run by run: a
 * sweep may be cut short at any point, by `late` or with its process.
 */
export async function sweepLeftovers(o: {
  openDir: string;
  /** Where every run's private folder is made. */
  tmpDir: string;
  proc: ProcessFacts;
  /** `vars`: what the record says of the variables that name the CLI's folder. */
  forget: (work: string, vars: OpenRecord["vars"]) => Promise<string | null>;
  /** Has this taken long enough? Asked before each `forget`; what is not reached stays on
   * record for the next sweep. Omitted: it never has. */
  late?: () => boolean;
}): Promise<readonly string[]> {
  const lines: string[] = [];
  /** The sessions of each dead run, by its folder. */
  const runs = new Map<string, { file: string; r: OpenRecord; dead: boolean }[]>();
  // Whether a process lives cannot be seen from another machine or container that has the
  // same state home, so what is of one goes only when it is old. A machine's name can also
  // change under a long run: it still has its process here.
  const gone = (at: string, ours: boolean, pid: number, start?: string): boolean =>
    !o.proc.alive(pid, start) && (ours || isOld(at));
  for (const name of list(o.openDir)) {
    const pid = Number(RECORD.exec(name)?.[1]);
    if (!Number.isSafeInteger(pid)) continue;
    const file = join(o.openDir, name);
    const r = readRecord(file);
    const dead = gone(file, r === null || r.host === hostname(), pid, r?.start ?? undefined);
    if (r !== null && ofARun(r, o.tmpDir))
      runs.set(r.scratch, [...(runs.get(r.scratch) ?? []), { file, r, dead }]);
    // One that cannot be read: the process died while it wrote it, before any start.
    else if (dead) rmSync(file, { force: true });
  }
  for (const [scratch, sessions] of runs) {
    // Its first record is as old as the run. Its last one says that it still goes on.
    if (!sessions.every((s) => s.dead)) continue;
    removeSocketDir(socketDirFor(scratch));
    const forgotten: string[] = [];
    for (const { file, r } of sessions) {
      if (r.kept && o.late?.() === true) break;
      let left: string | null;
      try {
        left = r.kept ? await o.forget(r.work, r.vars) : null;
      } catch (e) {
        left = `could not clear ${r.work}: ${e instanceof Error ? e.message : String(e)}`;
      }
      if (left === null) forgotten.push(file);
      else lines.push(left);
    }
    // While the CLI still keeps something of a session, the run's folder stays.
    if (forgotten.length === sessions.length) rmSync(scratch, { recursive: true, force: true });
    for (const file of forgotten) rmSync(file, { force: true });
  }
  for (const name of list(o.tmpDir)) {
    const [, pid, host] = ONCE_DIR.exec(name) ?? [];
    const at = join(o.tmpDir, name);
    if (pid !== undefined && gone(at, host === hostTag(), Number(pid)))
      rmSync(at, { recursive: true, force: true });
  }
  return lines;
}
