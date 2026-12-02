// The pane's side of a bot debug round: what runs inside tmux `debug-pr-<n>`.
//
// The daemon (src/debuground.ts) starts
//
//     node dist/src/ipc/launcher.js <launch-file> -- node dist/src/debugroundpi.js <spec-file>
//
// so this process already holds the round command's IPC capability on fd 3 (the
// launcher claimed the launch file and unlinked it). It then
//
//   1. reads the spec file the daemon wrote (0600, no secret) and removes it;
//   2. makes the pi its OWN agent dir: the owner's login BORROWED as a
//      refresh-blanked copy (packages/pi-plugin/src/engine/auth.ts, the takeover's copy), never the
//      refresher's file and never a write to it, plus the model and settings files
//      and a link to the built lens agents. The pi cannot refresh. A pi that runs
//      as the tool uid is lent the reviewer's memory key there too
//      (`borrowMemoryCredential`): the sessions' ovcli.conf is the run uid's;
//   3. writes the round order the extension sends as the first message: the round's
//      saved order (verified against the sha256 recorded at dispatch), the engine's
//      lens section, and the command's marker, exactly as a worker builds it. A
//      JSONL that already holds the marker gets a worker's continuation instead,
//      and no wave: an earlier pi took the order (marker idempotency);
//   4. runs interactive pi on the PR's REAL session JSONL (`--session`, which
//      appends: not a fork) in the production tree's root even when the JSONL's
//      header names the legacy tree (src/picwd.ts: its scripts, state/ and verdict/
//      are there, and bash-guard sanctions the scripts only there), with the round's extensions, `/qcr-round` as its first
//      message, and the capability fd inherited. `--model` is passed only for a
//      model the config pins: with none, pi resumes the session on the model it
//      last ran on (the worker's route), and the lens passes run on the session's
//      model. The login route rides along with its prompt off, as in a takeover. The cwd's own context files are off
//      and the reviewer stub is appended, so the dev instructions of the
//      production tree never reach a reviewer;
//   5. publishes the round's progress while pi runs: the debug extension writes the
//      main session's events to the round's LiveEvent log (as a worker's session
//      does), and this process projects it into `state/round-progress/pr-<n>.json`,
//      the per-pass evidence the daemon reads before a post (src/requiredpasses.ts).
//      It is this process's, the run uid's, because pi may run as the tool uid;
//   6. returns pi's exit code. The tmux session ends with this process, and the
//      daemon's sweep settles the round and frees the lease.
//
// The pi's bash hands the capability fd to each command it runs (the extension's
// bash tool), so the post shims read it for every post and send the daemon the
// post request: the pi holds no GitHub credential and the post goes through the
// one gate. The env it gets is an allowlist plus the round's own: no GitHub token of
// any name. Its commands get less: the reviewer's allowlist of it (the takeover's
// `PANE_BASH_ALLOWLIST`, which the debug extension reads), as the bot's own
// session's bash has, so the model env the pi is started on reaches no command.
// The pi runs as the separate tool uid where the image has one.
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { isAbsolute, join } from "node:path";
import {
  TOOL_UMASK,
  checkToolUid,
  shareWithToolGroup,
  toolIsolation,
  toolUidEnv,
} from "@quickchatai/pi-quickreview/src/engine/tooluid.js";
import { planLaunch } from "@quickchatai/pi-quickreview/src/engine/lens/launch-plan.js";
import { engineLensSection } from "@quickchatai/pi-quickreview/src/engine/lens/section.js";
import { CONTEXT_PACK_FILE } from "@quickchatai/pi-quickreview/src/contextpack.js";
import { LIVE_MAIN_FILE, liveRoundDir } from "@quickchatai/pi-quickreview/src/live/events.js";
import { RoundProgressPublisher, roundProgressPath } from "./live/publish.js";
import { LENS_LOGIN_WINDOW_MS } from "@quickchatai/pi-quickreview/src/engine/auth.js";
import { verifiedPayload } from "./session-command-payload.js";
import { continuationText, jsonlHasMarker } from "./botworker.js";
import { DEBUG_START_MESSAGE } from "./engine/debugpi.js";
import { DEBUG_STATUS_NAME, debugSession, type DebugRoundSpec } from "./debuground.js";
import { piModelFlags } from "./config.js";
import {
  DEBUG_LENS_DIR_ENV,
  DEBUG_LIVE_ROUND_ENV,
  DEBUG_ORDER_ENV,
  DEBUG_PACK_ENV,
  DEBUG_STATUS_ENV,
  DEBUG_STUB_ENV,
  DEBUG_TASKS_ENV,
} from "../extensions/debug-round.js";
import {
  loginRouteExtension,
  onTerminal,
  paneLaunch,
  paneModelEnv,
  prepareBorrowedAgent,
  takeoverEnv,
} from "./takeoverpi.js";

