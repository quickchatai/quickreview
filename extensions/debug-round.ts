// debug-round - a review round inside interactive pi (`qcr review --debug-pi`),
// so the round can be watched, and steered, live.
//
// The route prepares the round exactly as a normal one does (packages/pi-plugin/src/engine/round.ts
// prepareRound: the task files, the system prompt, the order, the env) and starts
// pi on it with this extension and the round's others. This file gives pi:
//
//   the lens tools    `lens` and `lens_wave`, from packages/pi-plugin/extensions/lens.ts: the lens
//                     passes are SDK sessions of THIS pi process, on its own
//                     dispatcher (PiHost ownsProcess false)
//   /qcr-round        the round's start. It launches the planned discovery wave
//                     (the task files the engine wrote, pass-validate never among
//                     them) and then sends the round order as the first message,
//                     which is what the engine does at round start (rule 9). The
//                     route passes the command as pi's first message, so the round
//                     begins on its own; typing it again does nothing
//
// The main session joins the wave through `lens_wave` as on any engine route; a
// lens pass is a leaf. `debug-round.json` beside the order records when the wave
// and the order went out and how many rows have settled, for anything watching
// from outside.
//
// The bot's debug round (src/debuground.ts) loads the same file, and adds what
// a round that POSTS needs. The daemon's pane entry (src/debugroundpi.ts) sets
//
//   QCR_DEBUG_STATUS_FILE / QCR_DEBUG_PACK_FILE   where the progress record goes and
//                     where the round's context pack is read, when they are not beside
//                     the ledger (a worker's round keeps its pass dir apart from it)
//   QCR_DEBUG_LENS_DIR   where the lens ledger and the lens JSONLs are kept
//   QCR_DEBUG_STUB_FILE  the reviewer stub the lens passes carry, when the cwd
//                     (the production tree) holds none of its own
//   QCR_DEBUG_LIVE_ROUND  the round's number. The main session's events then go to
//                     the round's LiveEvent log, `<QCR_SANDBOX_ROOT>/state/live/
//                     pr-<QCR_PR>/r<k>/main.jsonl`, the one a worker's round keeps,
//                     and the pane's entry projects it into the round-progress
//                     snapshot the daemon reads before a post (src/requiredpasses.ts)
//   QCR_IPC_CAP_FD    the fd of the round's capability. pi's own bash tool starts each
//                     command with nothing but stdio, so the extension registers a bash
//                     tool in its place that hands the fd on: the post shims read the
//                     capability from it for every post
//
// Both routes set
//
//   QCR_DEBUG_BASH_ALLOWLIST     the model's bash gets its env from an allowlist over
//                     this pi's own (extensions/pane-bash.ts), in place of pi's own
//                     bash, which hands a command this pi's whole env. `=1` on the
//                     one-shot route (src/engine/debugpi.ts): a round's, as an engine
//                     round's main session has it. `=bot` in the daemon's pane (the
//                     takeover's env, src/takeoverpi.ts, which src/debugroundpi.ts
//                     builds on): the reviewer's, the bot main session's. Either pi
//                     is started on the model env of the install's secrets dir, which
//                     its credential lookup reads: a provider key there reaches no
//                     command (and bash-guard refuses /proc/<pid>/environ)
//
// Not loaded by the tmux bot or by `qcr open`. VERIFY-ON-PIN: registerCommand,
// sendUserMessage, registerTool replacing the built-in bash, and the session_shutdown
// event, as in extensions/inject-bridge.ts.
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { ExtensionAPI, ExtensionFactory } from "@earendil-works/pi-coding-agent";
import type { DispatcherOutcome } from "@quickchatai/pi-quickreview/src/engine/pisdk.js";
import { openRoundSink } from "@quickchatai/pi-quickreview/src/engine/livewire.js";
import type { LiveSink } from "@quickchatai/pi-quickreview/src/live/writer.js";
import { capabilityFdOf } from "@quickchatai/pi-quickreview/src/engine/capfd.js";
import { CONTEXT_PACK_FILE } from "@quickchatai/pi-quickreview/src/contextpack.js";
import {
  DEBUG_STATUS_FILE,
  LENS_LEDGER_FILE,
  LENS_SESSIONS_DIR,
} from "@quickchatai/pi-quickreview/src/engine/openable.js";
import { HOST_CONTEXT_STUB } from "@quickchatai/pi-quickreview/src/reviewerstub.js";
import { BASH_ENV_ALLOW } from "@quickchatai/pi-quickreview/src/engine/bashenv.js";
import { launchWave, type WaveRow } from "@quickchatai/pi-quickreview/src/engine/lens/wave.js";
import {
  planLaunch,
  type LaunchUnit,
} from "@quickchatai/pi-quickreview/src/engine/lens/launch-plan.js";
import type { LensRunConfig } from "@quickchatai/pi-quickreview/src/engine/lens/runlens.js";
import type { Permits } from "@quickchatai/pi-quickreview/src/engine/lens/permits.js";
import { connectFromEnv, hasIpcEnv } from "../src/ipc/client.js";
import { brokerPermits, type PermitRequester } from "../src/ipc/permits.js";
import {
  interactiveHostFor,
  interactiveLensBoard,
  lensWarnTo,
  type InteractiveLens,
} from "@quickchatai/pi-quickreview/extensions/lens.js";
import { DEBUG_BASH_ALLOWLIST_ENV, bashAllowOf, paneBashEnv, paneBashTool } from "./pane-bash.js";

