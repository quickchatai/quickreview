// `qcr setup check` and `qcr setup profile`: a person's machine and repository
// made ready for reviews, for whoever asks without a pi session around: a host
// plugin's setup skill, a script, a person at a terminal. Plain pi has the same
// in `/qcr-setup`.
//
//   check [--engine NAME]   is everything there that a review here needs, one
//                           line for each thing and the fix for what is missing.
//                           It makes no paid call. With an engine named it clears
//                           what a killed run left there, and changes nothing else.
//                           `--model` names the model to ask that engine for
//   profile                 the brief that sets this repository's profile up: a
//                           survey, its review history and an interview, which end
//                           in `.qcr/`. It is written for the coding agent the
//                           person talks to; printing it starts nothing
//
// Both answer for a person, or with `--json` in the setup family's own schema
// (schemas/setup-result.v1.json). A bare `qcr setup`, `validate` and `commit` are
// the app's (src/cli.ts) and need its state store; these two never load it
// (src/qcrbin.ts). The release image has them too, through src/cli.ts, for pi alone.
//
// The checks. The steps are the setup checklist's (packages/pi-plugin/src/
// setupchecklist.ts), only detected. With no engine named they ask about pi, and
// the model comes from what `qcr model` answers (src/modelcli.ts), so the two never
// disagree. With an engine named, its own steps ask about it
// (src/engine/cli/checks.ts). No step puts an account's details in its words, and
// nothing else of an answer is printed.
//
// Exit codes: 0 everything a review needs is there (or the brief was printed),
// 1 something is missing, 2 usage, an engine that cannot run here included.
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { assetRoot } from "@quickchatai/pi-quickreview/src/assetroot.js";
import {
  ENGINES_THERE,
  SETUP_SCHEMA_VERSION,
  withSchemaVersion,
} from "@quickchatai/pi-quickreview/src/contract.js";
import { credentialWords, routeWhy } from "@quickchatai/pi-quickreview/src/modelroute.js";
import { nodeRunner } from "@quickchatai/pi-quickreview/src/plugin/runner.js";
import type { PluginHost } from "@quickchatai/pi-quickreview/src/plugin/session.js";
import {
  PLUGIN_SETUP_STEPS,
  pluginSetupSteps,
  profileSetupBrief,
} from "@quickchatai/pi-quickreview/src/plugin/setup.js";
import { REPO_PROFILE_DIR } from "@quickchatai/pi-quickreview/src/profileoverrides.js";
import type { Detection, SetupStep } from "@quickchatai/pi-quickreview/src/setupchecklist.js";
import { sandboxRoot } from "./config.js";
import { checkoutAbove, namedEngine, PI, takeEngineFlags } from "./engineflag.js";
import { stateHome } from "./homes.js";
import { detectInstall } from "./installkind.js";
import { runModelCli, type ModelCliJson } from "./modelcli.js";
import { piAgentDir } from "./piagentdir.js";
import { ownProcess } from "./reviewdetach.js";
import { requestedContract } from "./schemaflag.js";

export const SETUP_CHECK_USAGE =
  "usage: qcr setup check [--engine NAME [--model MODEL]] [--json] | qcr setup profile [--json]\n" +
  `(engines: ${ENGINES_THERE}; --model is one of that engine's own)`;

/** One thing a review here needs, as it was found. */
export interface SetupCheck {
  id: string;
  title: string;
  ok: boolean;
  /** A review works without it. */
  optional: boolean;
  /** What was found, or what is missing and how to fix it. */
  detail: string;
}

/** The part of a checklist step a check reads. */
type CheckStep = Pick<SetupStep, "id" | "title" | "order" | "optional" | "detect">;

/** Detect every step, in its order. One that throws is a failed check that says
 * why, never the end of the others. */
export async function runChecks(steps: readonly CheckStep[]): Promise<SetupCheck[]> {
  const checks: SetupCheck[] = [];
  for (const step of [...steps].sort((a, b) => a.order - b.order)) {
    let found: Detection;
    try {
      found = (await step.detect?.({
        adapters: { clock: () => new Date() },
        input: {},
        choices: {},
        data: {},
        recordChoice: () => {},
      })) ?? { missing: "this step cannot be checked" };
    } catch (err) {
      found = { missing: err instanceof Error ? err.message : String(err) };
    }
    checks.push({
      id: step.id,
      title: step.title,
      ok: "found" in found,
      optional: step.optional === true,
      detail: "found" in found ? found.found : found.missing,
    });
  }
  return checks;
}

