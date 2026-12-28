// One process of a CLI: started, read line by line, stopped. This is the only file
// that starts one.
//
// It runs in our own process group, so that whatever ends a run as a whole (Ctrl-C,
// the kills of a background run's watchdog) reaches it too.
import { spawn, type ChildProcess } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { dirname, isAbsolute, join, relative } from "node:path";
import { StringDecoder } from "node:string_decoder";
import type { CliExit, CliStart, RunOnce } from "./contract.js";

/** How long a stop waits after each step: SIGINT now, SIGTERM after `term`, SIGKILL
 * after `kill` more. The first lets a CLI still say what its turn cost. */
export const STOP_MS = { term: 3_000, kill: 2_000 } as const;

/** The end of stderr that is kept. */
const STDERR_CHARS = 4_000;
/** A process that has ended is done once its output is closed, or after this long:
 * a helper it left behind may hold the pipe open. */
const DRAIN_MS = 1_000;
const RUN_ONCE_MS = 60_000;

export interface CliProcess {
  /** undefined: it could not be started. */
  readonly pid: number | undefined;
  /** Settles once the process is gone and its output read. Never rejects. */
  readonly done: Promise<CliExit>;
  /** Stop it, step by step. Calling it again changes nothing. */
  stop(): void;
}

/** Write a start's files, each new and readable by this user alone. */
function writeFiles(dir: string, files: CliStart["files"]): void {
  for (const [name, text] of Object.entries(files ?? {})) {
    const file = join(dir, name);
    const inside = relative(dir, file);
    if (isAbsolute(name) || inside === "" || inside.startsWith(".."))
      throw new Error(`a start's file must lie in its own folder, got ${JSON.stringify(name)}`);
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    // Removed first: a link standing there must not say where the text goes.
    rmSync(file, { force: true });
    writeFileSync(file, text, { mode: 0o600, flag: "wx" });
  }
}

/** Hand on whole lines of a stream, split at line feeds alone: text inside a JSON
 * line may hold other line separators. The function it returns hands on what is
 * left at the end without one. */
function eachLine(stream: NodeJS.ReadableStream, onLine: (line: string) => void): () => void {
  const decoder = new StringDecoder("utf8");
  let parts: string[] = [];
  stream.on("data", (chunk: Buffer) => {
    const pieces = decoder.write(chunk).split("\n");
    for (const piece of pieces.slice(0, -1)) {
      const line = parts.join("") + piece;
      parts = [];
      onLine(line.endsWith("\r") ? line.slice(0, -1) : line);
    }
    parts.push(pieces.at(-1)!);
  });
  return () => {
    const rest = parts.join("") + decoder.end();
    if (rest !== "") onLine(rest);
  };
}

/**
 * Start the CLI in `work` with `start`'s arguments, files and stdin. `env` is the
 * whole environment, `start.env` already in it (env.ts `cliEnv`). `argv0` is the
 * command's name as a person types it: a version manager puts one program under many
 * names and tells them apart by it. A CLI that cannot be started ends with neither a
 * code nor a signal, and the reason in `stderr`.
 */
