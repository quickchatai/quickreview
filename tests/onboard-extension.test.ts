// extensions/onboarding.ts — the wizard's pi tool belt over the engine.
// Driven with a fake engine assembly (fake adapters, temp dirs) —
// no pi, no docker, no network. The load-bearing property: finish_and_exit
// NEVER triggers shutdown while anything is red, and on green it writes the
// first-run marker and shuts down exactly once. And going live runs only on
// the owner's own typed confirmation, asked through the tool's dialog UI.
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import activate from "../extensions/cli/onboarding.js";
import { postingNote, renderChecks, toolDefinitions } from "../extensions/onboarding.js";
import {
  OnboardingEngine,
  firstRunMarkerPath,
  type OnboardAdapters,
  type OnboardingStep,
} from "../src/onboard/engine.js";
import { GO_LIVE_STEP_ID } from "../src/onboard/steps/golive.js";
import { preflightStep } from "../src/onboard/steps/preflight.js";
import type { QcrTool, QcrToolResult } from "@quickchatai/pi-quickreview/extensions/pi-tool.js";

let stateDir: string;

beforeEach(() => {
  stateDir = mkdtempSync(join(tmpdir(), "qcr-onboard-ext-"));
});

afterEach(() => {
  rmSync(stateDir, { recursive: true, force: true });
  vi.useRealTimers();
});

function fakeAdapters(opts: { dockerOk?: boolean } = {}): OnboardAdapters {
  const dockerOk = opts.dockerOk ?? true;
  return {
    fetch: (() => {
      throw new Error("no network in tests");
    }) as unknown as typeof fetch,
    runner: {
      run: async (cmd, args) => {
        if (cmd !== "docker") return { code: 127, stdout: "", stderr: "not found" };
        if (args[0] === "--version")
          return dockerOk
            ? { code: 0, stdout: "Docker 27\n", stderr: "" }
            : { code: 127, stdout: "", stderr: "no docker" };
        return { code: 0, stdout: "Compose v2\n", stderr: "" };
      },
    },
    clock: () => new Date("2026-08-30T12:00:00Z"),
    host: { nodeVersion: "v22.5.1", uid: 1000 },
    paths: { stateDir, configPath: join(stateDir, "config.toml") },
  };
}

const exampleConfig = readFileSync(join(import.meta.dirname, "..", "config.example.toml"), "utf8");

/** The install's config.toml, from the shipped example with `dry_run` set. */
function writeConfig(dryRun: boolean): void {
  writeFileSync(
    join(stateDir, "config.toml"),
    exampleConfig.replace(/^dry_run = true/m, `dry_run = ${dryRun}`),
  );
}

/** A step that records each input it runs with and always succeeds. */
function recordingStep(
  id: string,
  seen: Array<Record<string, unknown>>,
  extra: Partial<OnboardingStep> = {},
): OnboardingStep {
  return {
    id,
    title: id,
    explain: `the ${id} stub`,
    order: 90,
    run: async (ctx) => {
      seen.push({ ...ctx.input });
      return { ok: true, checks: [{ name: "ran", ok: true, detail: "ran" }] };
    },
    verify: async () => ({ ok: true, checks: [{ name: "ran", ok: true, detail: "ran" }] }),
    ...extra,
  };
}

function belt(opts: { dockerOk?: boolean; extraSteps?: OnboardingStep[] } = {}): {
  defs: QcrTool[];
  shutdown: ReturnType<typeof vi.fn>;
} {
  const engine = new OnboardingEngine(
    [preflightStep(), ...(opts.extraSteps ?? [])],
    fakeAdapters(opts),
  );
  const shutdown = vi.fn();
  return { defs: toolDefinitions(engine, shutdown), shutdown };
}

function textOf(result: QcrToolResult): string {
  return result.content.map((c) => c.text).join("\n");
}

async function call(defs: QcrTool[], name: string): Promise<QcrToolResult> {
  const def = defs.find((d) => d.name === name);
  expect(def, `tool ${name} registered`).toBeDefined();
  return def!.execute("id", {});
}

