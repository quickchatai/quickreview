// The bot's per-round worker: one Node process that serves ONE round
// of one PR and exits.
//
//     node dist/src/botworker.js --command <id> --mode round|answer
//
// `--mode answer` (rule 9's second exception) serves an operator's message
// to an idle PR instead of a round: the same handshake, login and resume under the
// same session id, then ONE user turn marked with operator provenance, and the
// reply goes back in the `done` event. Its tools are the read-only repo tools and
// the memory lookups (src/engine/botsdk.ts `answer`), no lens tool, no verdict,
// and no wave, wake or permit: the daemon's own wakes stay held for the round.
// Only a message the operator marked may-post also gets bash, for the post
// scripts, and the capability they read; the daemon refuses any other post in any
// case. It compacts before it exits like a round, inside what is left of its
// budget, and the daemon bounds it by `[daemon] answer_timeout_s` and
// `answer_cap_usd`. The numbered round below is the
// round mode's; an answer runs 1 to 3, the one turn, then 6 and 7.
//
// The daemon starts it with the command's capability on an inherited fd
// (QCR_IPC_CAP_FD, src/ipc/capability.ts), the socket path, the command id and
// the generation in env (QCR_IPC_*), and a small allowlisted env of its own. It
// holds no GitHub credential (rule 3: the bot mints per command, and every post
// goes to the daemon's one gate over the socket) and it never opens state.db:
// what it needs to know arrives through `worker.spec`, what it records goes
// back as events, and the held wakes come through `wakes.take`
// (src/ipc/workerspec.ts). tests/botworker-fence.test.ts holds the last claim
// by walking the import closure.
//
// A round, in order:
//   1. connect, ask for the spec, and verify the payload against the sha256 the
//      daemon recorded at dispatch;
//   2. borrow the login: a refresh-blanked copy read once from the agent dir the
//      login refresher owns. A stored login that would expire inside this
//      worker's wall-clock cap is left out of the copy, never refused: the
//      worker never refreshes it, so it is not a login this command can run on.
//      The one exception is the daemon's word that the refresher is renewing
//      the login now (`login_owner` in the spec): such a login is kept, and
//      when pi asks for a fresh one the copy re-reads the refresher's file;
//   2a. resolve the model route, before any session exists: from the spec's
//      model when the config pins one, else from the remembered choice and
//      pi's saved provider (both read where the login is read) over what the
//      borrowed login and the worker's environment hold a credential for. No
//      route (no credential, the pinned provider's login left out, no model
//      that passes) ends the command with the login exit code and the reason.
//      The route that did resolve goes to the daemon in `ready`
//      (src/ipc/routereport.ts): the daemon asks pi nothing, so this report is
//      all it knows of the model reviews run on;
//   3. open the PR's session: resume the newest JSONL under its session dir
//      under the SAME id (the provider's cache key), or start one at birth;
//   4. start the planned discovery wave (the engine, rule 9), then send the
//      round order. A JSONL that already holds this command's marker means an
//      earlier worker took the order: this worker continues instead of sending
//      it again (marker idempotency, as the inject bridge's receipt works). A
//      wake outside a round (no round number) is sent as the message alone,
//      with no wave and no lens section, and continued as a wake;
//   5. deliver the wakes held while the round ran, in arrival order. One an
//      earlier worker delivered is not sent again: it is acked once the
//      session's reply to it is finished, and finished first when it is not;
//   6. compact (ledger-pin pins the review ledger through pi's own compact()),
//      inside what is left of the wall clock and the dollar cap: the summary is
//      a paid request, skipped when the budget cannot hold it;
//   7. report usage and done, and exit.
//
// Throughout, the daemon may push the operator's controls (src/botcontrol.ts):
// a steer lands in the turn in flight, a follow-up behind the run, an abort stops the
// session and the passes it started and ends the round with the aborted exit code.
// Each is acked once over `control.ack`. The turns a control starts are waited for
// before the wakes and again before the compaction.
//
// Exit codes: 0 the round was served (a verdict may or may not have been
// written: `done` says), 1 a turn failed (timeout, cap, stream, refused
// login, refused model), 2 bad usage, 3 the handshake or the
// payload could not be trusted, 4 the login was refused up front (unreadable, or
// no model route over it), 5 the session
// could not be opened, 6 the operator aborted the round, 75 the daemon went away, 76 the daemon fenced this
// worker (a stale generation or an inactive command), 143 terminated.
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { EventCostMeter } from "@quickchatai/pi-quickreview/src/pricing.js";
import { CONTEXT_PACK_FILE } from "@quickchatai/pi-quickreview/src/contextpack.js";
import {
  AuthError,
  borrowedCredentials,
  type BorrowedAuth,
} from "@quickchatai/pi-quickreview/src/engine/auth.js";
import { agentDirSettings } from "@quickchatai/pi-quickreview/src/engine/agentdir.js";
import { COMMIT_VERDICT_RE } from "./engine/answerguard.js";
import { NO_LENS, botSdkRuntime } from "./engine/botsdk.js";
import {
  engineLensTools,
  type EngineLensTools,
} from "@quickchatai/pi-quickreview/src/engine/lens/engine-tools.js";
import type { Permits } from "@quickchatai/pi-quickreview/src/engine/lens/permits.js";
import type { LensRunConfig } from "@quickchatai/pi-quickreview/src/engine/lens/runlens.js";
import {
  planLaunch,
  type LaunchUnit,
} from "@quickchatai/pi-quickreview/src/engine/lens/launch-plan.js";
import { engineLensSection } from "@quickchatai/pi-quickreview/src/engine/lens/section.js";
import {
  LensWave,
  launchWave,
  type WaveRow,
} from "@quickchatai/pi-quickreview/src/engine/lens/wave.js";
import type { LensRun } from "@quickchatai/pi-quickreview/src/engine/lens/runlens.js";
import { stopLiveSessions } from "@quickchatai/pi-quickreview/src/engine/livesessions.js";
import { lensLiveSinks, type RoundLive } from "@quickchatai/pi-quickreview/src/engine/livewire.js";
import {
  LENS_LEDGER_FILE,
  LENS_SESSIONS_DIR,
} from "@quickchatai/pi-quickreview/src/engine/openable.js";
import {
  PiHost,
  headerId,
  piSavedProvider,
  type PiHostOptions,
} from "@quickchatai/pi-quickreview/src/engine/pisdk.js";
import { readModelChoice } from "@quickchatai/pi-quickreview/src/modelchoice.js";
import {
  RouteRefused,
  refusalText,
  type ModelRoute,
  type RouteRefusal,
  type RouteResult,
} from "@quickchatai/pi-quickreview/src/modelroute.js";
import { isPinned } from "@quickchatai/pi-quickreview/src/reviewconfig.js";
import type {
  Runtime,
  RuntimeSession,
  SessionSpec,
  TurnOptions,
  TurnResult,
} from "@quickchatai/pi-quickreview/src/engine/port.js";
import { engineLensConfig } from "@quickchatai/pi-quickreview/src/engine/reviewsdk.js";
import {
  credentialPaths,
  loginSourceDirs,
} from "@quickchatai/pi-quickreview/src/engine/toolfence.js";
import {
  TOOL_UMASK,
  checkToolUid,
  toolIdsOf,
} from "@quickchatai/pi-quickreview/src/engine/tooluid.js";
import { connectFromEnv, type IpcClient } from "./ipc/client.js";
import { brokerPermits } from "./ipc/permits.js";
import { IpcError, POST_LANDED, type IpcEventKind } from "./ipc/protocol.js";
import { routeReportOf } from "./ipc/routereport.js";
import {
  WAKES_ACK_OP,
  WAKES_TAKE_OP,
  WORKER_MODES,
  WORKER_SPEC_OP,
  parseWakesTaken,
  parseWorkerSpec,
  lensDirOf,
  roundPassesDir,
  type WorkerMode,
  type WorkerSpec,
} from "./ipc/workerspec.js";
import { WorkerControls, ackSender } from "./botcontrol.js";
import { MAX_REPLY_CHARS, operatorMayPost } from "./operatormessage.js";
import { sessionCommandMarker } from "@quickchatai/pi-quickreview/src/session-command.js";
import { verifiedPayload } from "./session-command-payload.js";
import { newestSessionFile } from "./sessionjsonl.js";
import { WORKER_EXIT_AUTH, WORKER_EXIT_PROVIDER, isProviderTransient } from "./providerfailure.js";
import {
  boundedProviderError,
  providerErrorKind,
} from "@quickchatai/pi-quickreview/src/modelerrors.js";

