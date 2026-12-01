// Memory in the home: its own switch, off by default, independent of
// auto-review. On this machine the memory engine is the compose stack's
// `memory` service (OpenViking and its local embedder): on is that container
// running, off is it stopped, with what it learned kept in its volume.
//
// Switching it on sets memory up the wizard's way when it never was: the
// memory step places the root key, the engine is started (it reads that key
// at boot), the memory step runs again until the engine answers and mints the
// user keys (memoryPhaseB), then memory_user_keys. On a machine whose
// stack was never brought up it brings the stack up through switch-on's own
// steps (never the go-live, and never a confirm) and leaves the daemon as it
// found it: memory on never switches auto-review on. The person's one
// question says so first (alsoSetsUp). Switching auto-review off never stops
// memory (src/home/autoreview.ts stops the daemon alone). Switching memory
// off tells the daemon first, through the memory step's decline
// (`[openviking] enabled = false`, a running daemon restarted on it), then
// stops the engine.
//
// Memory on is auto-review's: the engine runs inside the stack's own
// network, and a review the home starts runs outside it (MEMORY_ON).
import type {
  ChecklistAdapters,
  SetupChecklist,
  StepRegistry,
} from "@quickchatai/pi-quickreview/src/setupchecklist.js";
import { OnboardingEngine, type OnboardAdapters, type ProcessRunner } from "../onboard/engine.js";
import { BROUGHT_UP_CHOICE_KEY } from "../onboard/steps/bringup.js";
import {
  DAEMON_SERVICE,
  MEMORY_SERVICE,
  composeArgs,
  readEnvText,
} from "../onboard/steps/compose.js";
import { readEnvKey } from "../onboard/steps/ingress.js";
import { MEMORY_CHOICE_KEY, MEMORY_STEP_ID, waitsOnServer } from "../onboard/steps/memory.js";
import { MEMORY_KEYS_STEP_ID } from "../onboard/steps/memorykeys.js";
import { serviceState } from "./autoreview.js";
import {
  known,
  type Known,
  type MemoryPort,
  type MemoryState,
  type SwitchResult,
} from "./ports.js";
import {
  MACHINE_CHECKS_STEP_ID,
  memoryPhaseB,
  runSteps,
  switchOnInput,
  switchOnRegistry,
  type StepsRun,
  type SwitchOnStepOptions,
} from "./switchon.js";

/** compose's memory cap when the project `.env` names none
 * (docker-compose.yml `mem_limit: ${QCR_MEMORY_LIMIT:-4g}`). */
export const DEFAULT_MEMORY_LIMIT = "4g";

/** "4g" → "up to 4 GB of RAM"; a value compose would not read is said as is. */
export function ramCostOf(limit: string): string {
  const m = /^\s*(\d+(?:\.\d+)?)\s*([kmgt])?b?\s*$/i.exec(limit);
  if (!m) return `up to ${limit.trim()} of RAM`;
  const unit = { k: "KB", m: "MB", g: "GB", t: "TB" }[(m[2] ?? "").toLowerCase()] ?? "bytes";
  return `up to ${m[1]} ${unit} of RAM`;
}

/** The memory engine's state from its container's. */
export function memoryStateOf(c: Known<"running" | "restarting" | "stopped">): Known<MemoryState> {
  if (c.kind === "unknown") return c;
  return known(c.value === "running" ? "on" : c.value === "restarting" ? "starting" : "off");
}

export interface ComposeMemoryOptions extends SwitchOnStepOptions {
  root: string;
  runner: ProcessRunner;
  stepAdapters: (log: (line: string) => void) => OnboardAdapters;
  /** The configured repository, for a first bring-up's own-account step. */
  repo: () => Promise<string | null>;
  /** Between phase B's tries while the engine starts (tests skip the wait). */
  sleep?: (ms: number) => Promise<void>;
  /** The steps the switch walks; switch-on's registry unless a test hands
   * its own. */
  registry?: () => StepRegistry<OnboardAdapters>;
}

const firstLine = (s: string): string => s.trim().split("\n")[0]?.trim() || "no output";

/** The memory step's answer when the person turns memory on. */
const MEMORY_YES = switchOnInput(MEMORY_STEP_ID, {
  answers: { memory: true, confirmed: false },
  repo: null,
});

/** The memory step's answer when the person turns memory off. */
const MEMORY_NO = switchOnInput(MEMORY_STEP_ID, {
  answers: { memory: false, confirmed: false },
  repo: null,
});

/** What the switch says once memory is on. The engine runs inside the
 * stack's own network, where the daemon reaches it by its service name; a
 * review the home starts runs outside it and goes without (it says so). */
export const MEMORY_ON =
  "Memory is on for auto-review. Reviews you start here run without it: the memory engine runs inside auto-review's stack, out of their reach.";

/**
 * Memory on, on a stack brought up before. Set up when it never was (or was
 * declined): phase A places the root key, and when the engine does not run
 * yet that is all it can do, so the engine is started (it reads the key at
 * boot) and phase B runs once it answers (memoryPhaseB). Otherwise the engine
 * is started as it is. Then its user keys, when that step is not done.
 */
