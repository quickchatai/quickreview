// The home's memory switch over this machine's compose stack
// (src/home/memory.ts `composeMemory`): switch-on's steps are fakes with the
// real step ids, Docker is a fake that keeps which services run, and the
// wizard's checklist lives in a temp dir. What is pinned: what the switch
// asks of Docker and of the steps, and what it leaves running.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { StepRegistry } from "@quickchatai/pi-quickreview/src/setupchecklist.js";
import { MEMORY_ON, composeMemory } from "../src/home/memory.js";
import { SWITCH_ON_ORDER } from "../src/home/switchon.js";
import {
  OnboardingEngine,
  type OnboardAdapters,
  type OnboardingStep,
  type ProcessResult,
} from "../src/onboard/engine.js";
import { BRINGUP_STEP_ID, BROUGHT_UP_CHOICE_KEY } from "../src/onboard/steps/bringup.js";
import { MEMORY_CHOICE_KEY, MEMORY_STEP_ID } from "../src/onboard/steps/memory.js";
import {
  SSH_ALIAS_CHOICE_KEY,
  TOPOLOGY_CHOICE_KEY,
  TOPOLOGY_STEP_ID,
} from "../src/onboard/steps/topology.js";
import { VERIFY_STACK_STEP_ID } from "../src/onboard/steps/verifyup.js";

const CLOCK = (): Date => new Date("2026-11-30T12:00:00Z");

/** The machine: which services run, what was asked of Docker that changes
 * something, and what each step was handed. */
interface Stack {
  running: Set<string>;
  docker: string[];
  ran: Array<{ id: string; input: Record<string, unknown> }>;
  /** Steps run and Docker changes, in one order. */
  events: string[];
  /** The step that fails, when one does. */
  fail?: string;
}

let dirs: string[] = [];
afterEach(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
  dirs = [];
});

const res = (code: number, stdout = "", stderr = ""): ProcessResult => ({ code, stdout, stderr });

/** Steps with switch-on's ids: each records what it was handed; the memory
 * step records its answer and the bring-up starts the stack and records it,
 * as the real ones do. */
function fakeSteps(m: Stack): OnboardingStep[] {
  return SWITCH_ON_ORDER.map((id, i) => ({
    id,
    title: `step ${id}`,
    explain: "",
    order: (i + 1) * 10,
    async run(ctx) {
      m.ran.push({ id, input: { ...ctx.input } });
      m.events.push(`step ${id}`);
      if (id === m.fail)
        return { ok: false, checks: [{ name: id, ok: false, detail: "it broke" }] };
      // the memory step records the answer it was handed, as the real one does
      if (id === MEMORY_STEP_ID && typeof ctx.input.choice === "string")
        ctx.recordChoice(MEMORY_CHOICE_KEY, ctx.input.choice);
      // and the topology step its route, with the server's alias
      if (id === TOPOLOGY_STEP_ID && typeof ctx.input.choice === "string") {
        ctx.recordChoice(TOPOLOGY_CHOICE_KEY, ctx.input.choice);
        if (typeof ctx.input.ssh_host === "string")
          ctx.recordChoice(SSH_ALIAS_CHOICE_KEY, ctx.input.ssh_host);
      }
      if (id === BRINGUP_STEP_ID) {
        m.running.add("daemon");
        m.running.add("memory");
        ctx.recordChoice(BROUGHT_UP_CHOICE_KEY, "1.7.1");
      }
      return { ok: true, checks: [{ name: id, ok: true, detail: `${id} ok` }] };
    },
    verify: async () => ({ ok: true, checks: [] }),
  }));
}