export const EXIT = {
  ok: 0,
  failed: 1,
  usage: 2,
  handshake: 3,
  auth: WORKER_EXIT_AUTH,
  session: 5,
  aborted: 6,
  /** The turn was ended by a transient provider failure (the connection, a
   * rate limit, an overload; src/providerfailure.ts): the daemon requeues the
   * command with backoff rather than failing it. */
  provider: WORKER_EXIT_PROVIDER,
  lost: 75,
  fenced: 76,
  terminated: 143,
} as const;

/**
 * pi's agent-level retry for the bot's own sessions (the round's and every
 * lens pass's). pi's default (3 attempts, at most a minute apart) gives up
 * inside two minutes, shorter than a provider's ordinary overload or
 * rate-limit window, and the turn is then lost to a worker failure. This is
 * the benchmark sandbox's patience (`BENCH_RETRY`): 5 s doubling to a 2-minute
 * cap over 10 attempts, about 13 minutes per request, which stays well inside
 * `[daemon] round_deadline_min` (75 by default). Provider-level retries stay
 * off, as there: they would hide quota and usage-limit errors from pi. An
 * operator's `retry` in the agent dir's settings.json still wins.
 *
 * A lens pass runs under the shorter per-pass deadline (`[engine]
 * lens_pass_deadline_min`, 8 by default), which can end it while pi is still
 * waiting out this policy. Its failure then names the provider error pi was
 * retrying (packages/pi-plugin/src/engine/lens/deadline.ts
 * `passTimeoutMessage`), so a required pass the outage kept from completing
 * still reads as a transient provider failure (src/providerfailure.ts
 * `isProviderTransientPassError`).
 */
export const BOT_RETRY = {
  enabled: true,
  maxRetries: 10,
  baseDelayMs: 5_000,
  maxAgentDelayMs: 120_000,
} as const;

/** The most rounds of `wakes.take` one worker serves: wakes that arrive while it
 * delivers are served too, but a flood cannot keep a round open for ever. */
const MAX_WAKE_PASSES = 20;
/** How long the round waits for the wave's rows to settle once it has ended
 * them (each ends its session and writes its ledger line). */
const WAVE_SETTLE_MS = 15_000;
const DEFAULT_HEARTBEAT_MS = 15_000;
/** A turn is never given less than this, so a nearly spent cap still runs it. */
const MIN_TURN_MS = 1_000;
/** A summary is not started with less than this left of the wall clock: cut
 * off at the deadline, it would be paid for and never written. */
const MIN_COMPACT_MS = 30_000;
/** The names of the worker's own env the main session's bash needs for the post
 * shims (src/ipc/postshim.ts). Never given to a lens pass. */
const IPC_ENV = [
  "QCR_IPC_SOCKET",
  "QCR_IPC_CAP_FD",
  "QCR_IPC_COMMAND_ID",
  "QCR_IPC_GENERATION",
] as const;

/** The names of a round's identity in the session env. An answer has no round, so
 * the model's bash (and the post scripts it may run) carries none of them: a post
 * would claim a round and the daemon would refuse it. */
const ROUND_ONLY_ENV = ["QCR_ROUND_NO", "QCR_EXPECTED_HEAD", "QCR_POSTING_KEY"] as const;

export interface WorkerArgs {
  command: string;
  mode: WorkerMode;
}

export function parseWorkerArgs(argv: readonly string[]): WorkerArgs | { error: string } {
  let command: string | undefined;
  let mode: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--command") command = argv[++i];
    else if (a === "--mode") mode = argv[++i];
    else return { error: `unknown argument ${JSON.stringify(a)}` };
  }
  if (!command) return { error: "--command <id> is required" };
  if (!mode || !WORKER_MODES.includes(mode as WorkerMode))
    return { error: "--mode must be round or answer" };
  return { command, mode: mode as WorkerMode };
}

export interface WorkerDeps {
  /** The worker's own process env. */
  env: NodeJS.ProcessEnv;
  /** Opens the daemon connection. Omitted: from env and the inherited fd. */
  connect?: () => Promise<IpcClient>;
  /** Builds the host (test seam: the faux provider). Omitted: a PiHost that
   * owns this process, over the spec's agent dir and the borrowed login. */
  makeHost?: (options: PiHostOptions) => Promise<PiHost>;
  /** Test seam over the OpenViking config the session's extension is given. */
  openViking?: Parameters<typeof botSdkRuntime>[1]["openViking"];
  now?: () => number;
  /** Diagnostics: one line, no secret. */
  log?: (line: string) => void;
}

/** What a worker's host is built with to resolve its model: the borrowed
 * login, and the route's inputs. */
export interface WorkerRoute {
  credentials: BorrowedAuth["credentials"];
  /** `PiHostOptions.route`: the pin, the choice, pi's provider, the logins left out. */
  route: NonNullable<PiHostOptions["route"]>;
}