/** What `qcr model --json` prints, its failures included. */
type ModelAnswer = Pick<ModelCliJson, "route" | "refusal"> & { error?: string };

/** The checks of a review on pi, from this process: its login, the model it would
 * run on, git, a GitHub credential, and this repository's profile. */
export function piSetupSteps(o: {
  env: NodeJS.ProcessEnv;
  cwd: string;
  home: string;
  /** What `qcr model` answers. */
  model: () => Promise<ModelAnswer>;
  /** This process was handed a GitHub token, which is in no environment. */
  githubToken?: boolean;
}): CheckStep[] {
  // Asked once: two steps read the one answer.
  let asked: Promise<ModelAnswer> | undefined;
  const model = (): Promise<ModelAnswer> => (asked ??= o.model());
  const none = (a: ModelAnswer): string =>
    a.refusal?.text ?? a.error ?? "the model reviews run on could not be read";
  const host: PluginHost = {
    cwd: o.cwd,
    env: o.env,
    home: o.home,
    piVersion: "",
    agentDir: piAgentDir(o.env),
    // The two steps taken from the plugin's list ask for no login.
    auth: {
      logins: () => ({}),
      refresh: () => Promise.reject(new Error("a setup check holds no login")),
    },
    runner: nodeRunner(o.env),
    shutdown: new AbortController().signal,
  };
  const shared = [PLUGIN_SETUP_STEPS.git, PLUGIN_SETUP_STEPS.github] as readonly string[];
  return [
    {
      id: PLUGIN_SETUP_STEPS.login,
      title: "login",
      order: 1,
      detect: async () => {
        const a = await model();
        return a.route !== null
          ? { found: `${a.route.providerName}, ${credentialWords(a.route.credential)}` }
          : { missing: none(a) };
      },
    },
    {
      id: PLUGIN_SETUP_STEPS.model,
      title: "review model",
      order: 2,
      optional: true,
      detect: async () => {
        const { route } = await model();
        if (route === null) return { missing: "none yet: the login check says why" };
        const line = `${route.spec} (${routeWhy(route, "app")})`;
        return route.ask
          ? {
              missing: `${line}. ${1 + route.alternatives.length} providers are signed in: \`qcr model use <provider>\` picks the one reviews run on`,
            }
          : { found: line };
      },
    },
    ...pluginSetupSteps({ host, range: "" })
      .filter((s) => shared.includes(s.id))
      .map((s) =>
        o.githubToken === true && s.id === PLUGIN_SETUP_STEPS.github
          ? { ...s, detect: async () => ({ found: "a token was handed over (for PR targets)" }) }
          : s,
      ),
    {
      id: PLUGIN_SETUP_STEPS.profile,
      title: "repo profile",
      order: 90,
      optional: true,
      detect: async () => {
        const top = checkoutAbove(o.cwd)[0] ?? o.cwd;
        return existsSync(join(top, REPO_PROFILE_DIR, "profile.toml"))
          ? {
              found: `${REPO_PROFILE_DIR}/profile.toml in this repo (a review reads it from the base commit)`,
            }
          : {
              missing:
                "none yet: reviews run on the shipped profile. `qcr setup profile` prints how your coding agent sets one up with you",
            };
      },
    },
  ];
}

/** The checks as a person reads them. */
export function renderChecks(name: string, checks: readonly SetupCheck[]): string {
  const bad = checks.filter((c) => !c.ok && !c.optional).length;
  return [
    `QuickReview on ${name}`,
    ...checks.map((c) => `  ${c.ok ? "✓" : c.optional ? "!" : "✗"} ${c.title}: ${c.detail}`),
    bad === 0 ? "Ready." : `${bad} check${bad === 1 ? "" : "s"} failed.`,
  ].join("\n");
}

/** Run `qcr setup check | profile`; resolves its exit code. `githubToken`: the host
 * wrapper handed this process one (src/cli.ts). */
