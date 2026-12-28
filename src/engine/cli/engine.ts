// Opening an engine: is the command there, is it new enough, is it signed in and as
// what, which model does it run. The answers become what a verb needs to start: a
// route, the lines a person reads about it, and hosts for its sessions.
//
// No model is called here, so a preview may open an engine. What a run that was killed
// left with the CLI is cleared on the way.
import { existsSync, readdirSync } from "node:fs";
import { basename, dirname, isAbsolute, join } from "node:path";
import { loginSourceDirs } from "@quickchatai/pi-quickreview/src/engine/toolfence.js";
import type {
  EngineName,
  ModelRoute,
  ProviderCredential,
  ProviderInventory,
} from "@quickchatai/pi-quickreview/src/modelroute.js";
import { splitModelSpec } from "@quickchatai/pi-quickreview/src/reviewconfig.js";
import { ADAPTERS } from "./adapters/index.js";
import type { CliAdapter, CliExit, CliLogin, Env, RunOnce } from "./contract.js";
import { cliEnv } from "./env.js";
import { CliHost, type CliHostOptions } from "./host.js";
import {
  commandWith,
  recordLeftovers,
  sweepLeftovers,
  varsOf,
  type ProcessFacts,
} from "./leftovers.js";
import { findCommand } from "./path.js";
import { runOnceIn } from "./process.js";

export interface CliEngine {
  readonly adapter: CliAdapter;
  readonly name: EngineName;
  /** How it is signed in, as the engine line says it. */
  readonly signIn: string;
  /** The login was read as a flat plan. Anything else, unknown included, is false. */
  readonly subscription: boolean;
  readonly route: ModelRoute;
  readonly inventory: readonly ProviderInventory[];
  /** What a preview says of the model and the engine: a line each. */
  readonly modelLines: readonly string[];
  /** Said under them: what the engine cannot do or lets through, and what an earlier run
   * left behind. */
  readonly notes: readonly string[];
  /** How a dollar limit is held, said beside it; undefined for a CLI that tells no
   * cost, which can hold none. */
  capNote(sessionsAtOnce: number): string | undefined;
  /** Where pi's code expects an agent dir: this engine's own, under the state home. */
  readonly agentDir: string;
  host(
    o: Pick<
      CliHostOptions,
      "agentDir" | "scratch" | "keep" | "lensSlots" | "billed" | "onStop" | "onBilled" | "log"
    >,
  ): CliHost;
}

export type OpenedEngine =
  | { ok: true; engine: CliEngine }
  | {
      ok: false;
      code: "no-credential" | "no-model" | "pin-unknown";
      /** Why, and what to do about it. */
      text: string;
      /** What the engine passed before that, for the setup checks. */
      name?: EngineName;
      signIn?: string;
    };

/** What opening and clearing up both start from. */
interface Machine {
  /** The person's environment as they have it, but for the cleaned PATH: read before
   * PI_CODING_AGENT_DIR is set to the engine's own, or a login the person moved there
   * would lose its fence. */
  env: Env;
  /** What `cleanPath` dropped, for the refusal's words. */
  dropped: readonly string[];
  home: string;
  stateHome: string;
  proc: ProcessFacts;
}

const agentDirOf = (stateHome: string, id: string): string => join(stateHome, "engine", id);
const openDirOf = (stateHome: string, id: string): string =>
  join(agentDirOf(stateHome, id), "open");
/** Where the callers make each run's private folder too (`CliHostOptions.scratch`). */
const tmpDirOf = (stateHome: string): string => join(stateHome, "tmp");

const again = "then run this again";

/** The command, found on the cleaned PATH, or why it cannot be used. */
function commandOf(adapter: CliAdapter, o: Machine): { exe: string } | { why: string } {
  const { name, command } = adapter;
  const found = findCommand(command, { path: o.env["PATH"] ?? "", dropped: o.dropped });
  if (found.ok) return { exe: found.exe };
  if (found.dropped === null)
    return {
      why: `${name} is not installed: there is no \`${command}\` on PATH. Install it, ${again}.`,
    };
  return {
    why:
      `${name} was found only at ${found.dropped}, in the code under review or its packages, ` +
      `and nothing is started from there. Install it somewhere else, ${again}.`,
  };
}

function onceWith(adapter: CliAdapter, exe: string, o: Machine): RunOnce {
  const env = cliEnv(o.env, adapter.passEnv(o.env));
  const run = runOnceIn({
    exe,
    argv0: adapter.command,
    scratch: tmpDirOf(o.stateHome),
    env,
  });
  // What a CLI puts into its temporary folder goes with the folder of the call, which has
  // its name only now. Each call reads `env` anew.
  env["TMPDIR"] = run.dir;
  return run;
}