/**
 * The worker's own sequence for its model, up to the host: borrow the login
 * by type, and gather what the route is resolved from. Everything is read
 * from one directory, the one the login is in (`login_dir`, else the agent
 * dir): the worker derives no path of its own.
 *
 *  - The login: every stored key, and every stored login that lasts the
 *    command's wall clock. The worker renews nothing, so a login that would
 *    run out is left out before the route is chosen, and is then never
 *    picked; unless the spec says the bot's refresher is renewing the login
 *    (`login_owner`), and then one that is still outside pi's own refresh
 *    window is kept, unless its provider is one the refresher says it
 *    leaves alone (`login_unrenewed`). A login file that is there and cannot be read throws
 *    (`AuthUnreadable`): an unknown store is never an empty one.
 *  - The pin: the spec's model when it names one (the config's `[models]
 *    model`). A spec with no model part pins nothing.
 *  - The remembered choice (`qcr-model.json`) and pi's saved provider.
 *
 * `note` hears why a remembered choice that is there was not used.
 */
export function workerRoute(
  spec: Pick<
    WorkerSpec,
    "agent_dir" | "login_dir" | "login_owner" | "login_unrenewed" | "model" | "wall_clock_ms"
  >,
  o: { now?: () => number; note?: (line: string) => void } = {},
): WorkerRoute {
  const loginDir = spec.login_dir ?? spec.agent_dir;
  const borrowed = borrowedCredentials({
    srcDir: loginDir,
    needMs: spec.wall_clock_ms,
    // The daemon's word, and only `true` counts: a spec that does not say
    // is one where nothing renews the login for this worker.
    owner: spec.login_owner === true,
    // ...but not for the providers the refresher says it leaves alone.
    ...(spec.login_unrenewed ? { unrenewed: spec.login_unrenewed } : {}),
    ...(o.now ? { now: o.now } : {}),
  });
  const remembered = readModelChoice(loginDir);
  if (remembered.notice !== undefined) o.note?.(remembered.notice);
  const piProvider = piSavedProvider(loginDir);
  return {
    credentials: borrowed.credentials,
    route: {
      skipped: borrowed.skipped,
      ...(isPinned(spec.model) ? { pin: { text: spec.model, from: "config" as const } } : {}),
      ...(remembered.choice !== undefined ? { choice: remembered.choice } : {}),
      ...(piProvider !== undefined
        ? { piProvider: { provider: piProvider, from: "pi-settings" as const } }
        : {}),
    },
  };
}

/** Why the worker has no model, in the words the operator reads. */
function routeRefusalWords(
  refusal: RouteRefusal,
  host: PiHost,
  spec: WorkerSpec,
  now: () => number,
): string {
  const names = new Map(host.modelRuntime.getProviders().map((p) => [p.id, p.name]));
  const nameOf = (provider: string): string => names.get(provider) ?? provider;
  // The borrow reads a login file and knows no provider's display name.
  const named: RouteRefusal =
    refusal.code === "login-too-short"
      ? { ...refusal, logins: refusal.logins.map((l) => ({ ...l, name: nameOf(l.provider) })) }
      : refusal;
  return refusalText(named, "app", {
    agentDir: spec.login_dir ?? spec.agent_dir,
    needMs: spec.wall_clock_ms,
    nameOf,
    now,
  });
}

/** How an operator runs the bot on another model, once a provider refused one. */
const MODEL_REFUSED_REMEDY =
  "Run on another: qcr model use <provider[/model]>, or pin one with [models] model.";

/** Which provider refused which model, and the remedy: the model the failed
 * message was asked of when it names one, the route's otherwise. */
function modelRefusedWords(
  route: ModelRoute,
  failed: { provider: string; model: string } | undefined,
): string {
  const provider = failed?.provider ?? route.provider;
  const spec = failed ? `${failed.provider}/${failed.model}` : route.spec;
  const name = provider === route.provider ? route.providerName : provider;
  return `${name} refused the model ${spec}. ${MODEL_REFUSED_REMEDY}`;
}

/** A user turn's closing marker, in the inject bridge's own spelling. */
function withMarker(text: string, marker: string): string {
  return `${text}${text.endsWith("\n") ? "\n" : "\n\n"}${marker}`;
}

/** The round order as a session is sent it: the saved order, the engine lens
 * section, and the marker. The worker and the debug round's pane both build it
 * here, so the two routes keep one message contract. */
export function roundOrderMessage(order: string, section: string, marker: string): string {
  return withMarker(`${order.trimEnd()}\n\n${section}`, marker);
}

export const wakeMarker = (batchId: string): string => `<!-- qcr-wake:${batchId} -->`;

/** What a continuing worker tells the session. */
export function continuationText(marker: string): string {
  return [
    "The worker that was running this round stopped before the round finished; this conversation is intact. Carry on from where it stopped.",
    "",
    "Before you repeat a step, check what the round already produced: files you wrote, lens results you read, a review that was posted. Never post the same review twice (the post scripts tell you when it is already posted). A planned lens whose result you did not read ran in the worker that is gone: run `lens_wave` over the round's task directory again for it.",
    "",
    `The round order is the message above that carries ${marker}.`,
  ].join("\n");
}

/** What a continuing answer worker tells the session. */
export function answerContinuationText(marker: string): string {
  return [
    "The worker that was answering the operator's message stopped before it finished; this conversation is intact. Finish the answer.",
    "",
    "Before you repeat a step, check what is already done: a review or reply you posted stays posted (the post scripts tell you when it is). Never post the same thing twice.",
    "",
    `The operator's message is the one above that carries ${marker}.`,
  ].join("\n");
}

/** What a worker tells the session when the message it continues is a wake: a
 * held wake an earlier worker delivered and died answering, or a wake outside a
 * round whose worker died. There is no round order and no lens wave to name. */
export function wakeContinuationText(marker: string): string {
  return [
    `The worker that was delivering the message above that carries ${marker} stopped before your reply to it was finished; this conversation is intact. Finish that reply.`,
    "",
    "Before you repeat a step, check what is already done: a review or reply you posted stays posted (the post scripts tell you when it is). Never post the same thing twice.",
  ].join("\n");
}

/** Does the session JSONL already hold `marker`? An unreadable file holds none. */
export function jsonlHasMarker(file: string, marker: string): boolean {
  try {
    return readFileSync(file, "utf8").includes(marker);
  } catch {
    return false;
  }
}

/** Did the session finish answering the user message that carries `marker`:
 * after the LAST user message holding it, and before any other user message, an
 * assistant message that ended its turn (not on a tool call, an error or an
 * abort)? That the message is in the JSONL proves only that it was received. An
 * unreadable file, or one without the marker, answered nothing; a reply a later
 * message interrupted reads as unfinished, so it is finished again rather than
 * lost. */
