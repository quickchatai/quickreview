// A small subprocess helper for the AACR-Bench harness. Deliberately separate
// from the daemon's tmux/exec plumbing: the harness runs in its own sandbox
// image and must never share a code path that could reach a live session.

import { spawn } from "node:child_process";
import { appendFileSync } from "node:fs";

/** pipeline.py `apply_defaults`: `--timeout-minutes` None → 30 — the review
 * budget the harness gives every reviewer it runs, which the arms run in the
 * shape of. */
export const HARNESS_TIMEOUT_MIN = 30;

/** Git without any system or global config and never prompting (core: the
 * round hands it to its reviewer, packages/pi-plugin/src/envstrip.ts). */
export { GIT_ISOLATION_ENV } from "@quickchatai/pi-quickreview/src/envstrip.js";

export interface ExecResult {
  code: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

export interface ExecOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  /** Cap on captured stdout; git diffs of a big PR must not exhaust memory. */
  maxBytes?: number;
}

/** Names the file a case host reports its timed commands in (casehost.ts):
 * `+<pgid>` when one starts and `-<pgid>` when it ends. A timed command leads
 * a process group of its own, out of reach of the kill that takes the host's
 * group down, so the pool stops any still running when the host ends. */
export const COMMAND_GROUPS_ENV = "QCR_CASE_HOST_GROUPS";

function reportGroup(mark: "+" | "-", pgid: number): void {
  const file = process.env[COMMAND_GROUPS_ENV];
  if (!file) return;
  try {
    appendFileSync(file, `${mark}${pgid}\n`);
  } catch {
    // The pool stops what it was told of; a lost line costs only that group.
  }
}

/** Run a command to completion with argv (never a shell), capture its output. */
export function run(bin: string, args: string[], o: ExecOptions = {}): Promise<ExecResult> {
  return new Promise((resolve) => {
    const processGroup = process.platform !== "win32" && Boolean(o.timeoutMs);
    const child = spawn(bin, args, {
      cwd: o.cwd,
      env: o.env ?? process.env,
      stdio: ["ignore", "pipe", "pipe"],
      detached: processGroup,
    });
    const group = processGroup ? child.pid : undefined;
    if (group !== undefined) reportGroup("+", group);
    const max = o.maxBytes ?? 64 * 1024 * 1024;
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let outBytes = 0;
    let timedOut = false;
    child.stdout.on("data", (b: Buffer) => {
      if (outBytes < max) out.push(b);
      outBytes += b.length;
    });
    child.stderr.on("data", (b: Buffer) => {
      if (err.length < 4096) err.push(b);
    });
    const timer = o.timeoutMs
      ? setTimeout(() => {
          timedOut = true;
          if (processGroup && child.pid !== undefined) {
            try {
              process.kill(-child.pid, "SIGKILL");
            } catch {
              child.kill("SIGKILL");
            }
          } else child.kill("SIGKILL");
        }, o.timeoutMs)
      : null;
    child.on("error", (e) => {
      if (timer) clearTimeout(timer);
      if (group !== undefined) reportGroup("-", group);
      resolve({ code: 127, stdout: "", stderr: String(e), timedOut });
    });
    child.on("close", (code) => {
      if (timer) clearTimeout(timer);
      if (group !== undefined) reportGroup("-", group);
      resolve({
        code: code ?? 1,
        stdout: Buffer.concat(out).toString("utf8"),
        stderr: Buffer.concat(err).toString("utf8"),
        timedOut,
      });
    });
  });
}

/** `run`, but a non-zero exit throws with the command and its stderr. */
export async function must(bin: string, args: string[], o: ExecOptions = {}): Promise<string> {
  const r = await run(bin, args, o);
  if (r.code !== 0) {
    throw new Error(
      `${bin} ${args.join(" ")} failed (${r.timedOut ? "timeout" : `exit ${r.code}`}): ${r.stderr.trim().slice(0, 600)}`,
    );
  }
  return r.stdout;
}