/** The command that starts the round. */
export const DEBUG_ROUND_COMMAND = "qcr-round";

/** The env the route sets for this extension. */
export const DEBUG_ORDER_ENV = "QCR_DEBUG_ORDER_FILE";
export const DEBUG_TASKS_ENV = "QCR_DEBUG_TASKS_DIR";
export const DEBUG_STATUS_ENV = "QCR_DEBUG_STATUS_FILE";
export const DEBUG_PACK_ENV = "QCR_DEBUG_PACK_FILE";
export const DEBUG_LENS_DIR_ENV = "QCR_DEBUG_LENS_DIR";
export const DEBUG_STUB_ENV = "QCR_DEBUG_STUB_FILE";
export const DEBUG_LIVE_ROUND_ENV = "QCR_DEBUG_LIVE_ROUND";
/** Names the allowlist the model's bash draws its env from (`bashAllow`). */
export { DEBUG_BASH_ALLOWLIST_ENV };

export { capabilityFdOf };

/** What a lens pass's bash may draw from the env on a round, and the one-shot main
 * session's: a round's (packages/pi-plugin/src/engine/bashenv.ts BASH_ENV_ALLOW,
 * the list the SDK host's rounds read; an extension may not import the SDK host,
 * so it is read from the leaf). */
export const DEBUG_BASH_ENV_ALLOW = BASH_ENV_ALLOW;

/** The reviewer stub's name in the round's cwd, the one the core names. */
const STUB_NAME = HOST_CONTEXT_STUB;

export interface DebugRoundOptions {
  lens: InteractiveLens;
  /** The round order, sent as the first message. */
  order: string;
  /** The planned wave's task dir; null when the round has none. */
  tasksDir: string | null;
  env: Readonly<Record<string, string | undefined>>;
  /** Where the round's progress is recorded. */
  statusFile: string;
  /** The capability fd the model's commands inherit (a round that posts through the
   * daemon). Omitted: pi's own bash tool, which hands a command nothing but stdio. */
  capFd?: number;
  /** The allowlist the model's bash draws its env from over this pi's own
   * (`debugBashEnv`), never the whole of it: a provider key in this pi's env, which
   * its credential lookup reads, reaches no command. Omitted: the env pi's own bash
   * hands a command, this pi's whole env. */
  bashAllow?: readonly string[];
  /** The cwd the replacement bash tool runs commands in, and the sandbox root the
   * planned wave falls back to when `env` names none. Default: the process's own
   * (".", resolved when a command starts); no wave fallback. */
  cwd?: string;
  /** The round's LiveEvent log: every event of the main session is fed to it, and it
   * is closed with the session. Omitted: the round keeps none. */
  live?: LiveSink;
  now?: () => Date;
}