export function jsonlAnswered(file: string, marker: string): boolean {
  let lines: string[];
  try {
    lines = readFileSync(file, "utf8").split("\n");
  } catch {
    return false;
  }
  /** The marked message is the newest one asked, and no other has come since. */
  let open = false;
  let answered = false;
  for (const line of lines) {
    if (!line.includes('"message"')) continue;
    let entry: {
      type?: unknown;
      message?: { role?: unknown; content?: unknown; stopReason?: unknown };
    };
    try {
      entry = JSON.parse(line) as typeof entry;
    } catch {
      continue;
    }
    const m = entry.message;
    if (entry.type !== "message" || typeof m !== "object" || m === null) continue;
    if (m.role === "user") {
      const marked = textOf(m.content).includes(marker);
      if (marked) answered = false;
      open = marked;
    } else if (
      open &&
      m.role === "assistant" &&
      typeof m.stopReason === "string" &&
      !["toolUse", "error", "aborted"].includes(m.stopReason)
    ) {
      answered = true;
      open = false;
    }
  }
  return answered;
}

const POST_RE = /(?:^|[\s/;&|(])(post-review|approve-pr|reply-thread)\.sh(?:\s|$)/;

/** Whether `output` holds the line the post shim prints last on a post the
 * daemon sent to GitHub on that call, for the script `name` (protocol.ts
 * POST_LANDED), alone on its line: a read of the script or of the shim shows
 * no such line, and a post the daemon only recorded in dry-run, found already
 * confirmed, deferred or holds in flight ends with another (POST_DRY_RUN,
 * POST_HANDED_OVER). */
function postLanded(name: string, output: string): boolean {
  return output.split("\n").some((l) => l.trim() === `${name}: ${POST_LANDED}`);
}

/** The line scripts/commit-verdict.sh prints once it has published a verdict,
 * alone on its line: a read of the script shows it only inside its `echo`. */
const VERDICT_PUBLISHED_RE = /^commit-verdict: published verdict\/\S+$/m;

/** What the daemon wants to know of the session's work: a verdict committed, a
 * post made, and whether the model's last answer was the provider's failure.
 * Observed off the session's events, the way the supervisor reads a round's
 * progress, never off files. */
class RoundWatch {
  verdictWritten = false;
  posted = 0;
  /** The provider's error on the newest assistant message, if that is how it ended. */
  lastError: string | undefined;
  /** The provider and model that message was asked of, when it names both. */
  lastErrorModel: { provider: string; model: string } | undefined;
  /** The text of the newest assistant message that did not end in a tool call:
   * what the model said last, which is an answer's reply. */
  replyText: string | undefined;
  private readonly commands = new Map<string, string>();

  constructor(private readonly report: (kind: IpcEventKind, body?: unknown) => void) {}

  hear(event: Record<string, unknown>): void {
    if (event["type"] === "message_end") {
      const message = event["message"] as
        | {
            role?: unknown;
            stopReason?: unknown;
            errorMessage?: unknown;
            provider?: unknown;
            model?: unknown;
          }
        | undefined;
      if (message?.role === "assistant") {
        const full = event["message"] as { content?: unknown; stopReason?: unknown };
        if (full.stopReason !== "toolUse" && full.stopReason !== "error")
          this.replyText = textOf(full.content);
      }
      // Kept whole: the failure is classified before any display cut.
      if (message?.role === "assistant") {
        const failed = message.stopReason === "error";
        this.lastError = failed
          ? typeof message.errorMessage === "string"
            ? message.errorMessage
            : "the provider returned an error"
          : undefined;
        this.lastErrorModel =
          failed && typeof message.provider === "string" && typeof message.model === "string"
            ? { provider: message.provider, model: message.model }
            : undefined;
      }
      return;
    }
    const id = event["toolCallId"];
    if (typeof id !== "string") return;
    if (event["type"] === "tool_execution_start" && event["toolName"] === "bash") {
      const command = (event["args"] as { command?: unknown } | null | undefined)?.command;
      if (typeof command === "string") this.commands.set(id, command);
      return;
    }
    if (event["type"] !== "tool_execution_end") return;
    const command = this.commands.get(id);
    this.commands.delete(id);
    if (command === undefined || event["isError"] !== false) return;
    // A command that names the script and succeeded may only have read it: a
    // verdict is written when the script's output says it published one.
    const output = textOf((event["result"] as { content?: unknown } | null | undefined)?.content);
    if (COMMIT_VERDICT_RE.test(command) && VERDICT_PUBLISHED_RE.test(output)) {
      this.verdictWritten = true;
      this.report("verdict_written", {});
    }
    // The same for a post: the script must have run and the daemon landed it.
    const post = POST_RE.exec(command);
    if (post && postLanded(post[1]!, output)) {
      this.posted++;
      this.report("posted", { script: `${post[1]}.sh` });
    }
  }
}

/** The text blocks of an assistant message's content, joined. */
function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .flatMap((b: unknown) =>
      typeof b === "object" &&
      b !== null &&
      (b as { type?: unknown }).type === "text" &&
      typeof (b as { text?: unknown }).text === "string"
        ? [(b as { text: string }).text]
        : [],
    )
    .join("\n")
    .trim();
}

/** `: <the file's last line>` for a failure's reason, or nothing. */
function lastLineOf(file: string): string {
  try {
    const line = readFileSync(file, "utf8").trimEnd().split("\n").at(-1)?.trim();
    return line ? `: ${line.slice(0, 300)}` : "";
  } catch {
    return "";
  }
}

class Stop extends Error {
  constructor(
    readonly exit: number,
    readonly reason: string,
  ) {
    super(reason);
  }
}

/** The PR's session, opened. */
interface Opened {
  session: RuntimeSession;
  /** The round's lens tools; none for an answer worker. */
  tools: EngineLensTools | undefined;
  resumed: boolean;
  /** The JSONL it was resumed from; undefined at birth. */
  file: string | undefined;
  /** The JSONL already holds this command's marker: an earlier worker took the order. */
  continuing: boolean;
}

/** Serve one round. Resolves to the exit code; a failed round is a returned
 * code and a `failed` event, never a throw. */
