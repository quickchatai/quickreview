// The runtime `qcr review` hosts its main session on when `[engine] runtime =
// "sdk"`: the round's session as an in-process SDK session, with the pieces the
// `pi` child gets as files handed over as data (packages/pi-plugin/src/engine/roundsdk.ts).
//
// The route prepares a private agent dir for the run (src/hostroute.ts
// prepareHostRun: a refresh-blanked copy of the owner's login, the model list,
// settings.json), and the round's spec names it (`PI_CODING_AGENT_DIR`). This
// runtime builds its host on that dir when the first session is asked for:
//
//   login        borrowed from the dir's auth.json (auth.ts
//                `borrowedCredentials`): an in-memory, read-only copy, with
//                nothing here to renew it. A login that would expire inside
//                the turn is left out and named to the host's route, which
//                refuses a session on its provider (`login-too-short`); no
//                login file at all is an empty store. A route that borrowed
//                the login itself (`credentials`) hands it over instead, and
//                no file is read. A provider key is looked up by pi, by pi's
//                own names and in pi's own order (a stored credential owns its
//                provider), in the spec's env over this process's.
//   model        a session whose spec names no model runs on the host's route:
//                the route an earlier step resolved, or the inputs the host
//                resolves one from (`route`). A route that had to know its
//                model before the run (to show it, to ask) builds the host
//                first, with `reviewHostOptions`, and hands it over
//                (`prebuilt`): the sessions run on the host the route was
//                resolved on.
//   settings     the dir's settings.json supplies what the process route's pi
//                reads from it: the durable retry and the HTTP idle timeout.
//   dispatcher   pi's HTTP dispatcher is installed when the route owns its
//                process (`qcr review`); inside a running pi (the plugin's
//                /review, `hostPi`) pi's own is reused.
//   lens tool    the engine's own (`lens`, `lens_wave`: engineLensTools,
//                packages/pi-plugin/src/engine/lens/engine-tools.ts), through the `lens` option, or,
//                with the `engine` option, over a runner this module builds on
//                the host: the passes are SDK sessions of this process, not `pi`
//                children, so the process env is never changed. A route that
//                hands neither has no lens tool and gets no session. The
//                `engine` option carries the round's `engineLens` (wave.ts),
//                which the round reads: its board and runner, and whether the
//                engine starts the planned wave (`[pi] engine_wave`). With the
//                run's `live` handed in, each pass logs to its own
//                `lens-<id>.jsonl` beside the round's main log.
//
// Stopping: every session is in the live registry (livesessions.ts), which the
// detached driver's signal handler aborts and disposes before it exits.
//
// One runtime hosts one review at a time: its lens board and its lens runner
// are the run's (the round clears the board when it starts), so a caller that
// runs reviews side by side builds a runtime per run (packages/pi-plugin/src/reviewapi.ts asks
// for one per run) and disposes it after.
import { appendFileSync } from "node:fs";
import { isAbsolute } from "node:path";
import { lensRunConfigFromEnv } from "../../extensions/lens.js";
import type { SkippedLogin } from "../modelroute.js";
import { agentDirSettings } from "./agentdir.js";
import { borrowedCredentials } from "./auth.js";
import { engineLensTools, type EngineLensTools } from "./lens/engine-tools.js";
import { withRoundPack } from "./lens/round-lens.js";
import type { LensRunConfig } from "./lens/runlens.js";
import { LensWave, type EngineRoute, type EngineRouteRuntime } from "./lens/wave.js";
import { lensLiveSinks, type RunLive } from "./livewire.js";
import { PiHost, type PiHostOptions } from "./pisdk.js";
import type { SessionHost } from "./sessionhost.js";
import { credentialPaths, loginSourceDirs } from "./toolfence.js";
import { checkToolUid, toolIdsOf } from "./tooluid.js";
import type { BudgetReason } from "./budget.js";
import type { LensLedgerLine } from "../lensresult.js";
import type { Runtime, RuntimeSession, SessionSpec } from "./port.js";
import { BASH_ENV_ALLOW, reviewerStub, roundSdkExtras, type RoundLensTools } from "./roundsdk.js";
import { sdkRuntime, type SessionExtras } from "./sdkruntime.js";

