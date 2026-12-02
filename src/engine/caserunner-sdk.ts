// The scan driver's SDK leaves: the leaf runner on the SDK (scanleaves.ts
// `sdkCaseRunner`, the in-process twin of `piCaseRunner`) over a host this
// module builds per case, on the owner's borrowed login.
//
// WHERE IT RUNS. Only in scancli's detached driver, a disposable one-scan
// process (the scan sandbox or the host process `detachDriver` starts), whose
// host this module builds and owns (`scanSdkCases`). The long-lived companion
// pi never imports it: src/scancli.ts loads it on demand, and tests/
// fences-engine.test.ts pins that no extension's import closure reaches it.
// That keeps the SDK's process-global HTTP dispatcher and a frozen loop out of
// the companion (the companion boundary).
//
// AUTH. Each case builds its own host on a fresh read-only borrow of the
// owner's login (`borrowedCredentials`, the borrow the route was resolved
// over): a token the companion refreshed mid-scan is picked up at the next
// case, and nothing is ever refreshed or written here. No provider is named
// in this file and no table of key variables is read: pi finds a provider's
// key, or a cloud identity, in the driver's env by its own lookup (`authEnv`),
// so a pi home with no login file is an empty in-memory store and nothing
// more. What stops the run, before a case starts, is said by the route:
//   - with the scan's route, only the route's provider counts: its login
//     would not outlive the case, or the stored credential the route was
//     resolved on is gone. A short-lived login of any other provider, and a
//     missing login file under a route on an environment key, refuse nothing;
//   - with no route handed (each case's host then resolves its own), any
//     login that would not outlive the case, no login in the scan sandbox,
//     and a host on which pi finds no credential at all.
// A login file that is there and cannot be read stops the run too.
//
// THE MODEL. A scan has one route (`scanRoute`): resolved from that same
// login source, the choice remembered beside it, pi's saved provider and a
// pin, over a host made for the route alone, the way `qcr review` resolves
// its own. The driver resolves it once, before the run is recorded, and every
// case's host is handed it as fixed (`ScanSdkCasesOptions.route`), so a login
// that changes mid-scan can end a case and never move the scan to another
// model. The same function answers a preview: in this process for a host
// scan, and in the scan image for a sandboxed one (src/scancli.ts), where the
// login is.
import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import {
  AuthError,
  AuthExpiring,
  SCAN_AUTH_SRC_ENV,
  SCAN_CASE_AUTH_BUDGET_MS,
  borrowedCredentials,
  scanAuthExpiring,
  scanAuthMissing,
  scanLoginIsCompanions,
  type BorrowedAuth,
} from "@quickchatai/pi-quickreview/src/engine/auth.js";
import {
  PiHost,
  piSavedProvider,
  type PiHostOptions,
} from "@quickchatai/pi-quickreview/src/engine/pisdk.js";
import { readModelChoice, writeModelChoice } from "@quickchatai/pi-quickreview/src/modelchoice.js";
import {
  refusalText,
  skippedNotice,
  type ModelChoice,
  type ModelRoute,
  type ProviderInventory,
  type RouteInput,
  type RouteResult,
  type SkippedLogin,
} from "@quickchatai/pi-quickreview/src/modelroute.js";
import { providerRows } from "@quickchatai/pi-quickreview/src/plugin/login.js";
import { copyCatalogFiles, routeHost } from "@quickchatai/pi-quickreview/src/reviewhost.js";
import { sdkRuntime } from "@quickchatai/pi-quickreview/src/engine/sdkruntime.js";
import { BUDGET_EXIT_CODE } from "@quickchatai/pi-quickreview/src/engine/budget.js";
import type { CaseRunner } from "@quickchatai/pi-quickreview/src/scan/scanports.js";
import {
  LEAF_TURN_TIMEOUT_MS,
  sdkCaseRunner as sdkCaseRunnerOver,
  type SdkCaseRunnerOptions,
} from "@quickchatai/pi-quickreview/src/scan/scanleaves.js";

export {
  LEAF_TURN_TIMEOUT_MS,
  caseSessionDir,
  type LeafExtras,
  type SdkCaseRunnerOptions,
} from "@quickchatai/pi-quickreview/src/scan/scanleaves.js";