export async function runBotWorker(args: WorkerArgs, deps: WorkerDeps): Promise<number> {
  const log = deps.log ?? ((): void => {});
  const now = deps.now ?? Date.now;
  const env = deps.env;
  const answering = args.mode === "answer";
  if (env["QCR_IPC_COMMAND_ID"] !== args.command) {
    log("botworker: --command is not the command id the daemon put in env");
    return EXIT.usage;
  }

  let client: IpcClient;
  try {
    client = await (deps.connect ?? (() => connectFromEnv("worker", env)))();
  } catch (e) {
    log(`botworker: could not reach the daemon: ${errText(e)}`);
    return EXIT.lost;
  }

  let broken = false;
  const report = (kind: IpcEventKind, body?: unknown): void => {
    if (broken) return;
    try {
      client.event(kind, body);
    } catch {
      broken = true;
    }
  };

  // A daemon that restarts takes the socket with it: there is nobody left
  // to post for this worker, so it stops spending. The same for a daemon that
  // fences it (a newer generation, a command that is no longer active).
  let stopCode: number | undefined;
  let stopReason = "stopped";
  let stopped: Promise<void> = Promise.resolve();
  let session: RuntimeSession | undefined;
  const stopNow = (code: number, why: string): Promise<void> => {
    if (stopCode !== undefined) return stopped;
    stopCode = code;
    stopReason = why;
    log(`botworker: stopping (${why})`);
    stopped = (session?.abort() ?? Promise.resolve())
      .catch(() => {})
      .then(() => stopLiveSessions(5_000))
      .catch(() => {});
    return stopped;
  };
  const checkpoint = (): void => {
    if (stopCode !== undefined) throw new Stop(stopCode, stopReason);
  };
  client.onClose((e) => void stopNow(EXIT.lost, `the daemon connection ended: ${e.message}`));
  client.onError((e) => {
    if (e.code === "stale_generation" || e.code === "command_inactive" || e.code === "unauthorized")
      void stopNow(EXIT.fenced, `the daemon fenced this worker: ${e.code}`);
  });
  // The operator's controls. They are taken from the moment the daemon
  // connects: one that arrives before the session is open is refused, not lost.
  let turnLimits: () => TurnOptions = () => ({});
  const controls = new WorkerControls({
    session: () => session,
    limits: () => turnLimits(),
    abort: () => stopNow(EXIT.aborted, "the round was aborted by the operator"),
    ack: ackSender((op, body) => client.request(op, body)),
    log,
  });
  client.onControl((kind, body) => controls.receive(kind, body));

  let host: PiHost | undefined;
  let beat: ReturnType<typeof setInterval> | undefined;
  let endWave: () => Promise<void> = async () => {};
  const started = now();
  try {
    const spec = await handshake(client, args);
    const deadline = started + spec.wall_clock_ms;
    const remaining = (): number => Math.max(MIN_TURN_MS, deadline - now());

    // The payload is what the daemon dispatched, byte for byte, or nothing runs.
    const verified = verifiedPayload(
      { payload_path: spec.payload_path, payload_sha256: spec.payload_sha256 },
      "the command's payload",
    );
    if (!verified.ok) throw new Stop(EXIT.handshake, verified.why);
    // An answer posts only when the operator marked the message: the daemon's word
    // (the spec) and the sealed payload both have to say so.
    const mayPost =
      answering && spec.may_post === true && operatorMayPost(verified.payload.toString("utf8"));

    // The login: borrowed, blanked, and filtered against this worker's own
    // cap; with it, what the model route is resolved from.
    let routing: WorkerRoute;
    try {
      routing = workerRoute(spec, { now, note: (m) => log(`botworker: ${m}`) });
    } catch (e) {
      if (e instanceof AuthError) throw new Stop(EXIT.auth, e.message);
      throw e;
    }
    checkpoint();

    // The host, the lens tools and the session. The model's tools run as the
    // tool uid wherever the image asks for it.
    const wave = new LensWave();
    let lensUsd = 0;
    let lensRuns = 0;
    const marker = sessionCommandMarker(spec.command_id, spec.payload_sha256);
    let opened: Opened;
    let made: PiHost;
    try {
      checkToolUid(env, { what: "the bot worker", instead: "", isolated: true });
      const ids = toolIdsOf(env);
      made = await (deps.makeHost ?? PiHost.create)({
        agentDir: spec.agent_dir,
        ownsProcess: true,
        homeDir: homedir(),
        ...(ids !== null && !("refused" in ids) ? { toolUid: ids } : {}),
        fenceDirs: [
          ...loginSourceDirs(env),
          ...(spec.login_dir ? [spec.login_dir] : []),
          ...credentialPaths(env, spec.env),
        ],
        credentials: routing.credentials,
        route: routing.route,
        // A provider key reaches pi from the worker's own environment.
        authEnv: env,
        settings: { retry: BOT_RETRY, ...agentDirSettings(spec.agent_dir) },
      });
      host = made;
    } catch (e) {
      throw new Stop(EXIT.session, `could not open the session: ${errText(e)}`);
    }
    // The route, before the first session: the main session and every lens
    // pass that names no model run on it, and a worker with none says why
    // once, here, instead of failing each of them.
    let routed: RouteResult;
    try {
      routed = await made.route();
    } catch (e) {
      throw new Stop(EXIT.session, `could not resolve the model: ${errText(e)}`);
    }
    if (!routed.ok) throw new Stop(EXIT.auth, routeRefusalWords(routed.refusal, made, spec, now));
    const route = routed.route;
    log(`botworker: model ${route.spec} (${route.source})`);
    for (const notice of route.notices) log(`botworker: ${notice}`);
    checkpoint();
    try {
      // The lens cap is the daemon's, over every worker: a pass asks the broker.
      const permits = brokerPermits(client, (m) => log(`botworker: ${m}`));
      opened = await openSession(
        made,
        spec,
        env,
        wave,
        marker,
        deps,
        log,
        permits,
        (run) => {
          lensUsd += run.result.usage.cost;
          lensRuns++;
        },
        answering ? { mayPost } : undefined,
      );
    } catch (e) {
      // A session whose own spec names a provider with no credential here.
      if (e instanceof RouteRefused)
        throw new Stop(EXIT.auth, routeRefusalWords(e.refusal, made, spec, now));
      throw new Stop(EXIT.session, `could not open the session: ${errText(e)}`);
    }
    const { tools, resumed, continuing } = opened;
    const live = opened.session;
    session = live;
    checkpoint();

    const watch = new RoundWatch(report);
    let accepted = false;
    live.subscribe((event) => {
      if (!accepted && event["type"] === "agent_start") {
        accepted = true;
        report("accepted", { command_id: spec.command_id, continued: continuing });
      }
      // pi summarises a history near its window before the turn starts, so
      // `agent_start` waits behind it: the daemon is told a compaction runs,
      // and when it ends, or it would read the wait as a command never accepted.
      if (event["type"] === "compaction_start")
        report("progress", { stage: "compaction_running" });
      if (event["type"] === "compaction_end") report("progress", { stage: "compaction_ended" });
      watch.hear(event);
    });
    report("ready", {
      session_id: live.id,
      session_file: opened.file ?? null,
      resumed,
      continued: continuing,
      // The model this command runs on, as resolved above: the daemon's only
      // source for it.
      route: routeReportOf(routed.route),
    });
    beat = setInterval(
      () =>
        report("progress", {
          stage: "heartbeat",
          turns: live.stats().turns,
          busy: live.stats().busy,
        }),
      spec.heartbeat_ms ?? DEFAULT_HEARTBEAT_MS,
    );
    beat.unref();

    turnLimits = () => ({
      timeoutMs: remaining(),
      ...(spec.cap_usd !== undefined
        ? { capUsd: Math.max(0, spec.cap_usd - live.stats().spentUsd) }
        : {}),
    });
    // What the round has cost, priced the way the transcript is (the core's
    // pricing.ts): the session's assistant messages, its compaction summary,
    // and the passes its lens tools reported, each run once, and, at the end,
    // the lens ledger's warm-ups. The
    // daemon's est_usd takes it in place of measuring the transcript. A round
    // with a call pi stamped at zero for its tokens (a model pi has no price
    // for) has no total: `total_usd` is null, which the daemon keeps nothing of,
    // so the round's spend is recorded as unknown, never as the priced part.
    const meter = new EventCostMeter();
    live.subscribe(
      (event) => {
        const type = event["type"];
        if (
          type === "message_end" ||
          type === "compaction_end" ||
          type === "tool_execution_update" ||
          type === "tool_execution_end"
        )
          meter.add(JSON.stringify(event));
      },
      { updates: true },
    );
    const usage = (): void =>
      report("usage", {
        total_usd: meter.costUsd,
        lens_usd: lensUsd,
        lens_runs: lensRuns,
        turns: live.stats().turns,
      });
    const settle = (r: TurnResult, what: string): void => {
      usage();
      checkpoint();
      if (r.timedOut) throw new Stop(EXIT.failed, `${what}: the wall-clock cap ran out`);
      if (r.capped) throw new Stop(EXIT.failed, `${what}: the dollar cap was reached`);
      // A transient provider failure (the connection, a rate limit, an
      // overload) exits `provider`: the same turn later succeeds, so the daemon
      // requeues it with backoff. Any other ends the command `failed`.
      // Each is classified on the provider's whole message, by the one ordered
      // classifier (src/modelerrors.ts); the bounded words the daemon keeps
      // read as the same kind (`boundedProviderError`).
      if (r.streamError) {
        const lead = `${what}: output stream failed: `;
        throw new Stop(
          isProviderTransient(lead + r.streamError) ? EXIT.provider : EXIT.failed,
          lead + boundedProviderError(r.streamError),
        );
      }
      // A provider failure ends the turn as an assistant message, not as a throw.
      if (watch.lastError !== undefined) {
        // The kind is read before any wording: a rate limit is tried before a
        // refused login, so a rate-limit text that carries a status number as
        // a count is still retried.
        const kind = providerErrorKind(watch.lastError);
        if (kind === "auth")
          throw new Stop(
            EXIT.failed,
            `${what}: the provider refused the login: ${watch.lastError.slice(0, 300)}`,
          );
        // The credential was taken and the model refused: this model's
        // failure, named, and never the login's.
        if (kind === "model_refused")
          throw new Stop(
            EXIT.failed,
            `${what}: ${modelRefusedWords(route, watch.lastErrorModel)} ` +
              `The provider said: ${boundedProviderError(watch.lastError)}`,
          );
        const lead = `${what}: the provider failed the turn: `;
        throw new Stop(
          isProviderTransient(lead + watch.lastError) ? EXIT.provider : EXIT.failed,
          lead + boundedProviderError(watch.lastError),
        );
      }
      if (r.code !== 0)
        throw new Stop(EXIT.failed, `${what}: the turn failed${lastLineOf(spec.stderr_file)}`);
    };
    const deliver = async (text: string, what: string): Promise<void> => {
      // Read when the turn starts: queued behind an operator's turn, the message
      // runs under what is left after it.
      const d = await live.followUp(text, () => turnLimits());
      if (d.status === "queued") {
        // An operator's turn is in flight, and this message runs behind it: its
        // result is its own turn's, never a later turn's that ran after it (the
        // operator's turns are settled by settleControls).
        await controls.drain();
        const own = d.result !== undefined ? await d.result : null;
        if (own === null) throw new Stop(EXIT.failed, `${what}: the message was not run (queued)`);
        settle(own, what);
        return;
      }
      if (d.status !== "handled")
        throw new Stop(EXIT.failed, `${what}: the message was not run (${d.status})`);
      settle(d.result, what);
    };
    // The turns an operator's control started: settled before the round goes on,
    // each of them, so a later one's success does not hide an earlier one's failure.
    const settleControls = async (close: boolean): Promise<void> => {
      await (close ? controls.drainAndClose() : controls.drain());
      checkpoint();
      for (const r of await controls.settledTurns()) settle(r, "the operator's message");
    };

    // The round's turn. The engine starts the planned wave first, so the lenses
    // are in flight while the session reads. A continuation does not: the rows ran
    // in the worker that is gone, and the session is told so. An answer is one
    // turn: the operator's message, no wave and no wakes (the daemon's own wakes
    // stay held for the round).
    let wakesDelivered = 0;
    if (answering) {
      const message = verified.payload.toString("utf8");
      if (continuing) {
        report("progress", { stage: "continuing" });
        await deliver(answerContinuationText(marker), "the continuation");
      } else {
        report("progress", { stage: "message_sent" });
        settle(await live.prompt(withMarker(message, marker), turnLimits()), "the answer");
      }
    } else {
      // A wake outside a round (a command with no round) is a message, delivered
      // as a held wake is: no lens section and no wave, for there is no round to
      // plan one for.
      const standaloneWake = spec.round_no === null;
      if (continuing) {
        report("progress", { stage: "continuing" });
        await deliver(
          standaloneWake ? wakeContinuationText(marker) : continuationText(marker),
          "the continuation",
        );
      } else if (standaloneWake) {
        report("progress", { stage: "wake_sent" });
        settle(
          await live.prompt(withMarker(verified.payload.toString("utf8"), marker), turnLimits()),
          "the wake",
        );
      } else {
        const planned = plannedWave(spec, env);
        if (planned.note) log(`botworker: ${planned.note}`);
        const section = engineLensSection(
          planned.dir,
          spec.planned_wave && planned.units.length
            ? { dir: planned.dir, agents: planned.units.map((u) => u.agent) }
            : null,
        );
        if (spec.planned_wave && planned.units.length) {
          const stop = new AbortController();
          if (tools === undefined)
            throw new Stop(EXIT.session, "a round opens with its lens tools");
          const rows: WaveRow[] = launchWave(wave, tools.runner, planned.units, stop.signal);
          report("progress", { stage: "wave_started", rows: rows.length });
          endWave = async () => {
            stop.abort();
            let timer: NodeJS.Timeout | undefined;
            await Promise.race([
              Promise.allSettled(rows.map((row) => row.done)),
              new Promise((resolve) => (timer = setTimeout(resolve, WAVE_SETTLE_MS))),
            ]);
            clearTimeout(timer);
            endWave = async () => {};
          };
        }
        const order = verified.payload.toString("utf8");
        report("progress", { stage: "round_order_sent" });
        settle(
          await live.prompt(roundOrderMessage(order, section, marker), turnLimits()),
          "the round",
        );
      }
      // Whatever the operator steered or followed up with runs to its end first.
      await settleControls(false);
      // The turns are over: a wave row nobody joined is not wanted any more.
      await endWave();

      // The wakes held while the round ran, in arrival order.
      for (let pass = 0; pass < MAX_WAKE_PASSES; pass++) {
        let batches;
        try {
          batches = parseWakesTaken(await client.request(WAKES_TAKE_OP, {})).batches;
        } catch (e) {
          if (e instanceof IpcError && e.code === "unknown_op") break;
          throw e;
        }
        if (batches.length === 0) break;
        for (const batch of batches) {
          const mark = wakeMarker(batch.id);
          const file = live.sessionFile;
          // A batch an earlier worker delivered and died before acking is not sent
          // again. It is acked once the session's reply to it is finished: the
          // marker in the JSONL proves only that the message was received, so a
          // reply the dead worker left unfinished is finished first, under the
          // same mark (the next worker looks after the newest one).
          if (!(file !== null && jsonlHasMarker(file, mark)))
            await deliver(withMarker(batch.message, mark), `wake ${batch.id}`);
          else if (!jsonlAnswered(file, mark))
            await deliver(withMarker(wakeContinuationText(mark), mark), `wake ${batch.id}`);
          await client.request(WAKES_ACK_OP, { id: batch.id });
          wakesDelivered++;
        }
        report("progress", { stage: "wakes_delivered", delivered: wakesDelivered });
      }
    }

    // Nothing is steered into a round that is closing; an abort still is.
    await settleControls(true);

    // Compaction through ledger-pin: pi's own compact() fires the session's
    // session_before_compact. An optimisation, so a failure is reported and not fatal.
    // The summary is a paid request like a turn, so it runs inside what the
    // command has left of its wall clock and its dollar cap, never after
    // them: too little time left skips it here, and the runtime cuts it off at
    // the deadline and skips one whose most the cap cannot cover.
    let compacted = "skipped";
    if (spec.compact !== false && live.compact) {
      const left = deadline - now();
      if (left < MIN_COMPACT_MS) {
        report("compacted", {
          status: "skipped",
          reason: `${Math.max(0, Math.round(left / 1000))} s of the wall clock left, under the ${MIN_COMPACT_MS / 1000} s a summary is given`,
        });
      } else {
        report("progress", { stage: "compacting" });
        const outcome = await live.compact({
          timeoutMs: left,
          ...(spec.cap_usd !== undefined
            ? { capUsd: Math.max(0, spec.cap_usd - live.stats().spentUsd) }
            : {}),
        });
        compacted = outcome.status;
        report("compacted", outcome);
      }
    }

    checkpoint();
    if (!answering) foldLensLedger(meter, lensLedgerOf(spec));
    usage();
    report("done", {
      mode: args.mode,
      ...(answering
        ? {
            // What the model said last, for the operator: the daemon writes it to the
            // command's result file. A last message with no text is no reply, and
            // none is sent (the daemon says the worker ended without one).
            ...(watch.replyText !== undefined && watch.replyText.trim() !== ""
              ? { reply: watch.replyText.slice(0, MAX_REPLY_CHARS) }
              : {}),
            may_post: mayPost,
          }
        : {}),
      session_id: live.id,
      resumed,
      continued: continuing,
      verdict_written: watch.verdictWritten,
      posted: watch.posted,
      wakes_delivered: wakesDelivered,
      controls: { ...controls.counts },
      compacted,
      turns: live.stats().turns,
      total_usd: meter.costUsd,
      lens_usd: lensUsd,
      elapsed_ms: now() - started,
    });
    return EXIT.ok;
  } catch (e) {
    // A dropped connection fails whatever request was in flight; the cause is the
    // stop code, not the request's error (the supervisor reads lost/fenced from it).
    const stop =
      e instanceof Stop
        ? e
        : stopCode !== undefined
          ? new Stop(stopCode, stopReason)
          : new Stop(EXIT.failed, errText(e));
    log(`botworker: ${stop.reason}`);
    report("failed", { code: stop.exit, reason: stop.reason });
    return stop.exit;
  } finally {
    if (beat !== undefined) clearInterval(beat);
    await endWave().catch(() => {});
    await session?.dispose().catch(() => {});
    host?.dispose();
    await controls.flush().catch(() => {});
    await client.drain().catch(() => {});
    client.close();
  }
}