export interface ReviewSdkOptions {
  /** Builds the host. Omitted: a PiHost over the run's private agent dir, which
   * owns this process (installs pi's HTTP dispatcher) unless `ownsProcess` or
   * `hostPi` says otherwise. */
  makeHost?: (o: PiHostOptions) => Promise<PiHost>;
  /** The round's lens tool, given the spec it serves and the host its passes
   * run on. Omitted: the `engine` option's (or `extras`'). */
  lens?: (spec: SessionSpec, host: SessionHost) => RoundLensTools;
  /** This process's env: the tool uid split is read from it, and pi looks for
   * a provider key in it under the spec's own. Omitted: `process.env`. */
  processEnv?: NodeJS.ProcessEnv;
  /** Replaces the round's extras (the extension factories, tool allowlist and
   * context stub of a main session) for a session that is not a round's, such
   * as the defect judge's. */
  extras?: (spec: SessionSpec) => SessionExtras;
  /** `[pi] lens_runtime = engine`: the round's lens tools are ours (`lens`,
   * `lens_wave`), their passes SDK sessions on the session's host. `wave` is the
   * round's board (given, so a route can name it before the host exists);
   * `plannedWave` is `[pi] engine_wave`. Takes the `lens` slot. `config` builds
   * the passes' runner config (default `engineLensConfig`): the bench keeps its
   * agents elsewhere. */
  engine?: {
    wave?: LensWave;
    plannedWave: boolean;
    config?: (host: SessionHost, spec: SessionSpec) => LensRunConfig;
  };
  /** The last resort of a turn its abort and dispose did not end
   * (packages/pi-plugin/src/engine/budget.ts). `qcr review` and the bench own their process and
   * pass one that exits it. Omitted: the process is left to its owner. */
  backstop?: (reason: BudgetReason) => void;
  /** Where the round's diagnostics go, one line each: a lens runner's warnings
   * (`[lens] …`, unless its config has a `warn` of its own) and ledger-pin's.
   * Omitted: nowhere. Their debug lines (a cache group's pin evidence, a ledger
   * ledger-pin ignores) never come here: they go to the run's log, the session
   * spec's `stderrFile` (`out/pi-stderr.log`), so a terminal shows a person
   * only what they may act on. */
  warn?: (line: string) => void;
  /** The user's home, resolved by the host: the tool fence keeps its `.pi` out
   * and expands a tool's `~` against it (PiHostOptions.homeDir). */
  homeDir?: string;
  /** The route owns this process (`qcr review`, the bench): PiHost may install
   * pi's HTTP dispatcher. Default true. */
  ownsProcess?: boolean;
  /** The runtime is built by an extension of the running pi (the pi plugin's
   * /review): PiHostOptions.hostPi. Implies `ownsProcess: false`. */
  hostPi?: boolean;
  /** The stretch at the end of a login's life a login must last beyond the
   * run's time budget to be borrowed from the agent dir (`borrowedCredentials`'
   * margin). Default pi's own refresh margin. */
  authMarginMs?: number;
  /** Paths the tool fence keeps out beside the defaults: where the host's own
   * login lives when no env names it (the plugin's host pi agent dir). */
  fenceDirs?: readonly string[];
  /** The login, borrowed by the route before the run
   * (packages/pi-plugin/src/engine/auth.ts `borrowedCredentials`): the host
   * holds it in memory, and the run's agent dir has no `auth.json` to read.
   * Omitted: the agent dir's own login file, borrowed here with nothing to
   * renew it. */
  credentials?: PiHostOptions["credentials"];
  /** What decides the model of a session whose spec names none
   * (`PiHostOptions.route`). Omitted: no pin and no choice, so the host
   * resolves one from its credentials alone. */
  route?: PiHostOptions["route"];
  /** A host built before the run over this agent dir, for a route that
   * resolved its model on it: the dir's sessions run on that host and no other
   * is built. It need not be pi's (sessionhost.ts). Undefined for a dir it has
   * no host for. The runtime disposes it with the hosts it built itself. */
  prebuilt?: (agentDir: string) => SessionHost | undefined;
  /** The run's LiveEvent logs (ReviewOptions.runtime's request): with the
   * `engine` option, each lens pass logs to its own `lens-<id>.jsonl` beside
   * the round's main log, under the main session's identity, as a bot round's
   * passes do. Omitted: the passes log nothing (the main log is the round's
   * own, `RoundSpec.live`). */
  live?: RunLive;
}

