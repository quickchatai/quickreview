// Durable local deploy process. The deploy itself rebuilds dist/, and project
// policy requires that build to re-exec the TUI immediately. Therefore the
// deploy child is detached and identified by a durable run id; every new TUI
// generation attaches to the same log/result instead of starting a second
// deploy or declaring the expected reload a failure.
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { uptime } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { StringDecoder } from "node:string_decoder";

/** The one release-version grammar: deploy.sh's X.Y.Z, optionally -prerelease. */
export const RELEASE_VERSION_RE = /^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.]+)?$/;
/** An ssh destination deploy.sh can be handed as QC_VM_HOST: printable, no
 * space, and never an option (a leading `-` would reach ssh as a flag). */
const VM_HOST_RE = /^(?!-)[\x21-\x7e]+$/;

/** The deploy log's two reads: its size, and a byte range of it. */
export interface LogIo {
  /** The size in bytes, or undefined while the file cannot be stat'ed (the
   * detached child has not opened it yet). */
  size(path: string): number | undefined;
  /** Up to `length` bytes from `position`. */
  read(path: string, position: number, length: number): Buffer;
}

export const FS_LOG_IO: LogIo = {
  size: (path) => {
    try {
      return statSync(path).size;
    } catch {
      return undefined;
    }
  },
  read: (path, position, length) => {
    const fd = openSync(path, "r");
    try {
      const buf = Buffer.alloc(length);
      return buf.subarray(0, readSync(fd, buf, 0, length, position));
    } finally {
      closeSync(fd);
    }
  },
};

/**
 * Follows an append-only log by its new bytes: each `next()` reads only what
 * was appended since the last (nothing at all when the size has not moved),
 * where re-reading the whole file every poll would grow with the log. A
 * UTF-8 character split across two appends comes out whole on the later call.
 */
export class LogTail {
  private offset = 0;
  private readonly decoder = new StringDecoder("utf8");

  constructor(
    private readonly path: string,
    private readonly io: LogIo = FS_LOG_IO,
  ) {}

  next(): string {
    const size = this.io.size(this.path);
    if (size === undefined || size <= this.offset) return "";
    const bytes = this.io.read(this.path, this.offset, size - this.offset);
    this.offset += bytes.length;
    return this.decoder.write(bytes);
  }
}

export interface DurableDeployHandle {
  kill(): void;
}

interface Marker {
  pid: number;
  started_at: string;
  /** Informational only: dispatch and validation key on `pid` (0 = not yet started). */
  state?: "starting" | "running";
}
interface Result {
  code: number | null;
  signal?: string | null;
  error?: string;
}

export class DurableDeployProcess {
  constructor(
    private readonly root: string,
    private readonly stateDir = join(root, "state", "tui-deploy-runs"),
    private readonly pollMs = 250,
    private readonly startupLeaseMs = 5_000,
    private readonly logIo: LogIo = FS_LOG_IO,
  ) {}