const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e)).slice(0, 500);

/** The hello is the daemon's; the spec is its answer to who this command is. */
async function handshake(client: IpcClient, args: WorkerArgs): Promise<WorkerSpec> {
  let spec: WorkerSpec;
  try {
    spec = parseWorkerSpec(await client.request(WORKER_SPEC_OP, {}));
  } catch (e) {
    throw new Stop(EXIT.handshake, `no usable spec from the daemon: ${errText(e)}`);
  }
  if (spec.command_id !== args.command || spec.mode !== args.mode)
    throw new Stop(EXIT.handshake, "the spec is for another command or mode");
  if (spec.pr !== client.pr) throw new Stop(EXIT.handshake, "the spec is for another PR");
  if (Object.keys(spec.env).some((k) => k.startsWith("QCR_IPC_")))
    throw new Stop(
      EXIT.handshake,
      "the spec's env names the IPC variables, which are the worker's",
    );
  return spec;
}

/** The task directory of a round's pass dir and the discovery wave planned over
 * it. The worker and the debug round plan the wave through this one recipe. */
export function planTaskWave(
  passes: string,
  root: string,
  pr: number,
  path: string | undefined,
): { dir: string; units: LaunchUnit[]; note?: string } {
  const dir = join(passes, "tasks");
  if (!existsSync(dir)) return { dir, units: [] };
  const plan = planLaunch(
    { dirs: [passes] },
    { QCR_SANDBOX_ROOT: root, QCR_PR: String(pr), PATH: path },
  );
  return plan.ok
    ? { dir, units: plan.units }
    : { dir, units: [], note: `engine wave not planned: ${plan.error}`.slice(0, 300) };
}