/** The review SDK runtime: a runtime, carrying the engine route when it has one.
 * `dispose` releases every host it built (their sessions and in-memory logins);
 * a later session builds a host again. */
export type ReviewSdkRuntime = EngineRouteRuntime & { dispose(): Promise<void> };

/** The lens runner's config on the review route's host: the passes read the agent
 * dir's agents, carry the reviewer stub and the same bash env allowlist as
 * the main session, and (with a context pack beside the round's ledger) warm
 * their cache groups with it. */
export function engineLensConfig(host: SessionHost, spec: SessionSpec): LensRunConfig {
  const base = lensRunConfigFromEnv(spec.env, host, spec.cwd);
  const root = spec.env["QCR_SANDBOX_ROOT"];
  if (root === undefined)
    throw new Error("a round's spec names its production tree (QCR_SANDBOX_ROOT)");
  return withRoundPack(
    {
      ...base,
      agentsFiles: [reviewerStub(root, spec.cwd)],
      bashEnv: { allow: BASH_ENV_ALLOW },
    },
    spec.env,
  );
}

/** `SessionSpec.env` names this dir: the run's private pi agent dir. */
const AGENT_DIR_ENV = "PI_CODING_AGENT_DIR";

/** `route` with the logins a borrow left out named to it. A route resolved
 * before the run (`fixed`) is used as it is: its login was borrowed by the
 * step that resolved it, which hands the store over with it. */
function routeWithSkipped(
  route: PiHostOptions["route"],
  skipped: readonly SkippedLogin[],
): PiHostOptions["route"] {
  if (skipped.length === 0 || (route !== undefined && "fixed" in route)) return route;
  return { ...route, skipped: [...(route?.skipped ?? []), ...skipped] };
}

/**
 * What a review's host is built from, over `agentDir`: the runtime's own
 * options and what the agent dir holds (its settings, and its login unless the
 * route handed one over). `env` is the session's env, which names what the
 * run was given; a host built before any session has none.
 *
 * The agent dir's own login is borrowed like any other, and nothing is
 * refused here: no login file is an empty store, and a login that would
 * expire inside `needMs` is left out and named to the host's route
 * (`skipped`), so the refusal a person sees is the route's (`login-too-short`
 * for a session on that provider, or when nothing else is usable). A file
 * that is there and cannot be read throws `AuthUnreadable`.
 */