describe("tool belt shape", () => {
  it("registers one tool per engine step plus status and finish_and_exit, tool-name-safe", () => {
    const { defs } = belt();
    const names = defs.map((d) => d.name);
    expect(names).toEqual(["onboard_preflight", "onboard_status", "finish_and_exit"]);
    for (const n of names) expect(n).toMatch(/^[a-z][a-z0-9_]*$/);
  });

  it("renderChecks marks green and red lines distinctly", () => {
    const out = renderChecks([
      { name: "node", ok: true, detail: "Node v22" },
      { name: "docker", ok: false, detail: "missing" },
    ]);
    expect(out).toContain("✓ node — Node v22");
    expect(out).toContain("✗ docker — missing");
  });

  it("renderChecks marks an unknown check as neither green nor red", () => {
    const out = renderChecks([
      { name: "tunnel", ok: true, unknown: true, detail: "unknown: Docker did not answer" },
    ]);
    expect(out).toBe("? tunnel — unknown: Docker did not answer");
  });
});

describe("step + status tools", () => {
  it("onboard_preflight runs the step and reports per-check lines", async () => {
    const { defs } = belt();
    const out = textOf(await call(defs, "onboard_preflight"));
    expect(out).toMatch(/completed and recorded/);
    expect(out).toMatch(/✓ uid/);
  });

  it("a disabled step's tool says why it was refused, never 'fix the red checks'", async () => {
    const step = { ...preflightStep(), enabled: () => false };
    const engine = new OnboardingEngine([step], fakeAdapters());
    const out = textOf(await call(toolDefinitions(engine, vi.fn()), "onboard_preflight"));
    expect(out).toContain('Step "preflight" REFUSED');
    expect(out).toContain("disabled by the recorded choices");
    expect(out).not.toContain("red checks");
  });

  it("onboard_status re-verifies and renders the checklist", async () => {
    const { defs } = belt();
    await call(defs, "onboard_preflight");
    const out = textOf(await call(defs, "onboard_status"));
    expect(out).toMatch(/\[done\] preflight/);
  });
});

describe("finish_and_exit", () => {
  it("refuses while red: returns the failures, no shutdown, no marker", async () => {
    vi.useFakeTimers();
    const { defs, shutdown } = belt({ dockerOk: false });
    const out = textOf(await call(defs, "finish_and_exit"));
    expect(out).toMatch(/Not finished/);
    expect(out).toMatch(/docker/);
    await vi.advanceTimersByTimeAsync(1000);
    expect(shutdown).not.toHaveBeenCalled();
    expect(existsSync(firstRunMarkerPath(stateDir))).toBe(false);
  });

  it("green: writes the first-run marker and triggers the deferred shutdown with the tool ctx", async () => {
    vi.useFakeTimers();
    const { defs, shutdown } = belt();
    await call(defs, "onboard_preflight");
    const finish = defs.find((d) => d.name === "finish_and_exit")!;
    const ctx = { shutdown: () => {} };
    const out = textOf(await finish.execute("id", {}, undefined, undefined, ctx as never));
    expect(out).toMatch(/complete/);
    expect(existsSync(firstRunMarkerPath(stateDir))).toBe(true);
    expect(shutdown).not.toHaveBeenCalled(); // deferred — the result lands first
    await vi.advanceTimersByTimeAsync(1000);
    expect(shutdown).toHaveBeenCalledTimes(1);
    expect(shutdown).toHaveBeenCalledWith(ctx);
  });

  async function finishText(defs: QcrTool[]): Promise<string> {
    vi.useFakeTimers();
    await call(defs, "onboard_preflight");
    return textOf(await call(defs, "finish_and_exit"));
  }

  it("green: claims only the required steps, and names an optional step still open", async () => {
    const { defs } = belt({
      extraSteps: [
        recordingStep("go_live", [], {
          optional: true,
          verify: async () => ({
            ok: false,
            checks: [{ name: "decision", ok: false, detail: "no answer recorded yet" }],
          }),
        }),
      ],
    });
    const out = await finishText(defs);
    expect(out).toContain("Every required step verified green");
    expect(out).not.toMatch(/Every step verified green/);
    expect(out).toContain("Optional steps not done yet (each can run any time): go_live.");
  });

  it("green with no optional step open lists none", async () => {
    const out = await finishText(belt().defs);
    expect(out).not.toContain("Optional steps not done yet");
  });

  it("green: says the session shuts down and how to open the TUI, never that the TUI opens", async () => {
    const out = await finishText(belt().defs);
    expect(out).toContain("This session now shuts down. Open the TUI with `qcr tui`");
    expect(out).not.toMatch(/TUI opens|opens the TUI/);
  });

  it("green on a LIVE installation does not promise that nothing is posted", async () => {
    writeConfig(false);
    const out = await finishText(belt().defs);
    expect(out).toContain("press R to review it now (this installation is LIVE");
    expect(out).not.toContain("nothing is posted");
  });

  it("green on a dry-run installation says nothing is posted", async () => {
    writeConfig(true);
    const out = await finishText(belt().defs);
    expect(out).toContain("press R to review it now (dry-run: nothing is posted)");
  });

  it("green with an unreadable config says posting is unknown", async () => {
    const out = await finishText(belt().defs);
    expect(out).toContain(`(${postingNote(null)})`);
    expect(out).not.toContain("nothing is posted");
  });
});