/** The planned discovery wave's task files: the round's own pass dir. */
function plannedWave(
  spec: WorkerSpec,
  env: NodeJS.ProcessEnv,
): { dir: string; units: LaunchUnit[]; note?: string } {
  return planTaskWave(roundPassesDir(spec, spec.round_no ?? 0), spec.root, spec.pr, env["PATH"]);
}

/** The main session's spec: the daemon's env, plus the IPC names the post shims
 * read from the model's bash. A lens pass never gets those. */
function sessionSpecOf(
  spec: WorkerSpec,
  env: NodeJS.ProcessEnv,
  answer?: { mayPost: boolean },
): SessionSpec {
  const ipc: Record<string, string> = {};
  // An answer that may not post is given no way to reach the daemon at all.
  if (!answer || answer.mayPost)
    for (const name of IPC_ENV) {
      const value = env[name];
      if (value !== undefined) ipc[name] = value;
    }
  const own: Record<string, string> = { ...spec.env };
  if (answer) for (const name of ROUND_ONLY_ENV) delete own[name];
  return {
    cwd: spec.cwd,
    env: { ...own, ...ipc },
    model: spec.model,
    systemPromptFile: spec.system_prompt_file,
    name: spec.session,
    eventsFile: spec.events_file,
    stderrFile: spec.stderr_file,
    limits: {
      timeoutMs: spec.wall_clock_ms,
      ...(spec.cap_usd !== undefined ? { capUsd: spec.cap_usd } : {}),
    },
  };
}