/** `sdkCaseRunner` (scanleaves.ts) in this process: the leaf env filtered
 * from this process's env and a read's `~` taken as this process's home,
 * unless told otherwise. */
export function sdkCaseRunner(
  opts: Omit<SdkCaseRunnerOptions, "env" | "home"> & { env?: NodeJS.ProcessEnv; home?: string },
): CaseRunner {
  return sdkCaseRunnerOver({ ...opts, env: opts.env ?? process.env, home: opts.home ?? homedir() });
}

// ---- the scan driver's host ----------------------------------------------------

export interface ScanSdkCasesOptions {
  agentsDir: string;
  cwd: string;
  transcriptDir?: string;
  /** The driver's env: names the login source (`QCR_SCAN_AUTH_SRC`, else
   * `PI_CODING_AGENT_DIR`, else the home's pi agent dir) and feeds the leaf env. */
  env: NodeJS.ProcessEnv;
  /** Where pi looks for a provider's key, when that is more than `env`: the
   * driver's env under the model env of the install's secrets dir
   * (src/modelenv.ts). It reaches pi's credential lookup alone: the leaf env
   * is still filtered from `env`. Omitted: `env`. */
  authEnv?: NodeJS.ProcessEnv;
  /** A private, absolute directory for the host's own files (models list). Never
   * the operator's pi home. */
  agentDir: string;
  /** Hears an expired or missing login, so the run can stop with the fix. */
  onExpired: (reason: string) => void;
  /** The scan's route, once the driver resolved it (`scanRoute`): every
   * case's host is handed it, and a case's login is checked for its provider
   * alone. Asked per case. Omitted, or answering nothing: each case's host
   * resolves its own, from the login it is given. */
  route?: () => ModelRoute | undefined;
  /** The host a case runs on, built from what the case hands every host.
   * Omitted: a PiHost over the same options that owns this process (the
   * driver's) and installs pi's HTTP dispatcher. */
  makeHost?: (o: CaseHostOptions) => Promise<PiHost>;
}

/** What a case hands its host, whoever builds it. */
export interface CaseHostOptions {
  agentDir: string;
  credentials: BorrowedAuth["credentials"];
  /** Where pi looks for a provider's key: the driver's env. */
  authEnv: NodeJS.ProcessEnv;
  /** The scan's route as the host takes it; absent when the scan has none. */
  route?: NonNullable<PiHostOptions["route"]>;
}

/**
 * The scan's route as a case's host takes it: fixed, so the host resolves
 * nothing of its own. A custom id (one pi's catalog does not hold) is handed
 * over as a pin instead: the host then makes pi's own model object for the
 * id, on the same catalog the route was resolved over. `skipped` is the
 * logins the case's borrow left out as too short: a lens pinned to one of
 * their providers is refused as such, never moved to another provider.
 */
export function caseHostRoute(
  route: ModelRoute,
  skipped: readonly SkippedLogin[] = [],
): NonNullable<PiHostOptions["route"]> {
  const left = skipped.length > 0 ? { skipped } : {};
  return route.custom
    ? { pin: { text: route.spec, from: "flag" }, ...left }
    : { fixed: route, ...left };
}

/** Where the borrowed login is read from: the scan container's read-only mount
 * of the companion's agent dir, else the process's own pi agent dir. */
export function scanAuthSource(env: NodeJS.ProcessEnv): string {
  return (
    env[SCAN_AUTH_SRC_ENV]?.trim() ||
    env["PI_CODING_AGENT_DIR"]?.trim() ||
    join(env["HOME"]?.trim() || homedir(), ".pi", "agent")
  );
}

/** How long a login must last for one case. In the scan container the
 * driver's login wrapper ends a case at the case budget; on the host nothing
 * does, so the login must cover the turn's whole wall clock. */
export function scanAuthWindowMs(env: NodeJS.ProcessEnv): number {
  return env[SCAN_AUTH_SRC_ENV]?.trim() ? SCAN_CASE_AUTH_BUDGET_MS : LEAF_TURN_TIMEOUT_MS;
}

// ---- the scan's route ------------------------------------------------------------

/** What `scanRoute` answers: plain data, so the scan image can print it and
 * the host can read it back. No value of any credential is in it. */