function rig(o: { running?: string[]; fail?: string } = {}) {
  const root = mkdtempSync(join(tmpdir(), "qcr-home-memory-"));
  dirs.push(root);
  const m: Stack = {
    running: new Set(o.running ?? []),
    docker: [],
    ran: [],
    events: [],
    ...(o.fail ? { fail: o.fail } : {}),
  };
  const runner = {
    run: async (_cmd: string, args: readonly string[]): Promise<ProcessResult> => {
      // ["compose", "--project-directory", root, ...rest]
      const rest = args.slice(3);
      if (rest[0] === "ps")
        return res(
          0,
          [...m.running].map((s) => JSON.stringify({ Service: s, State: "running" })).join("\n"),
        );
      if (rest[0] === "up") {
        m.docker.push(`up ${rest.at(-1)}`);
        m.events.push(`up ${rest.at(-1)}`);
        m.running.add(rest.at(-1)!);
        return res(0);
      }
      if (rest[0] === "stop") {
        m.docker.push(`stop ${rest[1]}`);
        m.events.push(`stop ${rest[1]}`);
        m.running.delete(rest[1]!);
        return res(0);
      }
      return res(1, "", `unexpected: ${args.join(" ")}`);
    },
  };
  const adapters = (): OnboardAdapters => ({
    fetch: (() => Promise.reject(new Error("no network"))) as unknown as typeof fetch,
    runner,
    clock: CLOCK,
    host: { nodeVersion: "v26.1.0", uid: 1000 },
    paths: { stateDir: join(root, "state"), configPath: join(root, "config.toml") },
  });
  const registry = () => new StepRegistry<OnboardAdapters>(fakeSteps(m));
  const port = composeMemory({
    root,
    runner,
    stepAdapters: () => adapters(),
    repo: async () => "acme/widgets",
    sleep: async () => {},
    registry,
  });
  /** A stack brought up before: the bring-up step has run once. */
  const broughtUp = async (): Promise<void> => {
    await new OnboardingEngine(registry(), adapters()).runStep(BRINGUP_STEP_ID);
    m.running = new Set(o.running ?? []);
    m.docker = [];
    m.ran = [];
    m.events = [];
  };
  /** Auto-review set up on a server (Advanced's remote route): the
   * checklist records the server route. */
  const onServer = async (alias: string): Promise<void> => {
    await new OnboardingEngine(registry(), adapters()).runStep(TOPOLOGY_STEP_ID, {
      choice: "vm",
      ssh_host: alias,
    });
    m.ran = [];
    m.events = [];
  };
  return { m, port, broughtUp, onServer };
}

describe("memory on, on a machine whose stack was never brought up", () => {
  it("brings the stack up and puts the stopped daemon back: auto-review stays off", async () => {
    const { m, port } = rig();
    const r = await port.control!.switchOn();
    expect(r).toEqual({ ok: true, detail: MEMORY_ON });
    expect(m.running).toEqual(new Set(["memory"]));
    expect(m.docker).toEqual(["stop daemon"]);
  });

  // MUTATION: return the walk's failure before the daemon is put back in
  // composeMemory's switchOn — this fails.
  it("a walk that fails after the bring-up still puts the stopped daemon back", async () => {
    const { m, port } = rig({ fail: VERIFY_STACK_STEP_ID });
    const r = await port.control!.switchOn();
    expect(r.ok).toBe(false);
    expect(r.detail).toMatch(/it broke/);
    expect(m.ran.map((x) => x.id)).toContain(BRINGUP_STEP_ID);
    expect(m.running.has("daemon")).toBe(false);
    expect(m.docker).toEqual(["stop daemon"]);
  });

  // The switch is this machine's stack's; on a checklist that records the
  // server route every step of this machine's is off its route, and the walk
  // said memory was on having started nothing here.
  // MUTATION: drop the recorded-server refusal at the top of runSteps — this fails.
  it("on a checklist that records another server it is refused, and nothing is walked", async () => {
    const { m, port, onServer } = rig();
    await onServer("review-box");
    const r = await port.control!.switchOn();
    expect(r.ok).toBe(false);
    expect(r.detail).toMatch(/review-box/);
    expect(m.ran.map((x) => x.id)).toEqual(["machine_checks"]);
    expect(m.running.has("memory")).toBe(false);
  });

  it("a daemon that ran before is left running", async () => {
    const { m, port } = rig({ running: ["daemon"], fail: VERIFY_STACK_STEP_ID });
    expect((await port.control!.switchOn()).ok).toBe(false);
    expect(m.running.has("daemon")).toBe(true);
    expect(m.docker).toEqual([]);
  });
});