export function startCli(o: {
  exe: string;
  argv0?: string;
  start: CliStart;
  dir: string;
  work: string;
  env: Record<string, string>;
  onLine: (line: string) => void;
}): CliProcess {
  const notStarted = (reason: Promise<unknown>): CliProcess => ({
    pid: undefined,
    done: reason.then((e) => ({
      code: null,
      signal: null,
      stderr: e instanceof Error ? e.message : String(e),
    })),
    stop: () => {},
  });
  let child: ChildProcess;
  try {
    writeFiles(o.dir, o.start.files);
    child = spawn(o.exe, [...o.start.args], {
      cwd: o.work,
      env: o.env,
      stdio: ["pipe", "pipe", "pipe"],
      ...(o.argv0 !== undefined ? { argv0: o.argv0 } : {}),
    });
  } catch (e) {
    return notStarted(Promise.resolve(e));
  }
  const { stdin, stdout, stderr: errout } = child;
  // With no file descriptor left there is a child without streams, and the reason comes
  // as an event a moment later. Nobody listening for that would end our own process.
  if (!stdin || !stdout || !errout)
    return notStarted(new Promise((resolve) => child.once("error", resolve)));

  let stderr = "";
  let exit: Pick<CliExit, "code" | "signal"> | undefined;
  const timers = new Set<ReturnType<typeof setTimeout>>();
  const after = (ms: number, step: () => void): void => {
    timers.add(setTimeout(step, ms));
  };
  const done = new Promise<CliExit>((resolve) => {
    const flush = eachLine(stdout, o.onLine);
    const errors = new StringDecoder("utf8");
    errout.on("data", (chunk: Buffer) => {
      stderr = (stderr + errors.write(chunk)).slice(-STDERR_CHARS);
    });
    let over = false;
    const finish = (): void => {
      if (over) return;
      over = true;
      for (const timer of timers) clearTimeout(timer);
      flush();
      for (const stream of [stdin, stdout, errout]) stream.destroy();
      resolve({ code: exit?.code ?? null, signal: exit?.signal ?? null, stderr });
    };
    child.on("error", (e) => {
      // Also a signal that could not be sent; only a failed start ends here.
      if (child.pid !== undefined) return;
      stderr = e.message;
      finish();
    });
    child.on("exit", (code, signal) => {
      exit = { code, signal };
      after(DRAIN_MS, finish);
    });
    child.on("close", finish);
  });

  // A CLI that ends without reading its message closes the pipe: its exit says why.
  stdin.on("error", () => {});
  stdin.end(o.start.stdin ?? "");

  let stopping = false;
  const signal = (name: NodeJS.Signals): void => {
    if (exit === undefined) child.kill(name);
  };
  return {
    pid: child.pid,
    done,
    stop() {
      if (stopping || child.pid === undefined || exit !== undefined) return;
      stopping = true;
      signal("SIGINT");
      after(STOP_MS.term, () => signal("SIGTERM"));
      after(STOP_MS.term + STOP_MS.kill, () => signal("SIGKILL"));
    },
  };
}

/** The folder of a command that is run once. It is on no record: its name has the pid of
 * the process it belongs to, and the machine or container (`hostTag`) that pid counts in. */
export const ONCE_DIR = /^once-(\d+)-([0-9a-f]{8})-/;
export const hostTag = (): string =>
  createHash("sha256").update(hostname()).digest("hex").slice(0, 8);

/**
 * The command run once, outside any session. Each call runs in a folder of its own
 * under `scratch`, new and removed afterwards; two calls wait for each other, since
 * `dir` is one name. A call past its time is stopped, and its stderr says so.
 */
export function runOnceIn(o: {
  exe: string;
  argv0?: string;
  scratch: string;
  env: Record<string, string>;
}): RunOnce {
  const dir = join(o.scratch, `once-${process.pid}-${hostTag()}-${randomUUID().slice(0, 8)}`);
  const work = join(dir, "work");
  let last: Promise<unknown> = Promise.resolve();
  const run = async (
    args: readonly string[],
    given: Parameters<RunOnce>[1] = {},
  ): ReturnType<RunOnce> => {
    mkdirSync(work, { recursive: true, mode: 0o700 });
    const lines: string[] = [];
    const timeoutMs = given.timeoutMs ?? RUN_ONCE_MS;
    let late = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const proc = startCli({
        exe: o.exe,
        ...(o.argv0 !== undefined ? { argv0: o.argv0 } : {}),
        start: { args, ...given },
        dir,
        work,
        env: o.env,
        onLine: (line) => lines.push(line),
      });
      timer = setTimeout(() => {
        late = true;
        proc.stop();
      }, timeoutMs);
      const exit = await proc.done;
      return {
        ...exit,
        stdout: lines.join("\n"),
        ...(late
          ? { stderr: `${exit.stderr}\nno answer within ${Math.round(timeoutMs / 1000)} s`.trim() }
          : {}),
      };
    } finally {
      clearTimeout(timer);
      rmSync(dir, { recursive: true, force: true });
    }
  };
  const once = (...call: Parameters<RunOnce>): ReturnType<RunOnce> => {
    const mine = last.then(() => run(...call));
    last = mine.catch(() => {});
    return mine;
  };
  return Object.assign(once, { dir });
}
