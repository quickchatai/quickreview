// OnboardingEngine: the onboarding wizard's checklist, the plugin's setup
// checklist (@quickchatai/pi-quickreview/src/setupchecklist.ts, the step registry
// and its engine) bound to this app's adapters and state. pi is a thin
// driver over it (extensions/onboarding.ts registers one tool per step); the
// engine itself is fully drivable from tests and from a non-LLM fallback
// entry, and nothing in here touches the network, Docker, or a real pi except
// through the adapters.
//
// What this module adds to the core's checklist:
//   - the wizard's adapter set (OnboardAdapters) and its step type;
//   - where the checklist lives: state/onboarding/checklist.json, tmp+rename
//     atomic, re-verified on resume (the core's resumability contract);
//   - the finish path's first-run marker, state/companion/first-run.json
//     ({"completed_at": "<iso>"}), written exactly once: the contract the
//     companion's first-run greeting consumes. Keep the path and shape
//     stable.
import {
  SetupChecklist,
  checklistCompleteNow,
  readChecklistFile,
  type ChecklistAdapters,
  type ChecklistFile,
  type SetupStep,
  type StepContext as ChecklistStepContext,
  type StepRegistry,
  type VerifyAllResult,
} from "@quickchatai/pi-quickreview/src/setupchecklist.js";
import { loadConfig } from "../config.js";
import type { StepForward, StepForwardRequest } from "./stepforward.js";
import type { ExecFileException } from "node:child_process";
import { randomUUID } from "node:crypto";
import { linkSync, mkdirSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

export {
  CHECKLIST_VERSION,
  failures,
  readTextOrNull,
  writeAtomic,
  type CheckResult,
  type ChecklistFile,
  type ReconcileReport,
  type StepRecord,
  type StepReport,
  type StepRunResult,
  type StepStatusLine,
  type VerifyAllResult,
} from "@quickchatai/pi-quickreview/src/setupchecklist.js";

// ---- adapters ---------------------------------------------------------------

export interface ProcessResult {
  /** The process's exit code — or 1 when it gave none of its own, which one
   * of the two flags below then says (every step reads 1 as a failure). */
  code: number;
  stdout: string;
  stderr: string;
  /** The runner's deadline stopped the process: it may have done its work
   * before it was stopped, so the failure proves nothing about that work. */
  timedOut?: true;
  /** The process ended with no exit code of its own for any other reason: it
   * could not be spawned (no such binary, no permission), or a signal or the
   * output cap stopped it. */
  noExitCode?: true;
}

/** Process seam. Never throws: a missing binary is a nonzero code with the
 * error text in stderr, so a step can render it as a plain red check. */
export interface ProcessRunner {
  run(cmd: string, args: string[]): Promise<ProcessResult>;
}

/** The part of node's `execFile` a runner uses, passed in by the host that
 * owns the process (extensions/onboarding.ts, src/home/switchon.ts). */
export type ExecFileFn = (
  cmd: string,
  args: string[],
  options: { timeout: number; maxBuffer?: number },
  callback: (err: ExecFileException | null, stdout: string, stderr: string) => void,
) => unknown;

/** The steps' real process runner over `execFile`: one call at a time, each
 * stopped at `timeoutMs`. Both real adapter sets are one of these. */
export function execFileRunner(
  execFile: ExecFileFn,
  opts: { timeoutMs: number; maxBuffer?: number },
): ProcessRunner {
  const options = {
    timeout: opts.timeoutMs,
    ...(opts.maxBuffer !== undefined ? { maxBuffer: opts.maxBuffer } : {}),
  };
  return {
    run: (cmd, args) =>
      new Promise((resolvePromise) => {
        execFile(cmd, args, options, (err, stdout, stderr) =>
          resolvePromise(execFileResult(cmd, opts.timeoutMs, err, stdout, stderr)),
        );
      }),
  };
}

/** One finished `execFile` call as a ProcessResult. A process that exited
 * keeps its code, and its stderr (or, when it printed none, node's message).
 * One that gave no exit code keeps `code` 1 and says why in a flag, with the
 * cause as stderr's last line — as the TUI's runner does (src/tui/remote.ts),
 * so a reader of "the last stderr line" names it: the deadline (node's
 * `killed`), a signal from elsewhere, or node's own error (a spawn errno, the
 * output cap). */
function execFileResult(
  cmd: string,
  timeoutMs: number,
  err: ExecFileException | null,
  stdout: string,
  stderr: string,
): ProcessResult {
  if (err === null) return { code: 0, stdout, stderr };
  if (typeof err.code === "number")
    return { code: err.code, stdout, stderr: stderr || err.message };
  const timedOut = err.killed === true;
  const cause = timedOut
    ? `${cmd}: timed out after ${timeoutMs}ms`
    : err.signal
      ? `${cmd}: stopped by ${err.signal}`
      : err.message;
  return {
    code: 1,
    stdout,
    stderr: `${stderr}${stderr === "" || stderr.endsWith("\n") ? "" : "\n"}${cause}`,
    ...(timedOut ? { timedOut: true as const } : { noExitCode: true as const }),
  };
}

/** Everything a step may touch outside its own logic. All injected — tests
 * fake every field; extensions/onboarding.ts builds the real set. Steps use
 * fetch (manifest exchange, health probes) and prompter (non-LLM fallback
 * entry) as they need them; preflight needs neither. */
export interface OnboardAdapters extends ChecklistAdapters {
  /** HTTP seam (GitHub App manifest exchange, health endpoints, …). */
  fetch: typeof fetch;
  runner: ProcessRunner;
  clock: () => Date;
  /** Interactive fallback question seam. pi is the normal prompter — steps
   * driven from the pi session get their answers as tool inputs instead. */
  prompter?: (question: string) => Promise<string>;
  /** Deterministic host facts, captured once by the real assembly so steps
   * never read process globals themselves. `uid` is null where the platform
   * has no uid (Windows). `inContainer`: the wizard is running inside a
   * container (the release image), where there is no Docker to drive —
   * bring-up then prints the host's commands instead. */
  host: { nodeVersion: string; uid: number | null; inContainer?: boolean };
  /** Filesystem roots. `stateDir` is `<sandbox root>/state`; `configPath` is
   * the live config.toml as the install locator resolved it — the
   * one file every step reads and writes, captured once by the real assembly
   * so no step builds a config path itself. */
  paths: { stateDir: string; configPath: string };
  log?: (line: string) => void;
  /** Opens the local memory forward for one step call (src/onboard/stepforward.ts):
   * the compose route's memory engine is reachable from this machine only
   * through it. The real assembly sets it; absent (every test), no forward is
   * opened and the step sees whatever already listens. */
  memoryForward?: (req: StepForwardRequest) => Promise<StepForward | null>;
}

// ---- step vocabulary --------------------------------------------------------

export type StepContext = ChecklistStepContext<OnboardAdapters>;

/**
 * One onboarding step (the registered set is defaultSteps in
 * src/onboard/steps/index.ts): the core's SetupStep over the wizard's
 * adapters. The pi extension registers each step as tool `onboard_<id>`.
 */
export type OnboardingStep = SetupStep<OnboardAdapters>;

// ---- checklist file ---------------------------------------------------------

export function checklistPath(stateDir: string): string {
  return join(stateDir, "onboarding", "checklist.json");
}

/** The first-run contract path: the companion's first-run greeting keys off this
 * file. Written once, by finish(), shape {"completed_at": "<iso>"}. */
export function firstRunMarkerPath(stateDir: string): string {
  return join(stateDir, "companion", "first-run.json");
}

/** Read the checklist; null when absent or unreadable (both mean "fresh"). */
export function readChecklist(stateDir: string): ChecklistFile | null {
  return readChecklistFile(checklistPath(stateDir));
}

/** Does the checklist file say onboarding finished? The CLI's post-exit
 * handoff reads exactly this (the finish tool only sets it after a full green
 * re-verification, so "the file says so" is a verified claim). */
export function checklistComplete(stateDir: string): boolean {
  const file = readChecklist(stateDir);
  return file !== null && checklistCompleteNow(file);
}

/** `<sandbox root>` — the parent of `paths.stateDir`, by the adapters'
 * contract (stateDir = `<sandbox root>/state`). The one place that says so. */
export function sandboxRoot(paths: { readonly stateDir: string }): string {
  return resolve(paths.stateDir, "..");
}

/** Write `text` at `path` only when no file is there, and report whether it
 * did. The filesystem decides in one step — a hard link fails on an existing
 * name, where writeAtomic's rename would replace it — so of two processes
 * finishing at once exactly one writes. The text is whole in the tmp file
 * before the name appears, so a reader never sees it half-written. */
export function writeOnce(path: string, text: string): boolean {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = join(dirname(path), `.${basename(path)}.${randomUUID()}.tmp`);
  writeFileSync(tmp, text);
  try {
    linkSync(tmp, path);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw err;
  } finally {
    unlinkSync(tmp);
  }
}

// ---- engine -----------------------------------------------------------------

export type FinishResult =
  | { ok: true; completed_at: string; marker_written: boolean }
  | { ok: false; results: VerifyAllResult["results"] };

export class OnboardingEngine extends SetupChecklist<OnboardAdapters> {
  constructor(
    steps: StepRegistry<OnboardAdapters> | readonly OnboardingStep[],
    adapters: OnboardAdapters,
  ) {
    super(steps, adapters, { file: checklistPath(adapters.paths.stateDir) });
  }

  /**
   * The finish tool's engine half: the checklist's full verification. Anything
   * red ⇒ refuse with the failures (the caller returns them as the tool
   * result and does not exit). All green ⇒ the checklist is complete, and the
   * first-run marker is written — once, across processes too: a marker
   * already on disk is left untouched, so the completed_at the companion
   * greets on never moves.
   */
  override async finish(): Promise<FinishResult> {
    const done = await super.finish();
    if (!done.ok) return done;
    const markerWritten = writeOnce(
      firstRunMarkerPath(this.adapters.paths.stateDir),
      `${JSON.stringify({ completed_at: done.completed_at })}\n`,
    );
    return { ok: true, completed_at: done.completed_at, marker_written: markerWritten };
  }

  /** `dry_run` as the install's config.toml has it now; null when that
   * config cannot be read. */
  dryRunNow(): boolean | null {
    try {
      return loadConfig(this.adapters.paths.configPath).dry_run;
    } catch {
      return null;
    }
  }
}
