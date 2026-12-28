// The setup checks of an engine, and its scan's doctor: is the command there, is it
// signed in, which model does it run, and then what every review needs. None of them
// calls a model. Opening the engine also clears what a killed run left with it;
// nothing else is changed.
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { nodeRunner } from "@quickchatai/pi-quickreview/src/plugin/runner.js";
import type { PluginHost } from "@quickchatai/pi-quickreview/src/plugin/session.js";
import {
  PLUGIN_SETUP_STEPS,
  pluginSetupSteps,
} from "@quickchatai/pi-quickreview/src/plugin/setup.js";
import type {
  Detection,
  SetupStep,
  StepReport,
} from "@quickchatai/pi-quickreview/src/setupchecklist.js";
import { hostGitDirs, type DoctorCheck, type DoctorReport } from "../../scanbox.js";
import type { CliAdapter, Env } from "./contract.js";
import type { OpenedEngine } from "./engine.js";

/** The ids of an engine's own checks, in their order. */
export const ENGINE_STEPS = {
  command: "engine",
  login: "engine_login",
  model: "engine_model",
} as const;

type EngineCheck = keyof typeof ENGINE_STEPS;

/** What each of the three found. The one that fails says what to do, and those after it
 * only that they were not reached. */
function engineChecks(opened: OpenedEngine): Readonly<Record<EngineCheck, Detection>> {
  if (opened.ok) {
    const { adapter, name, signIn, subscription, route } = opened.engine;
    // What is different on this engine, a line each.
    const own = [
      ...Object.values(adapter.lacks),
      ...adapter.leftTools.map((t) => `It keeps a tool of its own, ${t.tool}: ${t.heldBy}.`),
      ...adapter.reaches.map((what) => `Its model also reads ${what}.`),
    ];
    return {
      command: { found: [`${name.name} ${name.version}`, ...own].join("\n") },
      login: {
        found: signIn + (subscription ? ": dollar figures are list prices, not a bill" : ""),
      },
      model: {
        found: route.spec + (route.pick === "pinned" ? "" : ` (${name.name}'s default)`),
      },
    };
  }
  const { name, signIn, text } = opened;
  if (name === undefined) {
    const later = { missing: "not checked: it cannot be started yet" };
    return { command: { missing: text }, login: later, model: later };
  }
  const command = { found: `${name.name} ${name.version}` };
  return opened.code === "no-credential"
    ? { command, login: { missing: text }, model: { missing: "not checked: it is not signed in" } }
    : { command, login: { found: signIn ?? "signed in" }, model: { missing: text } };
}

/** A step that only looks: its run and its verify are its detect. */
function lookingStep(
  def: Pick<SetupStep, "id" | "title" | "explain" | "order" | "optional">,
  look: () => Promise<Detection>,
): SetupStep {
  const report = async (): Promise<StepReport> => {
    const d = await look();
    const ok = "found" in d;
    return { ok, checks: [{ name: def.title, ok, detail: ok ? d.found : d.missing }] };
  };
  return { ...def, detect: look, run: report, verify: report };
}

/** `open`, asked at the first need and never twice. */
function once(open: () => Promise<OpenedEngine>): () => Promise<OpenedEngine> {
  let opened: Promise<OpenedEngine> | undefined;
  return () => (opened ??= open());
}

/**
 * The setup steps of reviews on `adapter`: the engine's own three, then git, GitHub and
 * the repository's profile as the plugin checks them. `root` is where the shipped
 * profiles are.
 */
