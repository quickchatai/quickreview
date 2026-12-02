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
// Memory on serves auto-review and the reviews the home starts (MEMORY_ON).
// The engine runs inside the stack's own network, where the daemon reaches it
// by its service name; a review the home starts runs on this machine, outside
// that network. So the home holds a memory forward open while its reviews run
// (`reviewMemoryHold`): the memory step's own forward for this install
// (`homeForwardRequest`, over src/onboard/stepforward.ts and the forward
// script), with each review pointed at its listener (QCR_REVIEW_MEMORY_URL).
// It is opened beside a review's start and never waited for, adopted when one
// already listens (the TUI's, the systemd unit), and closed once none of its
// reviews runs, or with the home. A forward that cannot open costs the review
// nothing but memory: it runs without, and says so, as it always has.
import type {
  ChecklistAdapters,
  SetupChecklist,
  StepRegistry,
} from "@quickchatai/pi-quickreview/src/setupchecklist.js";
import {
  OnboardingEngine,
  readChecklist,
  type OnboardAdapters,
  type ProcessRunner,
} from "../onboard/engine.js";
import type { StepForward, StepForwardRequest } from "../onboard/stepforward.js";
import { BROUGHT_UP_CHOICE_KEY } from "../onboard/steps/bringup.js";
import {
  DAEMON_SERVICE,
  MEMORY_SERVICE,
  composeArgs,
  readEnvText,
} from "../onboard/steps/compose.js";
import { readEnvKey } from "../onboard/steps/ingress.js";
import {
  MEMORY_CHOICE_KEY,
  MEMORY_STEP_ID,
  memoryForwardRequest,
  waitsOnServer,
} from "../onboard/steps/memory.js";
import { REVIEW_MEMORY_URL_ENV } from "../tui/memoryurl.js";
import { MEMORY_KEYS_STEP_ID } from "../onboard/steps/memorykeys.js";
import { serviceState } from "./autoreview.js";
import type { ReviewMemoryHold } from "./reviews.js";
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
 * review the home starts runs outside it and reaches it through the forward
 * the home holds open while it runs (`reviewMemoryHold`). */
export const MEMORY_ON =
  "Memory is on for auto-review and for the reviews you start here: while they run, the home holds a forward to the memory engine open for them.";

/** The memory forward the reviews the home starts are pointed at: the memory
 * step's own request for this install (`memoryForwardRequest`: the memory
 * container, the docker privilege, the engine's port and, on the server
 * route, the ssh alias), over the stack's adapters and its recorded choices.
 * Null: nowhere to forward to. */
export function homeForwardRequest(
  adapters: OnboardAdapters,
  baseUrl: string,
): StepForwardRequest | null {
  const choices = readChecklist(adapters.paths.stateDir)?.choices ?? {};
  return memoryForwardRequest({ adapters, choices }, baseUrl);
}

/**
 * The memory forward the home holds open while the reviews it starts run.
 *
 * `begin` (a review is starting) begins opening it when none is open or
 * opening, and returns at once with the env that points the review at its
 * listener: the review's own seeding has a deadline and goes without memory
 * when nothing answers, so the start never waits on the forward. Each run
 * that started is held; `settle` lets the runs that ended go and closes the
 * forward once none runs and no start is pending. A forward that could not
 * open is tried again by the next review. A new one opens only after the
 * previous one closed, so it never adopts a listener about to go away.
 * `stop()` closes only a forward this opened: an adopted one is left alone.
 */
const NO_ENV: Readonly<Record<string, string>> = Object.freeze({});

export function reviewMemoryHold(o: {
  /** Is memory on for the home's reviews? A throw reads as off. */
  on: () => boolean;
  /** Where the forward listens: what a review is pointed at. */
  baseUrl: string;
  /** Open (or adopt) the forward; null when nothing answers through it. */
  open: () => Promise<StepForward | null>;
}): ReviewMemoryHold {
  let forward: Promise<StepForward | null> | null = null;
  let closing: Promise<unknown> = Promise.resolve();
  let pending = 0;
  let closed = false;
  const held = new Set<string>();
  const shut = (): void => {
    const f = forward;
    forward = null;
    if (f === null) return;
    closing = f.then(
      (x) => x?.stop(),
      () => undefined,
    );
  };
  const idle = (): void => {
    if (held.size === 0 && pending === 0) shut();
  };
  return {
    begin() {
      let on = false;
      try {
        on = !closed && o.on();
      } catch {
        on = false;
      }
      if (!on) return { env: NO_ENV, started: () => {} };
      pending++;
      if (forward === null) {
        const opening = closing.then(() => o.open()).catch(() => null);
        forward = opening;
        void opening.then((f) => {
          if (f === null && forward === opening) forward = null;
        });
      }
      let done = false;
      return {
        env: { [REVIEW_MEMORY_URL_ENV]: o.baseUrl },
        started(runId) {
          if (done || closed) return;
          done = true;
          pending--;
          if (runId !== null) held.add(runId);
          else idle();
        },
      };
    },
    settle(running) {
      for (const id of [...held]) if (!running(id)) held.delete(id);
      idle();
    },
    close() {
      closed = true;
      held.clear();
      pending = 0;
      shut();
    },
  };
}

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