export interface DebugStatus {
  version: 1;
  state: "waiting" | "started";
  started_at?: string;
  order_sent_at?: string;
  /** The planned rows the wave launched, in plan order. */
  wave: string[];
  wave_settled: number;
  /** Why the wave was not planned, if it was not. */
  wave_error?: string;
  /** What the lens host did about the HTTP dispatcher: "reused" is the CLI
   * pi's own, left in place; present once the first lens pass built its host. */
  dispatcher?: DispatcherOutcome;
}

/** Merge `patch` into the status file (the host and the round write their own
 * fields to it). A file that cannot be read or written never stops the round. */
export function patchStatus(file: string, patch: Partial<DebugStatus>): void {
  try {
    let kept: Partial<DebugStatus> = {};
    try {
      kept = JSON.parse(readFileSync(file, "utf8")) as Partial<DebugStatus>;
    } catch {
      // first write
    }
    writeFileSync(file, JSON.stringify({ ...kept, ...patch }, null, 2) + "\n");
  } catch {
    // status is evidence, not state
  }
}

/** The env of one of the model's bash commands under `bashAllow`: what pi would
 * hand it (this pi's env and its session names), filtered by `allow` (a round's
 * when not named, as an engine round's main session gets it, pisdk.ts). */
export function debugBashEnv(
  piEnv: Readonly<Record<string, string | undefined>>,
  allow: readonly string[] = DEBUG_BASH_ENV_ALLOW,
): Record<string, string> {
  return paneBashEnv(piEnv, allow);
}

/** The factory: the lens tools, the command and the shutdown that ends the wave. */
export function createDebugRound(o: DebugRoundOptions): ExtensionFactory {
  return (pi: ExtensionAPI): void => {
    // the factory registers synchronously; its type allows a promise
    void o.lens.factory(pi);
    // pi's own bash in its place, when the round asks for more than it gives.
    if (
      (o.capFd !== undefined || o.bashAllow !== undefined) &&
      typeof pi.registerTool === "function"
    )
      pi.registerTool(paneBashTool({ cwd: o.cwd ?? ".", allow: o.bashAllow, capFd: o.capFd }));
    const now = o.now ?? ((): Date => new Date());
    const status: DebugStatus = { version: 1, state: "waiting", wave: [], wave_settled: 0 };
    const write = (): void => patchStatus(o.statusFile, status);
    const stop = new AbortController();
    write();
    const live = o.live;
    if (live !== undefined) {
      // The events a worker's session feeds its round's log (src/engine/botsdk.ts),
      // which the round-progress projection reads.
      const feed = (event: unknown): void => live.feed(event);
      pi.on("agent_start", feed);
      pi.on("agent_end", feed);
      pi.on("agent_settled", feed);
      pi.on("turn_start", feed);
      pi.on("turn_end", feed);
      pi.on("message_start", feed);
      pi.on("message_update", feed);
      pi.on("message_end", feed);
      pi.on("tool_execution_start", feed);
      pi.on("tool_execution_update", feed);
      pi.on("tool_execution_end", feed);
    }
    pi.on("session_shutdown", () => {
      // The pi is going: whatever the wave still runs goes with it.
      stop.abort();
      live?.close();
    });
    pi.registerCommand(DEBUG_ROUND_COMMAND, {
      description:
        "Start this debug round: launch the planned lens wave, then send the round order",
      handler: async (_args, ctx) => {
        if (status.state === "started" && status.order_sent_at !== undefined) {
          ctx.ui.notify("The round has already started.", "info");
          return;
        }
        if (status.state !== "started") {
          status.state = "started";
          status.started_at = now().toISOString();
          o.lens.wave.clear();
          let rows: WaveRow[] = [];
          if (o.tasksDir !== null) {
            const plan = planLaunch({ dirs: [o.tasksDir] }, { ...o.env }, o.cwd);
            if (plan.ok) {
              const units: LaunchUnit[] = plan.units;
              rows = launchWave(o.lens.wave, o.lens.runner, units, stop.signal);
              status.wave = units.map((u) => u.agent);
            } else status.wave_error = plan.error.slice(0, 300);
          }
          for (const row of rows)
            void row.done.then(() => {
              status.wave_settled += 1;
              write();
            });
          ctx.ui.notify(
            rows.length > 0
              ? `Round started: ${rows.length} lenses launched (${status.wave.join(", ")}).`
              : `Round started${status.wave_error ? ` (wave not planned: ${status.wave_error})` : ""}.`,
            status.wave_error ? "warning" : "info",
          );
        }
        // The wave is out once; a refused order is the one step a second
        // /qcr-round repeats (the status keeps no order_sent_at until pi took it).
        try {
          pi.sendUserMessage(o.order);
        } catch (err) {
          write();
          ctx.ui.notify(
            `The round order was not sent (${String(err)}); run /${DEBUG_ROUND_COMMAND} again to retry it.`,
            "error",
          );
          return;
        }
        status.order_sent_at = now().toISOString();
        write();
      },
    });
  };
}