const lensLedgerOf = (spec: WorkerSpec): string => join(lensDirOf(spec), LENS_LEDGER_FILE);

/** The ledger's lines priced into `meter`: a run a tool result already reported
 * adds nothing, a cache warm-up (which only the ledger records) is added. */
function foldLensLedger(meter: EventCostMeter, file: string): void {
  try {
    for (const line of readFileSync(file, "utf8").split("\n")) meter.add(line);
  } catch {
    // no ledger: the round ran no pass
  }
}

/** Open the PR's session: the engine's lens tools over this round's own ledger
 * and JSONLs, the bot runtime over them, and then resume the newest JSONL
 * under the PR's session dir (same id) or, with none, a session born there. */
async function openSession(
  host: PiHost,
  spec: WorkerSpec,
  env: NodeJS.ProcessEnv,
  wave: LensWave,
  marker: string,
  deps: WorkerDeps,
  log: (line: string) => void,
  permitPort: Permits,
  tap: (run: LensRun) => void,
  answer?: { mayPost: boolean },
): Promise<Opened> {
  if (answer) return openAnswerSession(host, spec, env, marker, deps, log, answer);
  const round = spec.round_no ?? 0;
  const lensDir = lensDirOf(spec);
  const live: RoundLive | undefined =
    spec.round_no !== null
      ? { root: spec.root, key: spec.session, round: spec.round_no }
      : undefined;
  const lensSpec: SessionSpec = {
    ...sessionSpecOf(spec, {}),
    env: { ...spec.env, PI_CODING_AGENT_DIR: spec.agent_dir },
  };
  const base: LensRunConfig = {
    ...engineLensConfig(host, lensSpec),
    warn: (m) => console.error(`[lens] ${m}`),
  };
  // The round's context pack sits beside its task files, not beside the ledger.
  const packFile = join(roundPassesDir(spec, round), CONTEXT_PACK_FILE);
  const pack = existsSync(packFile) ? readFileSync(packFile, "utf8") : "";
  const tools = engineLensTools(
    {
      ...base,
      permitPort,
      ledgerPath: lensLedgerOf(spec),
      sessionsDir: join(lensDir, LENS_SESSIONS_DIR),
      // Each pass's own LiveEvent log beside the main one: the board's viewer
      // lists the round's lens logs, and a pass without one has no transcript.
      ...(live
        ? {
            live: lensLiveSinks(live, { pr: spec.pr, session: spec.session }, spec.env, (m) =>
              log(`botworker: ${m}`),
            ),
          }
        : {}),
      ...(base.cache && pack ? { cache: { ...base.cache, pack } } : {}),
    },
    wave,
    tap,
  );
  const runtime = botSdkRuntime(host, {
    lens: tools,
    processEnv: env,
    ...(live ? { live } : {}),
    warn: (m) => log(`botworker: ${m}`),
    ...(deps.openViking ? { openViking: deps.openViking } : {}),
  });
  const sessionSpec = sessionSpecOf(spec, env);
  const file = newestSessionFile(spec.session_dir);
  if (file === undefined) {
    const born = await runtime.create({ ...sessionSpec, sessionDir: spec.session_dir });
    return { session: born, tools, resumed: false, file: undefined, continuing: false };
  }
  const resumed = await resumeUnderOwnId(runtime, file, sessionSpec);
  return { session: resumed, tools, resumed: true, file, continuing: jsonlHasMarker(file, marker) };
}

/** Resume a session JSONL and refuse a session that came back under another id:
 * a worker's resume must continue the PR's conversation, never fork it. */
export async function resumeUnderOwnId(
  runtime: Pick<Runtime, "resume">,
  file: string,
  spec: SessionSpec,
): Promise<RuntimeSession> {
  const id = headerId(file);
  const resumed = await runtime.resume(file, spec);
  if (id !== null && resumed.id !== id) {
    await resumed.dispose();
    throw new Error(`the resumed session id ${resumed.id} is not the JSONL's ${id}`);
  }
  return resumed;
}

/** An answer worker's session: the PR's newest JSONL resumed under its own id (an
 * answer never births one), with the read-only tool set and no lens tool. */
async function openAnswerSession(
  host: PiHost,
  spec: WorkerSpec,
  env: NodeJS.ProcessEnv,
  marker: string,
  deps: WorkerDeps,
  log: (line: string) => void,
  answer: { mayPost: boolean },
): Promise<Opened> {
  const file = newestSessionFile(spec.session_dir);
  if (file === undefined)
    throw new Error(`#${spec.pr} has no session to resume: an answer never births one`);
  const liveRound = spec.round_no ?? spec.live_round;
  const runtime = botSdkRuntime(host, {
    lens: NO_LENS,
    answer,
    processEnv: env,
    ...(liveRound !== undefined
      ? { live: { root: spec.root, key: spec.session, round: liveRound } }
      : {}),
    warn: (m) => log(`botworker: ${m}`),
    ...(deps.openViking ? { openViking: deps.openViking } : {}),
  });
  const resumed = await resumeUnderOwnId(runtime, file, sessionSpecOf(spec, env, answer));
  return {
    session: resumed,
    tools: undefined,
    resumed: true,
    file,
    continuing: jsonlHasMarker(file, marker),
  };
}

async function main(): Promise<void> {
  const parsed = parseWorkerArgs(process.argv.slice(2));
  if ("error" in parsed) {
    process.stderr.write(`botworker: ${parsed.error}\n`);
    process.exit(EXIT.usage);
  }
  // Under the tool uid the run uid and the tool uid share one
  // gid: what this worker's file tools write (a verdict staged, a review body)
  // the model's bash may rewrite (commit-verdict.sh, render-review.sh), and the
  // reverse, so both write group-writable files. The daemon keeps its own umask:
  // the files it writes for a session to read (the recall hints) stay its own.
  const ids = toolIdsOf(process.env);
  if (ids !== null && !("refused" in ids)) process.umask(TOOL_UMASK);
  // The supervisor's TERM is the hard stop (the process exit); this stops the
  // sessions first so a turn in flight is aborted and its JSONL closed.
  for (const sig of ["SIGTERM", "SIGINT"] as const)
    process.on(sig, () => {
      void stopLiveSessions(3_000).finally(() => process.exit(EXIT.terminated));
    });
  const code = await runBotWorker(parsed, {
    env: process.env,
    log: (line) => process.stderr.write(`${line}\n`),
  });
  process.exit(code);
}

// Run only as the entry point, not when a test imports runBotWorker.
if (process.argv[1]?.endsWith("botworker.js")) void main();