// ---- the version -----------------------------------------------------------------

type Version = readonly [number, number, number];

function versionIn(text: string): Version | null {
  const m = /(\d+)\.(\d+)\.(\d+)/.exec(text);
  return m === null ? null : [Number(m[1]), Number(m[2]), Number(m[3])];
}

const compare = (a: Version, b: Version): number => a[0] - b[0] || a[1] - b[1] || a[2] - b[2];

/** An adapter's `versions`: from one version on, and below another when it says so. */
export function versionRange(range: string): { from: Version; below: Version | null } {
  const m = /^>=(\d+\.\d+\.\d+)(?: <(\d+\.\d+\.\d+))?$/.exec(range);
  const from = m && versionIn(m[1]!);
  if (!from) throw new Error(`not a version range: ${JSON.stringify(range)}`);
  return { from, below: m[2] === undefined ? null : versionIn(m[2]) };
}

/** The version that answered, or why it cannot be used. */
function versionOf(
  adapter: CliAdapter,
  exe: string,
  said: CliExit & { stdout: string },
): { version: string } | { why: string } {
  const { name, command } = adapter;
  const version = said.code === 0 ? versionIn(said.stdout) : null;
  if (version === null) {
    const reason = said.stderr.trim().split("\n").at(-1) || `exit code ${said.code}`;
    return {
      why: `${name} did not answer \`${command} --version\` (${exe}): ${reason}. Set it right, ${again}.`,
    };
  }
  const { from, below } = versionRange(adapter.versions);
  if (compare(version, from) < 0)
    return {
      why: `${name} ${version.join(".")} is too old: reviews need ${from.join(".")} or later. Update it, ${again}.`,
    };
  if (below !== null && compare(version, below) >= 0)
    return {
      why: `${name} ${version.join(".")} is newer than reviews can use: they need a version before ${below.join(".")}. Install one, ${again}.`,
    };
  return { version: version.join(".") };
}

// ---- the route -------------------------------------------------------------------

/** The model's name on a CLI that does not say which one it runs. */
const UNNAMED = "default";

/** The provider an engine's one route is on. Never a provider of pi's, so a spec can
 * be told from one of those. */
const providerOf = (adapter: CliAdapter): string => `${adapter.id}-cli`;

/** The model the person named, without our own provider in front (the preview shows it
 * that way, and people copy what they see), and the level a `:suffix` named. */
function pinOf(
  adapter: CliAdapter,
  pin: string | undefined,
): { model: string | null; thinking: string | null } {
  const { model, thinking } = splitModelSpec((pin ?? "").trim());
  const own = `${providerOf(adapter)}/`;
  return { model: (model.startsWith(own) ? model.slice(own.length) : model) || null, thinking };
}

function credentialOf(subscription: boolean | null, how: string): ProviderCredential {
  return subscription === false
    ? { kind: "api_key", origin: "env-key", label: how, subscription: false }
    : { kind: "oauth", origin: "stored", subscription: subscription === true };
}

type SignedIn = Extract<CliLogin, { in: true | "unknown" }>;

const signInOf = (login: SignedIn): string =>
  login.in === true ? login.how : `whether it is signed in is not known (${login.why})`;

/** What a preview says, in the order a person needs it: the model, the engine and who
 * pays (`modelLines`), then what is different on this engine (`notes`). */
function linesOf(
  adapter: CliAdapter,
  name: EngineName,
  route: ModelRoute,
  login: SignedIn,
): { modelLines: string[]; notes: string[] } {
  const { lacks } = adapter;
  const pinned = route.pick === "pinned";
  const whose = lacks.model === undefined ? " for your account" : "";
  const mayBeBilled = login.in === "unknown" || login.subscription === null;
  return {
    modelLines: [
      pinned
        ? `model: ${route.spec} (named by --model)`
        : `model: ${route.spec} (${name.name}'s default${whose}; --model names another for one run)`,
      `engine: ${name.name} ${name.version}, ${signInOf(login)}` +
        (mayBeBilled && lacks.cost === undefined
          ? ". QuickReview cannot tell whether its use is billed, so the usual dollar stops hold unless --spend-limit or [engine] spend_limit takes them off"
          : ""),
    ],
    notes: [
      ...Object.entries(lacks)
        // Naming a model closes the gap of a CLI that does not say which it runs.
        .filter(([gap]) => !(gap === "model" && pinned))
        .map(([, sentence]) => sentence),
      ...adapter.reaches.map((what) => `${name.name}'s model also reads ${what}`),
    ],
  };
}

// ---- opening it ------------------------------------------------------------------

