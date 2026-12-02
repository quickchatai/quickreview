// A running lens spends before it ends, and the round's dollar cap has to see
// it: the tracker totals the pass's ended model calls, the lens tools lay that
// on the still-running slot, and the meter that feeds the cap
// (packages/pi-plugin/src/pricing.ts EventCostMeter) counts it once with the
// finished run's. Pure: a fake runner, no session.
import { describe, expect, it } from "vitest";
import { LensActivityTracker } from "@quickchatai/pi-quickreview/src/engine/lens/activity.js";
import type { LensRequest, LensRun } from "@quickchatai/pi-quickreview/src/engine/lens/runlens.js";
import { lensToolDefinitions } from "@quickchatai/pi-quickreview/src/engine/lens/tool.js";
import { LensWave } from "@quickchatai/pi-quickreview/src/engine/lens/wave.js";
import { EventCostMeter } from "@quickchatai/pi-quickreview/src/pricing.js";

const call = (cost: number) => ({
  type: "message_end",
  message: {
    role: "assistant",
    usage: { input: 10, output: 5, cacheRead: 2, cost: { total: cost } },
  },
});

describe("LensActivityTracker usage", () => {
  // MUTATION: drop the message_end branch from feed - usage never appears and
  // this fails.
  it("totals the model calls that ended, across attempts, and names its run", () => {
    const t = new LensActivityTracker(0, () => 0, undefined, "run-1");
    expect(t.view()).not.toHaveProperty("usage");
    expect(t.view().runId).toBe("run-1");
    expect(t.feed(call(0.25))).toBe(false);
    t.settle();
    expect(t.feed(call(0.5))).toBe(false);
    expect(t.view().usage).toEqual({ input: 20, output: 10, cacheRead: 4, cost: 0.75 });
    // it rides the next tool call's update
    expect(
      t.feed({ type: "tool_execution_start", toolCallId: "1", toolName: "read", args: {} }),
    ).toBe(true);
    // a user message, or a call with no usage, is nothing to add
    expect(t.feed({ type: "message_end", message: { role: "user" } })).toBe(false);
    expect(t.feed({ type: "message_end", message: { role: "assistant" } })).toBe(false);
  });
});

describe("a running lens in the tool's progress", () => {
  const finished = (id: string, cost: number): LensRun => ({
    text: "done",
    result: {
      id,
      agent: "pass-a",
      model: "m",
      usage: { input: 1, output: 1, cacheRead: 0, cost },
      messages: [],
      exitCode: 0,
    } as LensRun["result"],
  });

  // MUTATION: put ZERO_USAGE back in tool.ts placeholder - the running slot
  // reports $0 and this fails.
  it("reports what the lens has spent, and the cap's meter counts the run once", async () => {
    let release!: (r: LensRun) => void;
    const runner = {
      run: (request: LensRequest) => {
        const t = new LensActivityTracker(0, () => 0, undefined, "run-1");
        t.feed(call(0.75));
        request.onActivity!(t.view());
        return new Promise<LensRun>((resolve) => (release = resolve));
      },
    };
    const [lens] = lensToolDefinitions({
      runner,
      wave: new LensWave(),
      env: {},
      activityUpdateMs: 0,
    });
    const updates: Array<{ details?: { results: Array<Record<string, unknown>> } }> = [];
    const done = lens!.execute(
      "c1",
      { tasks: [{ agent: "pass-a", task: "t" }] },
      undefined,
      (u: unknown) => updates.push(u as (typeof updates)[number]),
    );
    await new Promise((r) => setTimeout(r, 5));
    const running = updates.at(-1)!.details!.results[0]!;
    expect(running["usage"]).toMatchObject({ cost: 0.75 });
    expect(running["id"]).toBe("run-1");

    // The meter: the update is priced while the lens runs ...
    const meter = new EventCostMeter();
    meter.add(
      JSON.stringify({
        type: "tool_execution_update",
        toolName: "lens",
        toolCallId: "c1",
        partialResult: updates.at(-1),
      }),
    );
    expect(meter.totalUsd).toBeCloseTo(0.75);
    // ... and the run's final figure replaces it, never adds to it.
    release(finished("run-1", 0.8));
    const result = await done;
    meter.add(
      JSON.stringify({
        type: "tool_execution_end",
        toolName: "lens",
        toolCallId: "c1",
        result,
      }),
    );
    expect(meter.totalUsd).toBeCloseTo(0.8);
  });
});