export { DEBUG_START_MESSAGE };

/** The order file's name inside the borrowed agent dir. */
export const DEBUG_ORDER_NAME = "round-order.md";

/** The lent memory CLI config's name inside the borrowed agent dir. */
export const DEBUG_OVCLI_NAME = "ovcli.conf";

/** How often the pane publishes the round's progress while pi runs. */
export const DEBUG_PUBLISH_EVERY_MS = 500;

/** The round's LiveEvent dir and the session it is kept under: a worker's own,
 * `<root>/state/live/pr-<n>/r<k>/`. Undefined for a command with no round. */
export function debugLiveRound(
  spec: Pick<DebugRoundSpec, "root" | "pr" | "round_no">,
): { dir: string; session: string } | undefined {
  if (spec.round_no === null) return undefined;
  const session = `pr-${spec.pr}`;
  return { dir: liveRoundDir(spec.root, session, spec.round_no), session };
}

/** Read the spec the daemon wrote and remove the file. Throws on anything that is
 * not a v1 debug-round spec. */
export function readDebugSpec(file: string): DebugRoundSpec {
  const raw = JSON.parse(readFileSync(file, "utf8")) as Partial<DebugRoundSpec> | null;
  try {
    unlinkSync(file);
  } catch {
    /* removed by someone else */
  }
  if (
    !raw ||
    raw.v !== 1 ||
    typeof raw.pr !== "number" ||
    raw.session !== debugSession(raw.pr) ||
    typeof raw.command_id !== "string" ||
    typeof raw.agent_dir !== "string" ||
    (raw.login_dir !== undefined && typeof raw.login_dir !== "string") ||
    typeof raw.borrow_dir !== "string" ||
    typeof raw.session_dir !== "string" ||
    typeof raw.model !== "string" ||
    typeof raw.cwd !== "string" ||
    typeof raw.system_prompt_file !== "string" ||
    typeof raw.payload_path !== "string" ||
    typeof raw.payload_sha256 !== "string" ||
    typeof raw.marker !== "string" ||
    typeof raw.passes_dir !== "string" ||
    typeof raw.lens_dir !== "string" ||
    typeof raw.root !== "string" ||
    (raw.round_no !== null && typeof raw.round_no !== "number") ||
    typeof raw.planned_wave !== "boolean" ||
    typeof raw.idle_ms !== "number" ||
    !Array.isArray(raw.extensions) ||
    typeof raw.env !== "object" ||
    raw.env === null
  )
    throw new Error("not a debug-round spec");
  return raw as DebugRoundSpec;
}

/** Does the PR's JSONL already hold this command's order? An earlier pi (a debug
 * round's or a worker's) took it and stopped before the verdict, and the round came
 * back to `pending`: the pane continues it, as a worker does (src/botworker.ts,
 * marker idempotency), instead of sending the order and starting the wave again. */
export function debugRoundContinues(spec: DebugRoundSpec): boolean {
  return spec.session_file !== undefined && jsonlHasMarker(spec.session_file, spec.marker);
}

/** The round order as a worker sends it: the saved order, the engine lens section
 * (the wave the extension's command starts is named in it), and the marker. A round
 * the JSONL already holds gets a worker's continuation in its place. */