/** What lies beside the login paths of `a` and holds a login too: a copy of a login file,
 * and the folder of another account. Such a folder is told by the login file in it, since
 * a person's code may stand in one with a name like it. */
function moreLoginsOf(a: CliAdapter, paths: readonly string[]): string[] {
  const files = a.loginFiles ?? [];
  if (files.length === 0) return [];
  return paths.flatMap((path) => {
    const [folder, name] = [dirname(path), basename(path)];
    let beside: string[];
    try {
      beside = readdirSync(folder);
    } catch {
      return [];
    }
    return beside
      .filter(
        (other) =>
          (files.includes(name) && other.startsWith(`${name}.`)) ||
          (other.startsWith(`${name}-`) && files.some((f) => existsSync(join(folder, other, f)))),
      )
      .map((other) => join(folder, other));
  });
}

/** Every login folder there is, the GitHub CLI's too: this fence keeps the reviewer out
 * of all of them, not only out of the one that runs. And the engines' own folder, whose records say what a
 * later run deletes. */
export function loginPathsOf(
  adapters: readonly CliAdapter[],
  o: Pick<Machine, "env" | "home" | "stateHome">,
): string[] {
  return [
    ...new Set([
      ...adapters.flatMap((a) => {
        const paths = a.credentialPaths(o.env, o.home);
        return [...paths, ...moreLoginsOf(a, paths)];
      }),
      join(o.home, ".pi"),
      ...loginSourceDirs({ ...o.env }),
      // A review of a pull request may be reading with this one. `/dev/null` is how a person
      // says "none", and the reviewer's commands write there.
      ...[
        o.env["GH_CONFIG_DIR"] ?? "",
        join(o.env["XDG_CONFIG_HOME"] ?? "", "gh"),
        join(o.home, ".config", "gh"),
      ].filter((path) => isAbsolute(path) && !/^\/dev\/null(?:\/|$)/.test(path)),
      join(o.stateHome, "engine"),
    ]),
  ];
}

/** How long a run that is about to start, or a look at one, clears up behind dead ones
 * before it starts no further call for that, and how long one such call may take. */
export const SWEEP_MS = { all: 15_000, call: 15_000 } as const;

/** Clear what dead runs left with one CLI. Resolves with the lines a person must act
 * on, and never rejects: an old run's rest must not stand in the way of a new one, nor
 * hold anybody up, so its time is bounded (`SWEEP_MS`); the rest stays on record. Without
 * `known`, the command a run is about to start on, that is looked for, and only when
 * there is something to clear. */
async function sweep(adapter: CliAdapter, o: Machine, known?: string): Promise<readonly string[]> {
  const { name } = adapter;
  let exe = known;
  const until = performance.now() + SWEEP_MS.all;
  const swept = sweepLeftovers({
    openDir: openDirOf(o.stateHome, adapter.id),
    tmpDir: tmpDirOf(o.stateHome),
    proc: o.proc,
    late: () => performance.now() >= until,
    async forget(work, recorded) {
      if (adapter.forget === undefined) return null;
      if (exe === undefined) {
        const found = commandOf(adapter, o);
        if ("why" in found)
          return `${name} still keeps a session of an earlier run, and it cannot be cleared: ${found.why}`;
        exe = found.exe;
      }
      // Where that run had it keep its sessions, which this call's shell may not name. Of
      // a record, a file others can write, only the adapter's own names are believed.
      const told = (adapter.keepsIn ?? []).filter((v) => v in recorded);
      const vars = Object.fromEntries(told.map((v) => [v, recorded[v] ?? undefined]));
      const once = onceWith(adapter, exe, { ...o, env: { ...o.env, ...vars } });
      const run: RunOnce = Object.assign(
        (...[args, given]: Parameters<RunOnce>) =>
          once(args, { timeoutMs: SWEEP_MS.call, ...given }),
        { dir: once.dir },
      );
      const left = await adapter.forget(run, work);
      return left === null
        ? null
        : `${name} still keeps a session of an earlier run. To delete it: ${commandWith(vars, o.env, left)}`;
    },
  });
  try {
    return await swept;
  } catch (e) {
    const why = e instanceof Error ? e.message : String(e);
    return [`what an earlier run on ${name} left could not be cleared: ${why}`];
  }
}

/**
 * Open `adapter`'s engine on this machine, or say why it cannot be and what to do
 * about it. A CLI that is not there, too old, or signed out is refused alike: none of
 * them has a login a review could run on.
 */