describe("memory on, on a stack brought up before", () => {
  it("runs the memory step and starts the engine; the daemon is not touched", async () => {
    const { m, port, broughtUp } = rig({ running: ["daemon"] });
    await broughtUp();
    const r = await port.control!.switchOn();
    expect(r.ok).toBe(true);
    expect(m.ran.map((x) => x.id)).toEqual([MEMORY_STEP_ID, "memory_user_keys"]);
    expect(m.docker).toEqual(["up memory"]);
    expect(m.running).toEqual(new Set(["daemon", "memory"]));
  });
});

// The engine runs inside the stack's own network, where the daemon reaches it
// by its service name; a review the home starts runs outside it, and reaches
// it through the memory forward the home holds open while it runs
// (`reviewMemoryHold`). "On" says whose reviews use it, and how.
// MUTATION: say "Memory is on." again in memoryOnStack — this fails.
// MUTATION: say "Reviews you start here run without it" again — this fails.
describe("what memory on says", () => {
  it("names auto-review and the reviews started here, which reach it through the home's forward", async () => {
    const { port, broughtUp } = rig({ running: ["daemon"] });
    await broughtUp();
    const r = await port.control!.switchOn();
    expect(r).toEqual({ ok: true, detail: MEMORY_ON });
    expect(MEMORY_ON).toMatch(/^Memory is on for auto-review and for the reviews you start here\b/);
    expect(MEMORY_ON).toMatch(/forward/);
    expect(MEMORY_ON).not.toMatch(/without it/);
  });
});

describe("what else memory on sets up, for the person's consent", () => {
  // MUTATION: return null from alsoSetsUp whatever the stack — this fails.
  it("on a machine with no stack yet: the token, its crontab, the labels, the login, the containers", async () => {
    const { m, port } = rig();
    const said = await port.control!.alsoSetsUp!();
    expect(said).toMatch(/no auto-review stack yet/);
    expect(said).toMatch(/GitHub token/);
    expect(said).toMatch(/crontab/);
    expect(said).toMatch(/labels in acme\/widgets/);
    expect(said).toMatch(/pi login/);
    expect(said).toMatch(/Auto-review itself stays off\.$/);
    // asking changes nothing
    expect(m.ran).toEqual([]);
    expect(m.docker).toEqual([]);
  });

  it("on a stack brought up before: nothing but memory", async () => {
    const { port, broughtUp } = rig({ running: ["daemon"] });
    await broughtUp();
    expect(await port.control!.alsoSetsUp!()).toBeNull();
  });
});

describe("memory off", () => {
  // A daemon still configured for memory reads a stopped engine as a failed
  // one: it is told memory is off (the memory step's decline restarts it on
  // `[openviking] enabled = false`) before the engine stops.
  // MUTATION: stop the memory service without running the memory step in
  // composeMemory's switchOff — this fails.
  it("tells the daemon through the memory step's decline, then stops the engine", async () => {
    const { m, port, broughtUp } = rig({ running: ["daemon", "memory"] });
    await broughtUp();
    const r = await port.control!.switchOff();
    expect(r).toEqual({ ok: true, detail: "Memory is off. What it learned is kept." });
    expect(m.ran).toEqual([{ id: MEMORY_STEP_ID, input: { choice: "declined" } }]);
    expect(m.events).toEqual([`step ${MEMORY_STEP_ID}`, "stop memory"]);
    expect(m.running).toEqual(new Set(["daemon"]));
  });

  it("a daemon that cannot be told keeps memory on, and says why", async () => {
    const { m, port, broughtUp } = rig({ running: ["daemon", "memory"], fail: MEMORY_STEP_ID });
    await broughtUp();
    const r = await port.control!.switchOff();
    expect(r.ok).toBe(false);
    expect(r.detail).toMatch(/^memory stays on: .*it broke/);
    expect(m.docker).toEqual([]);
    expect(m.running.has("memory")).toBe(true);
  });

  it("memory on again over that decline runs the memory step's yes", async () => {
    const { m, port, broughtUp } = rig({ running: ["daemon", "memory"] });
    await broughtUp();
    await port.control!.switchOff();
    m.ran = [];
    await port.control!.switchOn();
    expect(m.ran[0]).toEqual({ id: MEMORY_STEP_ID, input: { choice: "configure" } });
  });
});