export function debugRoundOrder(spec: DebugRoundSpec, path = process.env["PATH"]): string {
  const payload = verifiedPayload(
    { payload_path: spec.payload_path, payload_sha256: spec.payload_sha256 },
    "the round's saved order",
  );
  if (!payload.ok) throw new Error(payload.why);
  if (debugRoundContinues(spec)) return `${continuationText(spec.marker)}\n`;
  const tasks = join(spec.passes_dir, "tasks");
  let wave: { dir: string; agents: string[] } | null = null;
  if (spec.planned_wave && existsSync(tasks)) {
    const plan = planLaunch(
      { dirs: [spec.passes_dir] },
      { QCR_SANDBOX_ROOT: spec.root, QCR_PR: String(spec.pr), PATH: path },
    );
    if (plan.ok && plan.units.length > 0)
      wave = { dir: tasks, agents: plan.units.map((u) => u.agent) };
  }
  const section = engineLensSection(tasks, wave);
  const order = `${payload.payload.toString("utf8").trimEnd()}\n\n${section}`;
  return `${order}${order.endsWith("\n") ? "" : "\n"}\n${spec.marker}\n`;
}

/** Prepare the pi's own agent dir: the blanked login copy and models/settings (the
 * takeover's borrow), the built lens agents linked, the order file, and the lens
 * dir. Returns the order file. Nothing is written to the owner's dir.
 *
 * The login must last the longer of the lease's idle window and a round's lens
 * passes: the passes borrow the same copy for a whole round
 * (`LENS_LOGIN_WINDOW_MS`) and leave out a login shorter than that, so admitting
 * one on the idle window alone would start a round whose lenses have no
 * credential. */
export function prepareDebugAgent(
  spec: DebugRoundSpec,
  now?: () => number,
  keyed = false,
): { orderFile: string } {
  prepareBorrowedAgent(
    { ...spec, idle_ms: Math.max(spec.idle_ms, LENS_LOGIN_WINDOW_MS) },
    now,
    keyed,
  );
  // The lens passes read the built agents from the pi's agent dir.
  const agents = join(spec.agent_dir, "agents");
  const link = join(spec.borrow_dir, "agents");
  if (existsSync(agents) && !existsSync(link)) symlinkSync(agents, link);
  const orderFile = join(spec.borrow_dir, DEBUG_ORDER_NAME);
  writeFileSync(orderFile, debugRoundOrder(spec), { mode: 0o600 });
  chmodSync(orderFile, 0o600);
  mkdirSync(spec.lens_dir, { recursive: true });
  return { orderFile };
}

/** pi's argv for a bot debug round. Pure. */
export function debugRoundArgv(spec: DebugRoundSpec): string[] {
  return [
    // Pre-trust the cwd's project resources: the modal would stall the pane.
    "--approve",
    // pi discovers no extension or skill of its own, and reads none of the production
    // tree's context files: the reviewer stub takes their place.
    "-ne",
    "-ns",
    "-nc",
    // Only a pin: with none, the session resumes on the model it last ran on.
    ...piModelFlags(spec.model),
    "--system-prompt",
    spec.system_prompt_file,
    ...(spec.stub_file ? ["--append-system-prompt", spec.stub_file] : []),
    // The PR's real session, written to (not forked); a PR with none gets one born.
    ...(spec.session_file ? ["--session", spec.session_file] : ["--session-dir", spec.session_dir]),
    ...[...spec.extensions, loginRouteExtension(spec.root)].flatMap((e) => ["--extension", e]),
    "--name",
    spec.session,
    DEBUG_START_MESSAGE,
  ];
}

/** The env the pi is started with: the takeover's (the allowlisted part of the
 * pane's env, the daemon's spec env, the agent dir, the login route's word that
 * the login is borrowed, the reviewer's bash allowlist, no GitHub token), then the
 * names the debug extension reads. */
export function debugRoundEnv(
  base: Readonly<Record<string, string | undefined>>,
  spec: DebugRoundSpec,
  modelEnv: Readonly<Record<string, string>> = {},
): NodeJS.ProcessEnv {
  const env = takeoverEnv(base, spec, modelEnv);
  env[DEBUG_ORDER_ENV] = join(spec.borrow_dir, DEBUG_ORDER_NAME);
  env[DEBUG_STATUS_ENV] = join(spec.borrow_dir, DEBUG_STATUS_NAME);
  env[DEBUG_LENS_DIR_ENV] = spec.lens_dir;
  env[DEBUG_PACK_ENV] = join(spec.passes_dir, CONTEXT_PACK_FILE);
  if (spec.stub_file) env[DEBUG_STUB_ENV] = spec.stub_file;
  // A continued round's wave ran in the pi that is gone: the continuation says to
  // run `lens_wave` again for a row whose result was not read.
  if (spec.planned_wave && !debugRoundContinues(spec)) env[DEBUG_TASKS_ENV] = spec.passes_dir;
  else delete env[DEBUG_TASKS_ENV];
  // The extension keeps the round's LiveEvent log (`debugLiveSink`), which this pane
  // publishes as round-progress.
  if (spec.round_no !== null) env[DEBUG_LIVE_ROUND_ENV] = String(spec.round_no);
  else delete env[DEBUG_LIVE_ROUND_ENV];
  return env;
}