export async function openEngine(
  o: Machine & {
    adapter: CliAdapter;
    /** Every adapter whose login folder is fenced off; `adapter`'s always is. */
    adapters?: readonly CliAdapter[];
    /** The model the person named with `--model`, as they wrote it. */
    pin?: string;
  },
): Promise<OpenedEngine> {
  const { adapter } = o;
  const { lacks } = adapter;
  const found = commandOf(adapter, o);
  if ("why" in found) return { ok: false, code: "no-credential", text: found.why };
  const run = onceWith(adapter, found.exe, o);
  const answer = versionOf(adapter, found.exe, await run(["--version"]));
  if ("why" in answer) return { ok: false, code: "no-credential", text: answer.why };
  const name: EngineName = { id: adapter.id, name: adapter.name, version: answer.version };

  const pin = pinOf(adapter, o.pin);
  const login = await adapter.login(run, { env: o.env, model: pin.model });
  if (login.in === false)
    return {
      ok: false,
      code: "no-credential",
      text: `${name.name} is not signed in: ${login.how}.`,
      name,
    };
  if (login.in === "model-needed")
    return {
      ok: false,
      code: "no-model",
      text: `${name.name} runs only on a model you name: name one with --model (${login.how}).`,
      name,
    };
  const model = pin.model ?? (lacks.model === undefined ? login.model : UNNAMED);
  if (model === null || (login.model === null && lacks.model === undefined)) {
    const refusal = { ok: false, name, signIn: signInOf(login) } as const;
    // It did not get as far as a model, so the one the person named is not at fault.
    if (login.in === "unknown")
      return {
        ...refusal,
        code: "no-model",
        text: `${name.name} did not say which model it runs: ${login.why}. Open \`${adapter.command}\` in a terminal to see what is wrong with it, ${again}.`,
      };
    return pin.model !== null
      ? {
          ...refusal,
          code: "pin-unknown",
          text: `${name.name} did not take the model ${JSON.stringify(pin.model)}. Name another with --model, or leave it out for the default.`,
        }
      : {
          ...refusal,
          code: "no-model",
          text: `${name.name} did not say which model it runs. Name one with --model.`,
        };
  }

  const left = await sweep(adapter, o, found.exe);
  const flat = login.in === true && login.subscription === true;
  // The id the CLI made of the person's words, where it says one.
  const modelId = login.model ?? model;
  const provider = providerOf(adapter);
  const credential = credentialOf(login.in === true ? login.subscription : null, signInOf(login));
  const route: ModelRoute = {
    provider,
    modelId,
    providerName: name.name,
    spec: `${provider}/${modelId}`,
    thinking: pin.thinking,
    source: pin.model !== null ? "flag" : "only-credential",
    pick: pin.model !== null ? "pinned" : "engine-default",
    piDefaultId: null,
    custom: false,
    movedFrom: null,
    credential,
    // Without a cost told there is nothing a limit could be held by.
    priced: lacks.cost === undefined,
    ask: false,
    alternatives: [],
    notices: [],
  };
  const inventory: readonly ProviderInventory[] = [
    { provider, name: name.name, credential, models: [{ provider, id: modelId }] },
  ];
  const loginPaths = loginPathsOf([adapter, ...(o.adapters ?? ADAPTERS)], o);
  const { modelLines, notes } = linesOf(adapter, name, route, login);
  return {
    ok: true,
    engine: {
      adapter,
      name,
      signIn: signInOf(login),
      subscription: flat,
      route,
      inventory,
      modelLines,
      notes: [...notes, ...left],
      capNote: (sessionsAtOnce) =>
        lacks.cost !== undefined
          ? undefined
          : "each session gets a part of it before it starts and can pass that part by its last reply" +
            (sessionsAtOnce > 1 ? ` (up to ${sessionsAtOnce} at once)` : "") +
            ", and the run can end before all of it is spent",
      agentDir: agentDirOf(o.stateHome, adapter.id),
      host: (given) =>
        new CliHost({
          adapter,
          exe: found.exe,
          route,
          inventory,
          env: o.env,
          home: o.home,
          loginPaths,
          leftovers: recordLeftovers({
            openDir: openDirOf(o.stateHome, adapter.id),
            scratch: given.scratch,
            proc: o.proc,
            vars: varsOf(adapter.keepsIn, o.env),
          }),
          ...given,
        }),
    },
  };
}

/**
 * Clear what a killed run of any engine left, for a verb that opens none. Resolves
 * with the lines a person must act on. Where no engine has run it is two looks for a
 * folder for each adapter.
 */
export async function sweepEngines(
  o: Machine & { adapters?: readonly CliAdapter[] },
): Promise<readonly string[]> {
  const lines: string[] = [];
  for (const adapter of o.adapters ?? ADAPTERS) lines.push(...(await sweep(adapter, o)));
  return [...new Set(lines)];
}