export interface ScanRouteAnswer {
  /** The route, or why there is none, under pi's display names. */
  result: RouteResult;
  /** Why there is no route, in words that name the fix. Absent with a route. */
  refusal?: string;
}

export interface ScanRouteOptions {
  /** The driver's env: names the login source (`scanAuthSource`) and is where
   * pi looks for a provider's key. */
  env: NodeJS.ProcessEnv;
  /** Where pi looks for a provider's key, when that is more than `env` (the
   * model env of the install's secrets dir over it). Omitted: `env`. */
  authEnv?: NodeJS.ProcessEnv;
  /** Where the route host's private agent dir is made and removed again. */
  tmpDir: string;
  /** `--model`, else the config's `[models] model` when it names a model. */
  pin?: RouteInput["pin"];
  /** The config that holds the pin, for a refusal that names it. */
  configPath?: string | null;
  /** Ask the person which provider runs the scan: the question and one row
   * per provider, the first being the one the order takes. Resolves the row's
   * index, or null when they gave no answer. Omitted or null: nobody to ask. */
  choose?: ((question: string, rows: readonly string[]) => Promise<number | null>) | null;
  /** Where a note about the choice is said. */
  say?: (line: string) => void;
  /** Runs once on each host's new model runtime: a test registers its provider here. */
  configureModels?: PiHostOptions["configureModels"];
  now?: () => number;
}

/**
 * Why a scan has no route and what to do about it. The route's own words
 * (modelroute.ts `refusalText`) speak of a review; a scan says scan, and
 * names its own way into pi. In the scan sandbox the login is the
 * companion's, which only the companion's pi signs in and renews: a missing
 * or short login says so, in the words a refused case uses.
 */
export function scanRefusalWords(
  refusal: Extract<RouteResult, { ok: false }>["refusal"],
  o: {
    /** The agent dir the login was looked for in. */
    src: string;
    needMs: number;
    /** The login is the companion's, mounted read-only
     * (`scanLoginIsCompanions`); a scan sandbox over another login (the
     * release wrapper's) speaks as a host scan does. */
    sandboxed: boolean;
    configPath?: string | null;
    nameOf?: (provider: string) => string;
    now?: () => number;
  },
): string {
  if (o.sandboxed && refusal.code === "no-credential")
    return scanAuthMissing(join(o.src, "auth.json"));
  if (o.sandboxed && refusal.code === "login-too-short" && refusal.logins[0] !== undefined)
    return scanAuthExpiring({
      provider: refusal.logins[0].name,
      expiresAt: refusal.logins[0].expiresAt,
      needMs: o.needMs,
    });
  const words = refusalText(refusal, "app", {
    agentDir: o.src,
    needMs: o.needMs,
    ...(o.configPath !== undefined ? { configPath: o.configPath } : {}),
    ...(o.nameOf ? { nameOf: o.nameOf } : {}),
    ...(o.now ? { now: o.now } : {}),
  })
    .replaceAll("Run the review inside pi (/qcr-review)", "Run the scan inside pi (/qcr-scan)")
    .replaceAll("this review", "this scan")
    .replaceAll("the review's", "the scan's");
  return o.sandboxed
    ? `${words} The scan sandbox reads the companion's login: \`qcr scan login\` signs it in.`
    : words;
}

/**
 * Why a case of a scan on `route` cannot start: the route was resolved on a
 * credential pi had stored, and the login source no longer holds one for that
 * provider. Nothing moves the scan to another model, so the run stops.
 */
export function scanLoginGone(
  route: Pick<ModelRoute, "providerName">,
  o: { src: string; sandboxed: boolean },
): string {
  return (
    `this scan runs on the ${route.providerName} credential ${o.sandboxed ? "the companion's pi" : "pi"} ` +
    `held when it started, and ${join(o.src, "auth.json")} no longer holds one — ` +
    `run \`${o.sandboxed ? "qcr scan login" : "qcr login"}\`, then start the scan again`
  );
}