/**
 * Lend the reviewer's memory credential to a pi that runs as the tool uid, the way
 * its login is lent. The sessions' ovcli.conf (OPENVIKING_CLI_CONFIG_FILE) is the
 * run uid's, 0600, so the tool uid cannot read it and the round's memory extension
 * would go unauthenticated. It is copied into the borrowed agent dir, which the
 * pane then shares with the tool group, and the env names the copy. The copy sits
 * in the agent dir and is the file OPENVIKING_CLI_CONFIG_FILE names, so the file
 * tools' fence and the bash guard keep the model's tools off it as they keep them
 * off the login copy. A file this process cannot read lends nothing (the extension
 * reports memory unauthenticated), and an earlier round's copy never stands in.
 */
export function borrowMemoryCredential(
  env: NodeJS.ProcessEnv,
  borrowDir: string,
): NodeJS.ProcessEnv {
  const source = env["OPENVIKING_CLI_CONFIG_FILE"]?.trim();
  if (source === undefined || !isAbsolute(source)) return env;
  const copy = join(borrowDir, DEBUG_OVCLI_NAME);
  rmSync(copy, { force: true });
  let body: Buffer;
  try {
    body = readFileSync(source);
  } catch {
    return env;
  }
  writeFileSync(copy, body, { mode: 0o600 });
  chmodSync(copy, 0o600);
  return { ...env, OPENVIKING_CLI_CONFIG_FILE: copy };
}

/**
 * Bring the lent copy up to the sessions' ovcli.conf when the daemon has
 * rewritten it (the reviewer's memory key rotated mid-round): a copy made at
 * launch would go stale until the round ends. The new body replaces the copy by
 * rename, owner-only, then shared with the tool group as at launch. A source
 * this process cannot read leaves the copy as it was. True when it changed.
 */
export function refreshMemoryCredential(source: string, copy: string): boolean {
  let body: Buffer;
  try {
    body = readFileSync(source);
  } catch {
    return false;
  }
  try {
    if (readFileSync(copy).equals(body)) return false;
  } catch {
    // no copy yet: write it
  }
  const staged = `${copy}.new`;
  try {
    writeFileSync(staged, body, { mode: 0o600 });
    chmodSync(staged, 0o600);
    renameSync(staged, copy);
    shareWithToolGroup(copy);
    return true;
  } catch {
    rmSync(staged, { force: true });
    return false;
  }
}

export interface DebugPaneDeps {
  piBin?: string;
  env?: Readonly<Record<string, string | undefined>>;
  now?: () => number;
  /** Runs pi on the terminal with the capability fd inherited; resolves its exit
   * code. Omitted: a child with the terminal's stdio. */
  run?: (cmd: {
    bin: string;
    args: string[];
    cwd: string;
    env: NodeJS.ProcessEnv;
  }) => Promise<number>;
  log?: (line: string) => void;
  /** How often the round's progress is published while pi runs; default
   * `DEBUG_PUBLISH_EVERY_MS`. */
  publishEveryMs?: number;
}

/** Run the debug round the spec describes; resolves pi's exit code. A login that
 * cannot be borrowed, or an order that does not verify, is a one-line failure and
 * no pi: the pane ends, and the daemon's sweep hands the round to a worker. */