  /** `vmHost` is the VM the deploy tab read and drained: deploy.sh gets it as
   * QC_VM_HOST, so the release lands there and never on another host its own
   * default (the inventory's first) or the shell would pick. */
  startOrAttach(
    runId: string,
    version: string,
    vmHost: string,
    onData: (chunk: string) => void,
    onExit: (code: number | null) => void,
  ): DurableDeployHandle {
    if (!/^[A-Za-z0-9._-]{8,120}$/.test(runId)) {
      queueMicrotask(() => {
        onData("invalid durable deploy run id\n");
        onExit(1);
      });
      return { kill: () => {} };
    }
    // The version names the image tag the release pulls; it is an argv word of
    // a script run with the operator's credentials, so only the spelling
    // deploy.sh itself accepts gets that far.
    if (!RELEASE_VERSION_RE.test(version)) {
      queueMicrotask(() => {
        onData(`invalid release version '${version}' (X.Y.Z, optionally -prerelease)\n`);
        onExit(1);
      });
      return { kill: () => {} };
    }
    if (!VM_HOST_RE.test(vmHost)) {
      queueMicrotask(() => {
        onData(`invalid VM host ${JSON.stringify(vmHost)} (an ssh destination, never an option)\n`);
        onExit(1);
      });
      return { kill: () => {} };
    }
    mkdirSync(this.stateDir, { recursive: true });
    const markerPath = join(this.stateDir, `${runId}.started.json`);
    const logPath = join(this.stateDir, `${runId}.log`);
    const resultPath = join(this.stateDir, `${runId}.result.json`);
    let marker = this.readMarker(markerPath);

    if (!marker && !existsSync(resultPath)) {
      // O_EXCL is the one-start gate across TUI generations. The log exists
      // before the detached child, so an immediate re-exec can still attach.
      let markerFd: number | undefined;
      try {
        markerFd = openSync(markerPath, "wx", 0o600);
      } catch {
        marker = this.readMarker(markerPath);
      }
      if (markerFd !== undefined) {
        const startedAt = new Date().toISOString();
        // The marker is valid BEFORE spawn. If this process dies in the tiny
        // startup window, a later attach times out the `starting` lease and
        // fails visibly instead of polling forever or duplicating the run.
        writeFileSync(
          markerFd,
          `${JSON.stringify({ pid: 0, started_at: startedAt, state: "starting" })}\n`,
        );
        closeSync(markerFd);
        closeSync(openSync(logPath, "a", 0o600));
        const child = spawn(
          process.execPath,
          [
            join(this.root, "scripts", "tui-deploy-runner.mjs"),
            this.root,
            logPath,
            resultPath,
            version,
            vmHost,
          ],
          {
            cwd: this.root,
            detached: true,
            stdio: "ignore",
          },
        );
        if (child.pid) {
          marker = { pid: child.pid, started_at: startedAt, state: "running" };
          const tmp = `${markerPath}.tmp-${process.pid}`;
          writeFileSync(tmp, `${JSON.stringify(marker)}\n`, { mode: 0o600 });
          renameSync(tmp, markerPath);
          child.unref();
        } else {
          this.writeFailure(resultPath, "detached deploy runner returned no pid");
        }
        child.on("error", (err) => this.writeFailure(resultPath, String(err)));
      }
    }

    const tail = new LogTail(logPath, this.logIo);
    let done = false;
    const drainLog = (): void => {
      try {
        const text = tail.next();
        if (text !== "") onData(text);
      } catch {
        // The detached child may not have opened its log yet.
      }
    };
    const pump = (): void => {
      if (done) return;
      drainLog();
      const finishWith = (result: Result): void => {
        done = true;
        clearInterval(timer);
        // The runner writes its output before its result: read what landed
        // after this pump's first read so the final lines are not lost.
        drainLog();
        if (result.error) onData(`\ndeploy runner error: ${result.error}\n`);
        // A null code is a signal death; the log keeps which signal it was.
        if (result.code === null && result.signal)
          onData(`\ndeploy process ended by ${result.signal}\n`);
        onExit(result.code);
      };
      const result = this.readResult(resultPath);
      if (result) {
        finishWith(result);
        return;
      }
      const current = this.readMarker(markerPath);
      if (current && current.pid > 0 && !this.runnerAlive(current)) {
        // The runner writes its result before it exits, so a result that
        // landed between the read above and the liveness check wins.
        const late = this.readResult(resultPath);
        if (late) {
          finishWith(late);
          return;
        }
        // Not "the drain remains on": a runner that died after the new boot
        // may already have had it lifted. The tab reads that from the status.
        const error =
          "detached deploy runner exited without a result; the TUI does not lift the drain — the daemon's status says whether it is still on";
        this.writeFailure(resultPath, error);
        finishWith(this.readResult(resultPath) ?? { code: 1, error });
        return;
      }
      let malformedMarkerStale = false;
      if (!current && existsSync(markerPath)) {
        try {
          malformedMarkerStale = Date.now() - statSync(markerPath).mtimeMs > this.startupLeaseMs;
        } catch {
          /* raced a writer; the next pump decides */
        }
      }
      if (
        (current?.pid === 0 && Date.now() - Date.parse(current.started_at) > this.startupLeaseMs) ||
        malformedMarkerStale
      ) {
        done = true;
        clearInterval(timer);
        onData("\ndetached deploy runner never started; drain remains on\n");
        onExit(1);
      }
    };
    const timer = setInterval(pump, this.pollMs);
    timer.unref?.();
    queueMicrotask(pump);

    return {
      kill: () => {
        const current = this.readMarker(markerPath) ?? marker;
        if (!current || current.pid <= 0) return;
        try {
          process.kill(-current.pid, "SIGTERM");
        } catch {
          try {
            process.kill(current.pid, "SIGTERM");
          } catch {
            /* already gone */
          }
        }
      },
    };
  }

  // A runner started before the last boot is gone whatever now holds its
  // pid. Otherwise the run lives while anything in its process group does
  // (the runner leads it, and deploy.sh outlives a runner killed outright),
  // and signal 0 answers that without signalling (EPERM: it exists).
  private runnerAlive(marker: Marker): boolean {
    const started = Date.parse(marker.started_at);
    if (Number.isFinite(started) && started < Date.now() - uptime() * 1000) return false;
    for (const target of [-marker.pid, marker.pid]) {
      try {
        process.kill(target, 0);
        return true;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "EPERM") return true;
      }
    }
    return false;
  }

  private readMarker(path: string): Marker | undefined {
    try {
      const value = JSON.parse(readFileSync(path, "utf8")) as Partial<Marker>;
      return Number.isInteger(value.pid) &&
        (value.pid ?? -1) >= 0 &&
        typeof value.started_at === "string"
        ? (value as Marker)
        : undefined;
    } catch {
      return undefined;
    }
  }

  private writeFailure(path: string, error: string): void {
    if (existsSync(path)) return;
    const tmp = `${path}.tmp-${process.pid}`;
    try {
      writeFileSync(
        tmp,
        `${JSON.stringify({ code: 1, error, finished_at: new Date().toISOString() })}\n`,
        { mode: 0o600 },
      );
      renameSync(tmp, path);
    } catch {
      // The startup lease remains the bounded fallback if even the result
      // write fails.
    }
  }

  private readResult(path: string): Result | undefined {
    try {
      const value = JSON.parse(readFileSync(path, "utf8")) as Partial<Result>;
      return value.code === null || (typeof value.code === "number" && Number.isInteger(value.code))
        ? (value as Result)
        : undefined;
    } catch {
      return undefined;
    }
  }
}