export function engineSetupSteps(o: {
  open: () => Promise<OpenedEngine>;
  adapter: CliAdapter;
  env: Env;
  cwd: string;
  home: string;
  root: string;
}): SetupStep[] {
  const { adapter } = o;
  const opened = once(o.open);
  const own =
    (check: EngineCheck): (() => Promise<Detection>) =>
    async () =>
      engineChecks(await opened())[check];
  const env = { ...o.env };
  const host: PluginHost = {
    cwd: o.cwd,
    env,
    home: o.home,
    runner: nodeRunner(env),
    shutdown: new AbortController().signal,
    // Of pi, which the steps kept below do not ask about.
    piVersion: "",
    agentDir: "",
    auth: {
      logins: () => ({}),
      refresh: () => Promise.reject(new Error("an engine's setup holds no login of pi's")),
    },
  };
  const shared: readonly string[] = [PLUGIN_SETUP_STEPS.git, PLUGIN_SETUP_STEPS.github];
  const steps = pluginSetupSteps({ host, range: "", root: () => o.root });
  const profile = steps.find((s) => s.id === PLUGIN_SETUP_STEPS.profile)!;
  return [
    lookingStep(
      {
        id: ENGINE_STEPS.command,
        title: adapter.name,
        explain: `${adapter.name} is installed, and new enough to run a review.`,
        order: 1,
      },
      own("command"),
    ),
    lookingStep(
      {
        id: ENGINE_STEPS.login,
        title: "login",
        explain: `${adapter.name} is signed in. Its login is its own: it is never read here.`,
        order: 2,
      },
      own("login"),
    ),
    lookingStep(
      {
        id: ENGINE_STEPS.model,
        title: "review model",
        explain: "The model reviews run on.",
        order: 2.5,
      },
      own("model"),
    ),
    ...steps.filter((s) => shared.includes(s.id)),
    lookingStep(profile, async () => {
      const present = (await profile.verify(NOTHING)).ok;
      return present
        ? { found: "this repository has its own (a review reads it from the base commit)" }
        : {
            missing:
              "none yet: reviews run on the shipped profile. `qcr setup profile` prints how to set one up",
          };
    }),
  ];
}

/** The context of a step that reads none. */
const NOTHING = {
  adapters: { clock: () => new Date() },
  input: {},
  choices: {},
  data: {},
  recordChoice: () => {},
};

/** Is the checkout a scan would read there, and one git can read? */
function repoCheck(configured: string): DoctorCheck {
  const check = "reviewed_repo";
  const fix = "set [companion] reviewed_repo_dir (or QCR_REVIEWED_REPO) to the checkout to scan";
  if (configured.trim() === "") return { check, ok: false, detail: "no reviewed repo is set", fix };
  const repo = resolve(configured.trim());
  if (!existsSync(repo)) return { check, ok: false, detail: `no checkout at ${repo}`, fix };
  const git = hostGitDirs(repo);
  return git.ok
    ? { check, ok: true, detail: repo }
    : { check, ok: false, detail: `${repo} is not a git checkout git can read: ${git.error}`, fix };
}

/**
 * `scan doctor` for a scan on an engine: can it run here, is the checkout it would read
 * one, and is a unit cut saved. Such a scan always runs on this machine, in no sandbox.
 */
export async function engineDoctor(o: {
  open: () => Promise<OpenedEngine>;
  reviewedRepo: string;
  cut: () => { saved: boolean; problems: readonly string[] };
}): Promise<DoctorReport> {
  const found = engineChecks(await o.open());
  const { saved, problems } = o.cut();
  const checks: DoctorCheck[] = [
    ...(Object.keys(ENGINE_STEPS) as EngineCheck[]).map((step): DoctorCheck => {
      const d = found[step];
      const ok = "found" in d;
      return { check: ENGINE_STEPS[step], ok, detail: ok ? d.found : d.missing };
    }),
    repoCheck(o.reviewedRepo),
    saved
      ? { check: "unit_cut", ok: true, detail: "a unit cut is saved" }
      : {
          check: "unit_cut",
          ok: false,
          detail:
            problems.length > 0
              ? `the saved unit cut cannot be read: ${problems.join("; ")}`
              : "no unit cut is saved, and a scan reads by unit",
          fix: "qcr scan units propose, then qcr scan units show and qcr scan units save",
        },
  ];
  return {
    ok: checks.every((c) => c.ok),
    sandbox: "host",
    reviewed_repo: o.reviewedRepo.trim() === "" ? "" : resolve(o.reviewedRepo.trim()),
    checks,
  };
}