describe("go_live: the owner's own confirmation", () => {
  function goLiveBelt(): { def: QcrTool; seen: Array<Record<string, unknown>> } {
    const seen: Array<Record<string, unknown>> = [];
    const engine = new OnboardingEngine(
      [recordingStep(GO_LIVE_STEP_ID, seen, { optional: true })],
      fakeAdapters(),
    );
    const def = toolDefinitions(engine, vi.fn()).find((d) => d.name === "onboard_go_live")!;
    return { def, seen };
  }

  function dialog(answer: string | undefined): {
    ctx: never;
    input: ReturnType<typeof vi.fn>;
  } {
    const input = vi.fn(async () => answer);
    return { ctx: { hasUI: true, ui: { input } } as never, input };
  }

  const MODEL_SAYS_LIVE = { decision: "go_live", confirm: "GO LIVE" };

  it("a session with no dialog UI refuses, and the step never runs", async () => {
    const { def, seen } = goLiveBelt();
    for (const ctx of [undefined, { hasUI: false } as never]) {
      const out = textOf(await def.execute("id", MODEL_SAYS_LIVE, undefined, undefined, ctx));
      expect(out).toContain('Step "go_live" REFUSED');
      expect(out).toContain("Nothing was changed");
    }
    expect(seen).toEqual([]);
  });

  it.each([undefined, "", "yes", "GO"])(
    "the owner answering %j runs nothing, whatever the model passed",
    async (answer) => {
      const { def, seen } = goLiveBelt();
      const { ctx, input } = dialog(answer);
      const out = textOf(await def.execute("id", MODEL_SAYS_LIVE, undefined, undefined, ctx));
      expect(input).toHaveBeenCalledTimes(1);
      expect(out).toContain('Step "go_live" not run');
      expect(seen).toEqual([]);
    },
  );

  it("the phrase the owner types is the confirmation the step receives", async () => {
    const { def, seen } = goLiveBelt();
    const { ctx, input } = dialog(" go live ");
    await def.execute("id", { decision: "live", confirm: "anything" }, undefined, undefined, ctx);
    expect(input).toHaveBeenCalledTimes(1);
    expect(seen).toEqual([{ decision: "live", confirm: " go live " }]);
  });

  it("staying in dry-run asks nothing and runs the step as called", async () => {
    const { def, seen } = goLiveBelt();
    const { ctx, input } = dialog("GO LIVE");
    await def.execute("id", { decision: "stay_dry_run" }, undefined, undefined, ctx);
    expect(input).not.toHaveBeenCalled();
    expect(seen).toEqual([{ decision: "stay_dry_run" }]);
  });

  it("the go_live tool tells the model the owner is asked directly", () => {
    const { def } = goLiveBelt();
    expect(def.description).toContain("asks the owner, in this terminal, to type GO LIVE");
  });
});

describe("activation degradations", () => {
  it("a pi without registerTool registers nothing and does not throw (never wedges)", () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(() => activate({ on: () => {}, sendUserMessage: () => {} } as never)).not.toThrow();
    expect(errors).toHaveBeenCalled();
    errors.mockRestore();
  });
});