export async function cmdSetupEngine(
  rest: readonly string[],
  json: boolean,
  o: { githubToken?: boolean } = {},
): Promise<number> {
  const answer = (code: number, human: string, data: Record<string, unknown>): number => {
    console.log(json ? JSON.stringify(withSchemaVersion(SETUP_SCHEMA_VERSION, data)) : human);
    return code;
  };
  const refuse = (code: number, error: string): number =>
    answer(code, `✗ ${error}`, { ok: false, errors: [error] });
  const usage = (why?: string): number =>
    refuse(2, why === undefined ? SETUP_CHECK_USAGE : `${SETUP_CHECK_USAGE}\n(${why})`);
  const [sub, ...args] = rest;
  const cwd = process.cwd();
  if (args.includes("--help") || args.includes("-h")) {
    console.log(SETUP_CHECK_USAGE);
    return 0;
  }

  if (sub === "profile") {
    if (args.length > 0) return usage(`unknown argument ${args[0]}`);
    const top = checkoutAbove(cwd)[0];
    if (top === undefined)
      return refuse(1, `${cwd} is not inside a git repository: a repo profile is a repository's`);
    // Under the host wrapper this runs in the release image's container, and the agent
    // that follows the brief is outside it, where neither path is.
    const { HOST_CHECKOUT_ENV } = await import("./scanenv.js");
    const outside = process.env[HOST_CHECKOUT_ENV];
    const root = assetRoot();
    const brief =
      profileSetupBrief({ top: outside ?? top, root }) +
      (outside === undefined
        ? ""
        : `\n\nThe folders in ${root} are in QuickReview's image, not on this machine: \`docker run --rm --entrypoint ls IMAGE FOLDER\` lists one and \`--entrypoint cat\` prints a file. The \`qcr\` script names the image as QCR_PINNED_IMAGE.`);
    return answer(0, brief, { ok: true, brief });
  }
  if (sub !== "check") return usage();

  let engine: string | undefined;
  let model: string | undefined;
  try {
    const taken = takeEngineFlags(args);
    const at = taken.rest.indexOf("--model");
    if (at >= 0) {
      model = taken.rest.splice(at, 2)[1];
      if (model === undefined || model.startsWith("-")) return usage("--model needs a value");
      if (taken.flags.engine === undefined)
        return usage("--model goes with --engine: `qcr model` says what reviews on pi run on");
    }
    if (taken.rest.length > 0) return usage(`unknown argument ${taken.rest[0]}`);
    if (taken.flags.spendLimit !== undefined)
      return usage("--spend-limit goes with a review or a scan: a check spends nothing");
    engine = taken.flags.engine;
  } catch (err) {
    return usage(err instanceof Error ? err.message : String(err));
  }
  const done = (id: string, name: string, checks: SetupCheck[]): number => {
    const ok = checks.every((c) => c.ok || c.optional);
    return answer(ok ? 0 : 1, renderChecks(name, checks), { ok, engine: id, checks });
  };
  if (engine === undefined) {
    const ofPi = async (): Promise<ModelAnswer> => {
      let said = "";
      await runModelCli([], true, process.env, { out: (l) => (said = l), err: () => {} });
      return JSON.parse(said) as ModelAnswer;
    };
    const steps = piSetupSteps({ env: process.env, cwd, home: homedir(), model: ofPi, ...o });
    return done(PI, PI, await runChecks(steps));
  }

  const contract = requestedContract();
  const named = await namedEngine({
    engine,
    ...(contract !== undefined ? { contract } : {}),
    installKind: detectInstall(sandboxRoot(), process.env).kind,
    load: () => import("./engine/cli/index.js"),
    env: process.env,
    cwd,
    home: homedir(),
    stateHome: stateHome(),
    proc: ownProcess,
  });
  if (!named.ok) return refuse(2, named.why);
  const { here } = named;
  const { engineSetupSteps } = await import("./engine/cli/checks.js");
  const steps = engineSetupSteps({
    open: () => here.open(model),
    adapter: here.adapter,
    env: process.env,
    cwd,
    home: homedir(),
    root: assetRoot(),
  });
  return done(here.adapter.id, here.adapter.name, await runChecks(steps));
}