/**
 * The model a scan over `env`'s login runs on, or why there is none. Nothing
 * is started and nothing is sent: a host is made over a private agent dir
 * (the login's catalog copied in), asked for its route, and removed.
 *
 * The login is borrowed for one case's window, since each case reads it
 * again: a login shorter than that is left out before the route is chosen,
 * as nothing here renews it. With `choose`, two providers that tie are asked
 * about once, and the answer is remembered beside the login.
 *
 * Throws when the login file is there and cannot be read: an unknown store is
 * never taken for an empty one.
 */
export async function scanRoute(o: ScanRouteOptions): Promise<ScanRouteAnswer> {
  const src = scanAuthSource(o.env);
  const needMs = scanAuthWindowMs(o.env);
  const remembered = readModelChoice(src);
  if (remembered.notice !== undefined) o.say?.(`note: ${remembered.notice}`);
  const borrowed = borrowedCredentials({
    srcDir: src,
    needMs,
    // Nothing renews the login for a scan: its owner is the pi that wrote it.
    owner: false,
    ...(o.now ? { now: o.now } : {}),
  });
  const saved = piSavedProvider(src);
  const resolve = async (
    choice: ModelChoice | undefined,
  ): Promise<{
    result: RouteResult;
    nameOf: (provider: string) => string;
    /** What pi offers, for what a row of the question says of a price. */
    inventory: readonly ProviderInventory[];
  }> => {
    const made = await routeHost({
      srcAgentDir: src,
      tmpDir: o.tmpDir,
      credentials: borrowed.credentials,
      authEnv: o.authEnv ?? o.env,
      route: {
        skipped: borrowed.skipped,
        ...(o.pin ? { pin: o.pin } : {}),
        ...(choice ? { choice } : {}),
        ...(saved !== undefined
          ? { piProvider: { provider: saved, from: "pi-settings" as const } }
          : {}),
      },
      ...(o.configureModels ? { configureModels: o.configureModels } : {}),
    });
    try {
      const result = await made.host.route();
      const names = new Map(made.host.modelRuntime.getProviders().map((p) => [p.id, p.name]));
      return {
        result,
        nameOf: (provider) => names.get(provider) ?? provider,
        inventory: await made.host.inventory(),
      };
    } finally {
      made.dispose();
    }
  };

  let got = await resolve(remembered.choice);
  // Two providers tie and a person is here: ask once, remember the answer,
  // and resolve again with it.
  if (got.result.ok && got.result.route.ask && o.choose) {
    const options = [got.result.route, ...got.result.route.alternatives];
    const picked = await o.choose(
      "pi can run this scan on more than one provider:",
      providerRows(got.result.route, got.inventory),
    );
    const answer = picked === null ? undefined : options[picked];
    if (answer !== undefined) {
      const written = writeModelChoice(src, { provider: answer.provider, model: null, via: "ask" });
      // A choice that cannot be kept still holds for this plan.
      o.say?.(
        written.ok
          ? `Remembered: ${answer.providerName}. qcr model use <provider> changes it.`
          : written.error,
      );
      got = await resolve({
        provider: answer.provider,
        model: null,
        via: "ask",
        no_estimate_ok: remembered.noEstimateOk,
      });
    }
  }

  // The borrow reads a login file and knows no provider's name: pi's go in.
  const rename = (l: SkippedLogin): SkippedLogin => ({ ...l, name: got.nameOf(l.provider) });
  const { result } = got;
  if (!result.ok) {
    const refusal =
      result.refusal.code === "login-too-short"
        ? { ...result.refusal, logins: result.refusal.logins.map(rename) }
        : result.refusal;
    return {
      result: { ok: false, refusal },
      refusal: scanRefusalWords(refusal, {
        src,
        needMs,
        sandboxed: scanLoginIsCompanions(o.env),
        configPath: o.configPath ?? null,
        nameOf: got.nameOf,
        ...(o.now ? { now: o.now } : {}),
      }),
    };
  }
  const said = new Map(borrowed.skipped.map((l) => [skippedNotice(l), skippedNotice(rename(l))]));
  return {
    result: {
      ok: true,
      route: { ...result.route, notices: result.route.notices.map((n) => said.get(n) ?? n) },
    },
  };
}

/**
 * The scan driver's SDK leaf runner: `sdkCaseRunner` over a host per case, each
 * on a fresh borrow of the login (the header's AUTH rules). A case that may
 * not start stops the run through `onExpired`, and is refused having spent
 * nothing.
 */