export function reviewHostOptions(
  options: Pick<
    ReviewSdkOptions,
    | "processEnv"
    | "ownsProcess"
    | "hostPi"
    | "homeDir"
    | "authMarginMs"
    | "fenceDirs"
    | "credentials"
    | "route"
  >,
  o: { agentDir: string; needMs: number; env?: NodeJS.ProcessEnv },
): PiHostOptions {
  const procEnv = options.processEnv ?? process.env;
  const env = o.env ?? {};
  const { credentials, skipped } =
    options.credentials !== undefined
      ? { credentials: options.credentials, skipped: [] }
      : borrowedCredentials({
          srcDir: o.agentDir,
          needMs: o.needMs,
          // The run's agent dir holds a copy: nothing renews it while the run goes.
          owner: false,
          ...(options.authMarginMs !== undefined ? { marginMs: options.authMarginMs } : {}),
        });
  const route = routeWithSkipped(options.route, skipped);
  const ids = toolIdsOf(procEnv);
  const hostPi = options.hostPi === true;
  return {
    agentDir: o.agentDir,
    ownsProcess: !hostPi && options.ownsProcess !== false,
    ...(hostPi ? { hostPi: true } : {}),
    ...(options.homeDir !== undefined ? { homeDir: options.homeDir } : {}),
    // The model's bash and every lens session's, as the tool uid.
    ...(ids !== null && !("refused" in ids) ? { toolUid: ids } : {}),
    // The round's agent dir is a copy: the login it was copied from (the
    // wrapper's /qcr-login, group-readable by this uid) is fenced too.
    fenceDirs: [
      ...loginSourceDirs(procEnv),
      ...credentialPaths(procEnv, env),
      ...(options.fenceDirs ?? []),
    ],
    credentials,
    ...(route !== undefined ? { route } : {}),
    settings: agentDirSettings(o.agentDir),
    // Where pi looks for a provider key: the round's env, which names
    // what the run was given, over this process's, which holds whatever
    // else the person has. No key is handed to the runtime, so a stored
    // login keeps its provider, as in pi itself.
    authEnv: { ...procEnv, ...env },
  };
}

/** A sink that appends each line to `file`, the run's log. A line it cannot
 * write is dropped: a debug line never costs the round. */
export function runLog(file: string): (line: string) => void {
  return (line) => {
    try {
      appendFileSync(file, `${line}\n`);
    } catch {
      // the log is gone: the line goes with it
    }
  };
}

/**
 * The review route's SDK runtime. One host per agent dir, built lazily at the
 * first session; no session, no host, no network and no env change.
 */