export async function memoryOnStack<A extends ChecklistAdapters>(
  e: SetupChecklist<A>,
  o: Pick<StepsRun<A>, "progress" | "sleep"> & { startMemory: () => Promise<SwitchResult> },
): Promise<SwitchResult> {
  const configured = e.list().find((s) => s.id === MEMORY_STEP_ID);
  let waits = false;
  if (configured?.status !== "done" || e.choices()[MEMORY_CHOICE_KEY] === "declined") {
    o.progress?.("Setting memory up…");
    const r = await e.runStep(MEMORY_STEP_ID, MEMORY_YES);
    if (!r.ok && !waitsOnServer(r.checks)) return { ok: false, detail: r.failures.join("; ") };
    waits = !r.ok;
  }
  if (waits) {
    const b = await memoryPhaseB({ ...o, checklist: e }, MEMORY_YES);
    if (!b.ok) return { ok: false, detail: b.detail };
  } else {
    const up = await o.startMemory();
    if (!up.ok) return up;
  }
  const keys = e.list().find((s) => s.id === MEMORY_KEYS_STEP_ID);
  if (keys && keys.status !== "done" && keys.status !== "disabled") {
    const r = await e.runStep(MEMORY_KEYS_STEP_ID);
    if (!r.ok) return { ok: false, detail: `the engine runs, but ${r.failures.join("; ")}` };
  }
  return { ok: true, detail: MEMORY_ON };
}

export function composeMemory(o: ComposeMemoryOptions): MemoryPort {
  const compose = async (args: string[], what: string): Promise<SwitchResult> => {
    const r = await o.runner.run("docker", composeArgs(o.root, args));
    return r.code === 0
      ? { ok: true, detail: what }
      : {
          ok: false,
          detail: `docker compose ${args.join(" ")} exited ${r.code}: ${firstLine(r.stderr || r.stdout)}`,
        };
  };
  const engine = (log: (line: string) => void): OnboardingEngine =>
    new OnboardingEngine(o.registry?.() ?? switchOnRegistry(o), o.stepAdapters(log));
  const startMemory = (): Promise<SwitchResult> =>
    compose(["up", "-d", MEMORY_SERVICE], "the memory engine runs");

  return {
    status: async () => memoryStateOf(await serviceState(o.runner, o.root, MEMORY_SERVICE)),
    control: {
      ramCost: () =>
        ramCostOf(
          (readEnvKey(readEnvText(o.root), "QCR_MEMORY_LIMIT") ?? "").trim() ||
            DEFAULT_MEMORY_LIMIT,
        ),
      alsoSetsUp: async () => {
        if (typeof engine(() => {}).choices()[BROUGHT_UP_CHOICE_KEY] === "string") return null;
        // switch-on's own steps, as switchOn below walks them
        const repo = (await o.repo()) ?? "your repository";
        return (
          "This machine has no auto-review stack yet, so this sets one up first, with auto-review's own steps: " +
          "it saves your GitHub token for the stack with a crontab entry that renews it every 20 minutes, " +
          `creates the review labels in ${repo} when your account may, shares your pi login with the stack, ` +
          "and pulls and starts its containers. Auto-review itself stays off."
        );
      },
      switchOn: async (progress) => {
        const e = engine((l) => progress?.(l));
        if (typeof e.choices()[BROUGHT_UP_CHOICE_KEY] !== "string") {
          // No stack yet: switch-on's steps bring it up with memory, and the
          // daemon is put back as it was (off), so auto-review stays off.
          const daemonWas = await serviceState(o.runner, o.root, DAEMON_SERVICE);
          const checks = await e.runStep(MACHINE_CHECKS_STEP_ID);
          if (!checks.ok) return { ok: false, detail: checks.failures.join("; ") };
          const steps: string[] = [];
          const walked = await runSteps(
            {
              checklist: e,
              memory: true,
              repo: await o.repo(),
              startMemory,
              ...(o.sleep ? { sleep: o.sleep } : {}),
              ...(progress ? { progress } : {}),
            },
            steps,
          );
          // The daemon is put back as it was whether the walk finished or
          // not: a bring-up that started it before a later step failed must
          // not leave auto-review running.
          const putBack =
            daemonWas.kind === "known" && daemonWas.value !== "running"
              ? await compose(["stop", DAEMON_SERVICE], "")
              : null;
          if (!walked.ok)
            return {
              ok: false,
              detail:
                putBack && !putBack.ok
                  ? `${walked.detail}; and auto-review could not be stopped again: ${putBack.detail}`
                  : walked.detail,
            };
          if (putBack && !putBack.ok)
            return { ok: false, detail: `memory is on, but ${putBack.detail}` };
          return { ok: true, detail: MEMORY_ON };
        }
        return memoryOnStack(e, {
          startMemory,
          ...(o.sleep ? { sleep: o.sleep } : {}),
          ...(progress ? { progress } : {}),
        });
      },
      switchOff: async () => {
        // The daemon is told first, through the memory step's decline:
        // `[openviking] enabled = false`, and a running daemon restarted on
        // it, so it stops using memory instead of reporting a stopped engine
        // as a failed one. Then the engine stops.
        const told = await engine(() => {}).runStep(MEMORY_STEP_ID, MEMORY_NO);
        if (!told.ok)
          return {
            ok: false,
            detail: `memory stays on: auto-review could not be told it is off (${told.failures.join("; ")})`,
          };
        return compose(["stop", MEMORY_SERVICE], "Memory is off. What it learned is kept.");
      },
    },
  };
}