/** What the lens passes carry beyond the shim's defaults (the `adjust` of the lens
 * board): the reviewer stub as data, the bash env allowlist, the round's context
 * pack, and, for a bot round, the dir its ledger and JSONLs are kept in. */
export function lensAdjust(o: {
  cwd: string;
  lensDir?: string | undefined;
  stub?: string | undefined;
  pack?: string | undefined;
}): (config: LensRunConfig) => LensRunConfig {
  return (config) => ({
    ...config,
    // The round's lens ledger and JSONLs are kept where the daemon says.
    ...(o.lensDir !== undefined
      ? {
          ledgerPath: join(o.lensDir, LENS_LEDGER_FILE),
          sessionsDir: join(o.lensDir, LENS_SESSIONS_DIR),
        }
      : {}),
    ...(o.stub !== undefined
      ? { agentsFiles: [{ path: join(o.cwd, STUB_NAME), content: o.stub }] }
      : {}),
    bashEnv: { allow: DEBUG_BASH_ENV_ALLOW },
    ...(config.cache && o.pack?.trim() ? { cache: { ...config.cache, pack: o.pack } } : {}),
  });
}

/** A bot debug round's main-session LiveEvent log, the one a worker's round keeps
 * (`openRoundSink` under `pr-<n>`, round `k`), when the env names the round
 * (`QCR_DEBUG_LIVE_ROUND`), the PR (`QCR_PR`) and the root (`QCR_SANDBOX_ROOT`).
 * Undefined on any other debug round (the one-shot route keeps its own). */
export function debugLiveSink(
  env: Readonly<Record<string, string | undefined>>,
): LiveSink | undefined {
  const round = env[DEBUG_LIVE_ROUND_ENV];
  const pr = env["QCR_PR"];
  const root = env["QCR_SANDBOX_ROOT"];
  if (round === undefined || !/^\d+$/.test(round) || pr === undefined || !/^[1-9]\d*$/.test(pr))
    return undefined;
  if (root === undefined || root === "") return undefined;
  const key = `pr-${pr}`;
  try {
    return openRoundSink(
      { root, key, round: Number(round) },
      { pr: Number(pr), session: key },
      env,
      (m) => console.error(`debug-round: ${m}`),
    );
  } catch (err) {
    console.error(`debug-round: the round's live log was not opened: ${String(err)}`);
    return undefined;
  }
}

/** The debug round a pi loaded by path runs: the order, stub, pack, status file,
 * lens dir and capability fd all come from `env`, the cwd from `cwd`, the home
 * from `homeDir`. The env
 * shim is extensions/cli/debug-round.ts. */