export function reviewSdkRuntime(options: ReviewSdkOptions = {}): ReviewSdkRuntime {
  const procEnv = options.processEnv ?? process.env;
  const hosts = new Map<string, Promise<{ rt: Runtime; host: SessionHost }>>();
  /** The runtimes of the hosts that are built, for `stopped`, which cannot wait. */
  const ready = new Set<Runtime>();
  const engine = options.engine;
  const wave = engine?.wave ?? new LensWave();
  // The tools of the host built last: one agent dir per review, so one.
  let lens: EngineLensTools | undefined;

  /** The runner's config with the host's warn sink and the run's log for its
   * debug lines, unless it has a warn sink of its own (the bench's). */
  function withWarn(config: LensRunConfig, logFile: string): LensRunConfig {
    const warn = options.warn;
    if (config.warn) return config;
    const toLog = runLog(logFile);
    return {
      ...config,
      ...(warn ? { warn: (m: string) => warn(`[lens] ${m}`) } : {}),
      ...(config.debug ? {} : { debug: (m: string) => toLog(`[lens] ${m}`) }),
    };
  }

  /** Where a cache warm-up's price goes: the round's session, once it exists,
   * which counts it against its dollar cap. A warm-up is a paid request no lens
   * result reports; before the session exists the line is dropped, and no
   * warm-up runs before a pass of that session asks for one. */
  let charge: ((line: LensLedgerLine) => void) | undefined;
  function withCharge(config: LensRunConfig): LensRunConfig {
    const own = config.onWarmup;
    return {
      ...config,
      onWarmup: (line) => {
        own?.(line);
        charge?.(line);
      },
    };
  }

  /** The runner's config with a LiveEvent log per pass beside the run's main
   * log, unless it has a sink of its own. A log that cannot be started is a
   * debug line in the run's log: it never costs the pass. */
  function withLive(config: LensRunConfig, spec: SessionSpec): LensRunConfig {
    const live = options.live;
    if (live === undefined || config.live !== undefined) return config;
    const toLog = runLog(spec.stderrFile);
    return {
      ...config,
      live: lensLiveSinks(live, { pr: live.pr, session: live.session }, spec.env, (m) =>
        toLog(`[lens] ${m}`),
      ),
    };
  }

  function lensOf(spec: SessionSpec, host: SessionHost): RoundLensTools {
    if (options.lens === undefined)
      throw new Error("the review runtime has no lens tool: pass `engine`, `lens` or `extras`");
    return options.lens(spec, host);
  }

  async function runtimeFor(spec: SessionSpec): Promise<Runtime> {
    const agentDir = spec.env[AGENT_DIR_ENV];
    if (agentDir === undefined || !isAbsolute(agentDir))
      throw new Error(`the review's spec names no absolute ${AGENT_DIR_ENV}: ${String(agentDir)}`);
    let built = hosts.get(agentDir);
    if (built === undefined) {
      built = (async (): Promise<{ rt: Runtime; host: SessionHost }> => {
        // The host the route was resolved on, when there is one; else one is
        // built now, from what the agent dir and the session's env hold.
        const host =
          options.prebuilt?.(agentDir) ??
          (await (options.makeHost ?? PiHost.create)(
            reviewHostOptions(options, {
              agentDir,
              needMs: spec.limits.timeoutMs,
              env: spec.env,
            }),
          ));
        const tools = engine
          ? engineLensTools(
              withCharge(
                withLive(
                  withWarn((engine.config ?? engineLensConfig)(host, spec), spec.stderrFile),
                  spec,
                ),
              ),
              wave,
            )
          : undefined;
        if (tools) lens = tools;
        const rt = sdkRuntime(host, {
          extras:
            options.extras ??
            ((s) =>
              roundSdkExtras({
                lens: tools ?? lensOf(s, host),
                ...(options.warn ? { log: options.warn } : {}),
                debug: runLog(s.stderrFile),
              })(s)),
          ...(options.backstop ? { backstop: options.backstop } : {}),
        });
        ready.add(rt);
        return { rt, host };
      })();
      // A host that failed to build is not kept: the next ask tries again.
      built.catch(() => hosts.delete(agentDir));
      hosts.set(agentDir, built);
    }
    return (await built).rt;
  }

  async function dispose(): Promise<void> {
    const all = [...hosts.values()];
    hosts.clear();
    lens = undefined;
    for (const b of await Promise.allSettled(all))
      if (b.status === "fulfilled") {
        ready.delete(b.value.rt);
        // A host may have something to clear away: the release waits for it.
        await b.value.host.dispose();
      }
  }

  function stopped(): string | null {
    for (const rt of ready) {
      const why = rt.stopped?.() ?? null;
      if (why !== null) return why;
    }
    return null;
  }

  async function open(
    spec: SessionSpec,
    start: (rt: Runtime) => Promise<RuntimeSession>,
  ): Promise<RuntimeSession> {
    // A session on pi runs its tools as the tool uid. One on another engine does not:
    // `namedEngine` (src/engineflag.ts) has refused it before this, unless the shared uid
    // was accepted.
    checkToolUid(procEnv, { what: "the SDK runtime", instead: "", isolated: true });
    const rt = await runtimeFor(spec);
    const session = await start(rt);
    charge = (line) => session.charge?.({ ...line });
    return session;
  }

  const route: EngineRoute | undefined = engine && {
    wave,
    // Built with the host, which the round's session has by the time it launches.
    runner: {
      run: (request) => {
        if (lens === undefined)
          return Promise.reject(new Error("the lens runner is not built: no session was created"));
        return lens.runner.run(request);
      },
    },
    plannedWave: engine.plannedWave,
  };
  return {
    create: (spec) => open(spec, (rt) => rt.create(spec)),
    resume: (file, spec) => open(spec, (rt) => rt.resume(file, spec)),
    dispose,
    stopped,
    ...(route ? { engineLens: route } : {}),
  };
}