export function scanSdkCases(o: ScanSdkCasesOptions): CaseRunner {
  if (!isAbsolute(o.agentDir))
    throw new Error(`the SDK host's agentDir must be absolute: ${o.agentDir}`);
  return sdkCaseRunner({
    agentsDir: o.agentsDir,
    home: homedir(),
    cwd: o.cwd,
    ...(o.transcriptDir !== undefined ? { transcriptDir: o.transcriptDir } : {}),
    env: o.env,
    runtime: async (extras) => {
      const src = scanAuthSource(o.env);
      // A login mounted read-only (a scan sandbox's), and whether it is the
      // companion's: the first decides what a case may start on, the second
      // only whose login the refusals speak of.
      const mounted = Boolean(o.env[SCAN_AUTH_SRC_ENV]?.trim());
      const sandboxed = scanLoginIsCompanions(o.env);
      const needMs = scanAuthWindowMs(o.env);
      // The scan's one route, when its driver resolved one.
      const route = o.route?.();
      /** Stop the run: this case may not start, and no later one could. */
      const stop = (reason: string, code: "missing" | "expiring"): never => {
        o.onExpired(reason);
        throw new AuthExpiring(reason, { code });
      };
      let borrowed: BorrowedAuth;
      try {
        // Nothing renews the login for a scan: its owner is the pi that wrote it.
        borrowed = borrowedCredentials({ srcDir: src, needMs, owner: false });
      } catch (err) {
        // A login file that is there and cannot be read: no case can run.
        if (err instanceof AuthError) o.onExpired(err.message);
        throw err;
      }
      // The logins this case must outlive: the route's provider's alone, and
      // only when the route leans on the stored login (a route on an
      // environment key runs whatever became of the login beside it); with no
      // route the case's host may resolve any of them.
      const short = borrowed.skipped
        .filter(
          (l) =>
            route === undefined ||
            (route.credential.origin === "stored" && l.provider === route.provider),
        )
        .map((l) => (route !== undefined ? { ...l, name: route.providerName } : l))
        .sort((a, b) => a.expiresAt - b.expiresAt);
      if (short.length > 0)
        stop(
          scanRefusalWords({ code: "login-too-short", logins: short }, { src, needMs, sandboxed }),
          "expiring",
        );
      if (route !== undefined) {
        // A route on a credential pi had stored needs it still there. One on an
        // environment key, or on anything else pi found outside the login
        // file, needs no login file at all.
        if (route.credential.origin === "stored" && borrowed.summary[route.provider] === undefined)
          stop(scanLoginGone(route, { src, sandboxed }), "missing");
      } else if (mounted && Object.keys(borrowed.summary).length === 0) {
        stop(scanRefusalWords({ code: "no-credential" }, { src, needMs, sandboxed }), "missing");
      }
      mkdirSync(o.agentDir, { recursive: true, mode: 0o700 });
      // pi's catalog lives next to the login (the person's own providers, and
      // the models pi learned since its build): the host reads its own copy,
      // the same one the route was resolved over.
      copyCatalogFiles(src, o.agentDir);
      // One set of options for whoever builds the host: the driver's own and
      // a test's stand-in are handed the same login, env and route.
      const hostOptions: CaseHostOptions = {
        agentDir: o.agentDir,
        credentials: borrowed.credentials,
        authEnv: o.authEnv ?? o.env,
        ...(route !== undefined ? { route: caseHostRoute(route, borrowed.skipped) } : {}),
      };
      const host = await (o.makeHost
        ? o.makeHost(hostOptions)
        : PiHost.create({ ...hostOptions, ownsProcess: true, homeDir: homedir() }));
      // With no route the host resolves its own: one on which pi finds no
      // credential anywhere (no login, no key, no identity in the env) can
      // run no case.
      if (route === undefined && (await host.inventory()).length === 0) {
        host.dispose();
        stop(scanRefusalWords({ code: "no-credential" }, { src, needMs, sandboxed }), "missing");
      }
      // The case driver owns its process: a turn its abort and dispose did not
      // end exits it (packages/pi-plugin/src/engine/budget.ts).
      return sdkRuntime(host, { extras, backstop: () => process.exit(BUDGET_EXIT_CODE) });
    },
  });
}
