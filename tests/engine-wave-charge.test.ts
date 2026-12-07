// The engine-launched wave counts against the round's dollar cap as its rows
// settle (lens/wave.ts chargeRows), not only once the main session collects
// them. A fake session and a hand-built row stand in: no model, no I/O.
import { describe, expect, it } from "vitest";
import { TurnBudget } from "@quickchatai/pi-quickreview/src/engine/budget.js";
import type { SessionEvent } from "@quickchatai/pi-quickreview/src/engine/port.js";
import { chargeRows, type WaveRow } from "@quickchatai/pi-quickreview/src/engine/lens/wave.js";
import type { LensRun } from "@quickchatai/pi-quickreview/src/engine/lens/runlens.js";

const run = (id: string, cost: number): LensRun =>
  ({
    text: "",
    result: {
      id,
      agent: "pass-a",
      model: "m",
      usage: { input: 1, output: 1, cacheRead: 0, cost },
      messages: [],
      exitCode: 0,
    },
  }) as unknown as LensRun;

const rowOf = (r: LensRun): WaveRow => ({ done: Promise.resolve(r) }) as unknown as WaveRow;

describe("chargeRows", () => {
  it("trips the cap on a settled row's spend before the session collects it", async () => {
    const target = { abort: async () => {}, dispose: async () => {} };
    const budget = new TurnBudget(target, {
      timeoutMs: 60_000,
      capUsd: 1,
      backstop: () => {},
    });
    try {
      chargeRows([rowOf(run("r1", 3))], { charge: (e: SessionEvent) => budget.observe(e) });
      await Promise.resolve();
      await Promise.resolve();
      expect(budget.tripped).toBe("cap");
      expect(budget.spentUsd).toBe(3);
    } finally {
      budget.end();
    }
  });

  it("counts a row once when the session later collects the same run", async () => {
    const target = { abort: async () => {}, dispose: async () => {} };
    const budget = new TurnBudget(target, { timeoutMs: 60_000, capUsd: 100, backstop: () => {} });
    try {
      chargeRows([rowOf(run("r1", 3))], { charge: (e: SessionEvent) => budget.observe(e) });
      await Promise.resolve();
      await Promise.resolve();
      budget.observe({
        type: "tool_execution_end",
        toolName: "lens_wave",
        toolCallId: "c1",
        result: { details: { results: [{ id: "r1", usage: { cost: { total: 3 } } }] } },
      });
      expect(budget.spentUsd).toBe(3);
    } finally {
      budget.end();
    }
  });
});