export async function runDebugRoundPane(
  specFile: string,
  deps: DebugPaneDeps = {},
): Promise<number> {
  const log = deps.log ?? ((line: string) => console.error(line));
  const procEnv = deps.env ?? process.env;
  let spec: DebugRoundSpec;
  try {
    spec = readDebugSpec(specFile);
  } catch (e) {
    log(`debug round: ${(e as Error).message}`);
    return 2;
  }
  // The secrets dir's model env, read in this process (the spec holds its path only).
  const modelEnv = paneModelEnv(spec);
  try {
    // The pi's bash runs in pi's uid: where the image asks for a separate tool uid
    // the pi is started as that uid (below); where it asked and could not arrange it,
    // there is no debug round.
    checkToolUid(procEnv, {
      what: "a debug round in pi",
      instead: "none; the image must arrange the tool uid",
      isolated: true,
    });
    prepareDebugAgent(spec, deps.now, Object.keys(modelEnv).length > 0);
  } catch (e) {
    log(`debug round: ${(e as Error).message}`);
    return 3;
  }
  let env = debugRoundEnv(procEnv, spec, modelEnv);
  const pi = paneLaunch(debugRoundArgv(spec), deps.piBin ?? spec.pi_bin);
  const launch = toolIsolation(pi.bin, pi.argv, procEnv);
  if ("refused" in launch) {
    log(`debug round: ${launch.refused}`);
    return 3;
  }
  // The round's LiveEvent log, which the pi's extension writes and this process reads.
  // A log that cannot be made is a warning: the round runs, its evidence unknown.
  const said = new Set<string>();
  const warn = (line: string): void => {
    if (said.has(line)) return;
    said.add(line);
    log(`debug round: ${line}`);
  };
  let live = debugLiveRound(spec);
  if (live) {
    try {
      mkdirSync(live.dir, { recursive: true });
    } catch (e) {
      warn(
        `the round's live log has no dir (${(e as Error).message}): its progress is not published`,
      );
      live = undefined;
    }
  }
  // The pi, as the tool uid, reads the agent dir the run uid made private, and writes
  // the round's lens files and its live log.
  // It also appends to the PR's JSONL (or births one in its session dir), which
  // the run uid's worker wrote; what it writes stays group-writable for
  // the worker of the next round.
  // The reviewer's memory key is lent into the agent dir before it is shared.
  const isolated = launch.isolated;
  const memorySource = env["OPENVIKING_CLI_CONFIG_FILE"]?.trim();
  if (isolated) {
    env = borrowMemoryCredential(env, spec.borrow_dir);
    shareWithToolGroup(spec.borrow_dir);
    shareWithToolGroup(spec.lens_dir);
    shareWithToolGroup(spec.session_dir);
    if (live) shareWithToolGroup(live.dir);
    process.umask(TOOL_UMASK);
  }
  const publisher = live
    ? new RoundProgressPublisher({
        logPath: join(live.dir, LIVE_MAIN_FILE),
        snapshotPath: roundProgressPath(spec.root, spec.pr),
        who: { pr: spec.pr, session: live.session },
        warn,
      })
    : undefined;
  const publishing = publisher
    ? setInterval(() => publisher.catchUp(), deps.publishEveryMs ?? DEBUG_PUBLISH_EVERY_MS)
    : undefined;
  publishing?.unref();
  // The lent key follows the daemon's rewrite of the sessions' ovcli.conf.
  const lent = env["OPENVIKING_CLI_CONFIG_FILE"];
  const refreshing =
    isolated &&
    memorySource !== undefined &&
    isAbsolute(memorySource) &&
    lent !== memorySource &&
    lent
      ? setInterval(
          () => refreshMemoryCredential(memorySource, lent),
          deps.publishEveryMs ?? DEBUG_PUBLISH_EVERY_MS,
        )
      : undefined;
  refreshing?.unref();
  try {
    return await (deps.run ?? onTerminal)({
      bin: launch.bin,
      args: launch.argv,
      cwd: spec.cwd,
      env: isolated ? toolUidEnv(env) : env,
    });
  } finally {
    if (publishing) clearInterval(publishing);
    if (refreshing) clearInterval(refreshing);
    // What the pi wrote last (its settled turn, the log's close) is published too.
    publisher?.catchUp();
  }
}

// Run only as the entry point, not when a test imports runDebugRoundPane.
if (process.argv[1]?.endsWith("debugroundpi.js")) {
  const file = process.argv[2];
  if (!file) {
    console.error("usage: debugroundpi <spec-file>");
    process.exit(2);
  }
  void runDebugRoundPane(file).then((code) => process.exit(code));
}