/** The lens passes' permit port on the bot's debug round: the daemon's broker,
 * so a debug round counts against the one global ceiling and waits for the same
 * grant stagger as a worker's lenses. The connection is made on the first
 * pass, as the command's worker (the pane's pi is the round's host, so the
 * capability's worker hello is its own). A round with no IPC env (the one-shot
 * route) has no daemon and keeps its local semaphore; a connection the daemon
 * refuses fails the pass that asked, loudly, rather than running it uncounted. */
export function debugPermitPort(
  env: Readonly<Record<string, string | undefined>>,
  warn: (line: string) => void,
  connect: (env: Readonly<Record<string, string | undefined>>) => Promise<PermitRequester> = (e) =>
    connectFromEnv("worker", e),
): Permits | undefined {
  if (!hasIpcEnv(env)) return undefined;
  let port: Promise<Permits> | undefined;
  return {
    async acquire(lensId, weight, signal) {
      port ??= connect(env).then((client) => brokerPermits(client, warn));
      return (await port).acquire(lensId, weight, signal);
    },
  };
}

export function activateDebugRound(
  pi: ExtensionAPI,
  env: Readonly<Record<string, string | undefined>>,
  cwd: string,
  /** The user's home (the lens host's tool fence keeps its `.pi` out). */
  homeDir?: string,
  /** How the daemon's permit broker is reached (tests hand a fake). */
  connectIpc?: (env: Readonly<Record<string, string | undefined>>) => Promise<PermitRequester>,
): void {
  const orderFile = env[DEBUG_ORDER_ENV];
  if (orderFile === undefined || typeof pi.registerCommand !== "function") {
    console.error(`debug-round: ${DEBUG_ORDER_ENV} is not set - no round to start.`);
    return;
  }
  const ledger = env["QCR_LEDGER_FILE"];
  const roundDir = ledger ? dirname(ledger) : dirname(orderFile);
  /** What the lens passes carry beyond the shim's defaults: the reviewer stub the
   * cwd holds (as data), the bash env allowlist and the round's context pack. */
  const readOr = (path: string): string | undefined => {
    try {
      return readFileSync(path, "utf8");
    } catch {
      return undefined;
    }
  };
  const stub = readOr(env[DEBUG_STUB_ENV] ?? join(cwd, STUB_NAME));
  const pack = readOr(env[DEBUG_PACK_ENV] ?? join(roundDir, CONTEXT_PACK_FILE));
  const statusFile = env[DEBUG_STATUS_ENV] ?? join(roundDir, DEBUG_STATUS_FILE);
  const lensDir = env[DEBUG_LENS_DIR_ENV];
  const capFd = capabilityFdOf(env);
  const makeHost = interactiveHostFor(env, homeDir);
  const lens = interactiveLensBoard(
    env,
    () => cwd,
    // The session's model is passed on as given: a lens that pins no model
    // runs on the model this round's session is on.
    async (dir, route) => {
      const host = await makeHost(dir, route);
      // Evidence that the lens sessions share this pi's dispatcher.
      patchStatus(statusFile, { dispatcher: host.dispatcher });
      return host;
    },
    (config) => {
      const warn = (line: string): void => console.error(line);
      const permitPort = debugPermitPort(env, warn, connectIpc);
      const adjusted = lensWarnTo(warn)(lensAdjust({ cwd, lensDir, stub, pack })(config));
      return permitPort === undefined ? adjusted : { ...adjusted, permitPort };
    },
  );
  const live = debugLiveSink(env);
  const bashAllow = bashAllowOf(env);
  void createDebugRound({
    lens,
    order: readFileSync(orderFile, "utf8"),
    tasksDir: env[DEBUG_TASKS_ENV] ?? null,
    env,
    statusFile,
    ...(live !== undefined ? { live } : {}),
    ...(capFd !== null ? { capFd } : {}),
    ...(bashAllow !== undefined ? { bashAllow } : {}),
    cwd,
  })(pi);
}
