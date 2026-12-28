// The two flags that say what a review, a scan or a setup check runs on:
// `--engine` (whose sessions do the reading) and `--spend-limit` (does the run
// stop at a price). Here is how they are read off a command line, where an
// engine is refused, whether a run has a dollar limit, and in which order a
// process gets ready for an engine.
//
// No engine named means pi, and no process is made ready for that: its PATH and
// pi's folder stay as they are, and nothing is opened or started. Whether a run has
// a dollar limit is asked for one on pi too.
//
// This module names no engine and loads none. The verbs that run one
// (src/reviewcli.ts, src/scancli.ts, src/setupcli.ts) hand in the engines they
// know and the functions that open them, so the registry of detached reviews,
// which reads the same flags, never loads an engine.
import { existsSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { ENGINE_CONTRACT } from "@quickchatai/pi-quickreview/src/contract.js";
import { TOOL_UID_ENVS } from "@quickchatai/pi-quickreview/src/engine/tooluid.js";
import type { SpendLimit } from "@quickchatai/pi-quickreview/src/reviewconfig.js";

/** The engine a run has when none is named. Nothing keeps it as a value: an
 * absent engine is this one, and only its name is said. */
export const PI = "pi";

type Env = Readonly<Record<string, string | undefined>>;

export interface EngineFlags {
  /** The engine named with `--engine`. Absent: pi, and also when pi was named. */
  engine?: string;
  /** `--spend-limit`, over `[engine] spend_limit`. */
  spendLimit?: "on" | "none";
}

/**
 * Read the flag at `rest[i]` with its value into `into`; false when neither
 * flag is there. A missing or unknown value, or a flag given twice with two
 * values, throws an Error that says so (the caller adds its usage line). `into`
 * keeps pi by its name, so two engines are refused whichever comes first;
 * `engineFlagsOf` then takes it out. An engine's name is not looked up here:
 * `engineRefused` knows the engines.
 */
export function readEngineFlag(rest: readonly string[], i: number, into: EngineFlags): boolean {
  const flag = rest[i];
  if (flag !== "--engine" && flag !== "--spend-limit") return false;
  const v = rest[i + 1];
  if (v === undefined || v.startsWith("-") || v.trim() === "")
    throw new Error(`${flag} needs a value`);
  if (flag === "--engine") {
    if (into.engine !== undefined && into.engine !== v) throw new Error("--engine given twice");
    into.engine = v;
    return true;
  }
  if (v !== "on" && v !== "none") throw new Error("--spend-limit is on or none");
  if (into.spendLimit !== undefined && into.spendLimit !== v)
    throw new Error("--spend-limit given twice");
  into.spendLimit = v;
  return true;
}

/** What was read, as the rest of the code takes it: pi is no engine named. */
export function engineFlagsOf(read: EngineFlags): EngineFlags {
  return {
    ...(read.engine !== undefined && read.engine !== PI ? { engine: read.engine } : {}),
    ...(read.spendLimit !== undefined ? { spendLimit: read.spendLimit } : {}),
  };
}

/** Both flags taken off any subcommand's arguments, as `--sandbox` is. */
export function takeEngineFlags(rest: readonly string[]): { rest: string[]; flags: EngineFlags } {
  const read: EngineFlags = {};
  const out: string[] = [];
  for (let i = 0; i < rest.length; i++) {
    if (readEngineFlag(rest, i, read)) i++;
    else out.push(rest[i]!);
  }
  return { rest: out, flags: engineFlagsOf(read) };
}

/** The flags as arguments again: for the process that carries a run on, and
 * for a line a person is told to type. Nothing for a run on pi with none. */
export const engineArgv = (f: EngineFlags): string[] => [
  ...(f.engine !== undefined ? ["--engine", f.engine] : []),
  ...(f.spendLimit !== undefined ? ["--spend-limit", f.spendLimit] : []),
];

/** Who a run is for, as the review names it (`ReviewRoute`, the core's reviewapi.ts,
 * which this module stays clear of: it leads to pi's SDK). */
export type RunRoute = "laptop" | "action";

/** The route a process runs on: the Action sets QCR_ROUTE=action (or runs under
 * GITHUB_ACTIONS), anything else is a person at a terminal. */
export function routeFromEnv(env: Env): RunRoute {
  return env["QCR_ROUTE"] === "action" || env["GITHUB_ACTIONS"] === "true" ? "action" : "laptop";
}

/** Why an engine cannot run here, in one sentence, or null. Asked before
 * anything else is done for the engine. */
export function engineRefused(o: {
  engine: string;
  /** The ids of the engines there are, beside pi. */
  known: readonly string[];
  /** The host plugin's contract (`qcr --schema N`), when one was named. */
  contract?: number;
  /** How this qcr was installed (src/installkind.ts). */
  installKind: string;
  route: RunRoute;
  platform: NodeJS.Platform;
  debugPi?: boolean;
  /** `--sandbox` as given on this call. */
  sandbox?: "host" | "docker";
  /** The environment asks that the model's commands run as a uid of their own. */
  toolUid?: boolean;
}): string | null {
  const flag = `--engine ${o.engine}`;
  if (!o.known.includes(o.engine))
    return `${flag}: there is no such engine. This qcr has ${[PI, ...o.known].join(" and ")}`;
  if (o.debugPi)
    return `${flag} does not go with --debug-pi: a debug round runs inside pi's own screen`;
  if (o.sandbox === "docker")
    return `${flag} does not go with --sandbox docker: the scan sandbox holds pi and pi's login only. Leave --sandbox out, and the scan runs on this machine`;
  if (o.installKind === "image")
    return `${flag} does not run in the release image, which holds pi only: use qcr from npm, on the machine where you are signed in`;
  if (o.route === "action")
    return `${flag} does not run in the GitHub Action (QCR_ROUTE=action or GITHUB_ACTIONS=true): reviews there run on pi`;
  if (o.platform === "win32")
    return `${flag} does not run on Windows: it was never tried there. Use WSL, or leave --engine out`;
  if (o.toolUid)
    return `${flag} runs the model's commands as your own user, and QCR_TOOL_UID asks for another: leave --engine out, or set QCR_ALLOW_SHARED_TOOL_UID=1 to accept it`;
  if (o.contract !== undefined && o.contract < ENGINE_CONTRACT)
    return `${flag} needs contract ${ENGINE_CONTRACT}, and this call named contract ${o.contract}: update the plugin with \`qcr plugin update\``;
  return null;
}

/**
 * Is there a dollar limit, and does a plan that starts to bill stop the run.
 *
 *   --limit                holds, whatever the config or `auto` say
 *   --spend-limit          then decides, over the config
 *   [engine] spend_limit   `on` and `none` are the person's word; `auto` keeps
 *                          today's stops, except on an engine whose login was
 *                          read as a flat plan, where dollars are list prices
 *
 * `billed` is what happens when a plan's login begins to cost money in the
 * middle of a run: "stop" only where nobody chose to go without a limit and
 * none is there to hold it.
 */
export function spendLimitFor(o: {
  flag?: "on" | "none";
  setting: SpendLimit;
  /** `--limit` was given for this run. */
  limitNamed: boolean;
  /** The engine, when the run is not on pi. `hasCost`: it tells what a session
   * cost, without which no limit can be held. */
  engine?: { subscription: boolean; hasCost: boolean };
}): { none: boolean; billed: "stop" | "go" } | { refused: string } {
  if (o.limitNamed && o.flag === "none")
    return { refused: "--limit and --spend-limit none contradict each other: give one of them" };
  if (o.engine !== undefined && !o.engine.hasCost) {
    const asked = o.limitNamed
      ? "--limit"
      : o.flag === "on"
        ? "--spend-limit on"
        : o.flag === undefined && o.setting === "on"
          ? '[engine] spend_limit = "on"'
          : null;
    if (asked !== null)
      return {
        refused: `${asked} cannot be held on this engine: it does not say what a session cost. The time limits hold; --spend-limit none runs without a dollar limit`,
      };
    const chosen = o.flag === "none" || o.setting === "none";
    return { none: true, billed: chosen ? "go" : "stop" };
  }
  if (o.limitNamed) return { none: false, billed: "go" };
  const said = o.flag ?? o.setting;
  if (said === "none") return { none: true, billed: "go" };
  if (said === "auto" && o.engine?.subscription === true) return { none: true, billed: "stop" };
  return { none: false, billed: "go" };
}

// ---- a process that runs an engine ------------------------------------------------

/** Said once by a run on an engine when the config pins models: they name pi's, so
 * none of them is this engine's. */
export const pinsLeftOut = (n: number, what: "review" | "scan"): string =>
  `${n} model${n === 1 ? "" : "s"} pinned in the config ${n === 1 ? "is" : "are"} left out: ` +
  `a pin names one of pi's models, and this ${what} does not run on pi`;

/** Where pi's code looks for its folder. */
const AGENT_DIR_ENV = "PI_CODING_AGENT_DIR";

/** This process, as the engine's record of what it still has to clean up names
 * it (src/reviewdetach.ts `processStart`, `processAlive`). */
export interface OwnProcess {
  readonly pid: number;
  readonly start: string | null;
  alive(pid: number, start?: string): boolean;
}

/** What a verb hands over of src/engine/cli/: the engines there are, and how one
 * is opened. A verb loads it only when an engine was named. */
export interface EngineModules<Adapter extends { readonly id: string }, Opened> {
  readonly ADAPTERS: readonly Adapter[];
  cleanPath(o: { path: string; cwd: string; roots: readonly string[] }): {
    path: string;
    dropped: readonly string[];
  };
  openEngine(o: {
    adapter: Adapter;
    env: Env;
    dropped: readonly string[];
    home: string;
    stateHome: string;
    proc: OwnProcess;
    pin?: string;
  }): Promise<Opened>;
}

/** The engine a call named, with this process ready for it. */
export interface EngineHere<Adapter, Opened> {
  readonly adapter: Adapter;
  /** The engine's own folder under the state home, where pi's code expects its
   * agent dir. */
  readonly agentDir: string;
  /** Open it: once per process, at the first need. `pin` is the model the person
   * named; a later call gets the first one's answer. */
  open(pin?: string): Promise<Opened>;
  /** PATH as it was, for a process that gets ready by itself (it then says where
   * the command was found). Undefined: none was set. */
  readonly ownPath: string | undefined;
}

/** The checkout `dir` stands in, as spelled and as resolved; none when it is in
 * no checkout. A link to a folder of one is looked at from both its ends, since git
 * follows it. Git is not asked: which program answers to its name is what the folders
 * found here decide. */
export function checkoutAbove(dir: string): string[] {
  const real = (d: string): string => {
    try {
      return realpathSync(d);
    } catch {
      return d;
    }
  };
  const above = (from: string): string[] => {
    for (let d = from; ; d = dirname(d)) {
      if (existsSync(join(d, ".git"))) return [d, real(d)];
      if (dirname(d) === d) return [];
    }
  };
  const spelled = resolve(dir);
  return [...new Set([spelled, real(spelled)].flatMap(above))];
}

/**
 * The engine a call named: refused with a reason, or this process made ready for
 * it, in the one order that is safe:
 *
 *   1. nothing at all happens for an engine that cannot run here;
 *   2. at once, before the verb starts its first program (its own `git` is one),
 *      PATH loses what the reviewed code could supply, for this process and all
 *      it starts;
 *   3. at the first need, once, the engine is opened with the environment as the
 *      person has it: a pi login they moved is read there, and kept from the
 *      reviewer;
 *   4. only then does the process's own pi folder become the engine's, so a
 *      person without pi is left with none in their home.
 */
export async function namedEngine<Adapter extends { readonly id: string }, Opened>(
  o: Omit<Parameters<typeof engineRefused>[0], "known" | "route" | "platform" | "toolUid"> & {
    load: () => Promise<EngineModules<Adapter, Opened>>;
    /** The process's own environment. It is changed as said above. */
    env: Record<string, string | undefined>;
    platform?: NodeJS.Platform;
    /** Where the person's call stands: for a process it started elsewhere, not that one's
     * own folder. */
    cwd: string;
    /** Folders of the code under review, beside the one the call stands in. */
    reviewed?: readonly string[];
    home: string;
    stateHome: string;
    /** Asked when the engine is opened: on some systems a program is run for it. */
    proc: () => OwnProcess;
  },
): Promise<{ ok: true; here: EngineHere<Adapter, Opened> } | { ok: false; why: string }> {
  const { env } = o;
  const modules = await o.load();
  const known = modules.ADAPTERS.map((a) => a.id);
  const why = engineRefused({
    ...o,
    known,
    route: routeFromEnv(env),
    platform: o.platform ?? process.platform,
    toolUid: env["QCR_ALLOW_SHARED_TOOL_UID"] !== "1" && TOOL_UID_ENVS.some((name) => env[name]),
  });
  const adapter = modules.ADAPTERS.find((a) => a.id === o.engine);
  if (why !== null || adapter === undefined)
    return { ok: false, why: why ?? `--engine ${o.engine}: there is no such engine` };
  const ownPath = env["PATH"];
  const { path, dropped } = modules.cleanPath({
    path: ownPath ?? "",
    cwd: o.cwd,
    roots: [o.cwd, ...(o.reviewed ?? [])].flatMap(checkoutAbove),
  });
  // An empty PATH means the working folder, which is the code under review; none
  // at all means the system's own folders.
  if (path === "") delete env["PATH"];
  else env["PATH"] = path;
  const agentDir = join(o.stateHome, "engine", adapter.id);
  let opened: Promise<Opened> | undefined;
  return {
    ok: true,
    here: {
      adapter,
      agentDir,
      ownPath,
      open: (pin) =>
        (opened ??= modules
          .openEngine({
            adapter,
            env: { ...env },
            dropped,
            home: o.home,
            stateHome: o.stateHome,
            proc: o.proc(),
            ...(pin !== undefined ? { pin } : {}),
          })
          .finally(() => {
            env[AGENT_DIR_ENV] = agentDir;
          })),
    },
  };
}
