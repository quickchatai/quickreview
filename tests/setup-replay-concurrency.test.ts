// createSetup resolves every tool's concurrency from the env it was handed,
// and hands the replay pi's own list price for a case's model.
import { describe, expect, it, vi } from "vitest";

const built: Array<number | undefined> = [];
const pricedBy: Array<((spec: string) => boolean | undefined) | undefined> = [];

vi.mock("../extensions/setup-replay.js", async (orig) => {
  const real = await orig<typeof import("../extensions/setup-replay.js")>();
  return {
    ...real,
    buildReplay: (
      _repo: string,
      _env: unknown,
      concurrency?: number,
      _route?: unknown,
      priced?: (spec: string) => boolean | undefined,
    ) => {
      built.push(concurrency);
      pricedBy.push(priced);
      return {} as never;
    },
    replayToolDefinitions: () => [],
  };
});

import { createSetup } from "../extensions/setup.js";

describe("createSetup replay concurrency", () => {
  it("takes the replay cap from the injected env, not process.env", async () => {
    const prev = process.env.QCR_SUBAGENT_MAX_CONCURRENCY;
    process.env.QCR_SUBAGENT_MAX_CONCURRENCY = "2";
    built.length = 0;
    try {
      const pi = { registerTool: () => {}, on: () => {} };
      await createSetup({
        env: { ...process.env, QCR_SUBAGENT_MAX_CONCURRENCY: "7" },
        cwd: process.cwd(),
      })(pi as never);
    } finally {
      if (prev === undefined) delete process.env.QCR_SUBAGENT_MAX_CONCURRENCY;
      else process.env.QCR_SUBAGENT_MAX_CONCURRENCY = prev;
    }
    expect(built).toEqual([7]);
  });

  // MUTATION: drop `registry = ctx.modelRegistry` from setup.ts's
  // session_start — every model's price reads unknown and this fails.
  it("asks pi's registry whether a case's model has a list price, level and all", async () => {
    pricedBy.length = 0;
    const handlers = new Map<string, (e: unknown, ctx: unknown) => void>();
    const pi = {
      registerTool: () => {},
      on: (event: string, h: (e: unknown, ctx: unknown) => void) => handlers.set(event, h),
    };
    await createSetup({ env: { ...process.env }, cwd: process.cwd() })(pi as never);
    const priced = pricedBy[0]!;
    // Before the session starts nothing is known.
    expect(priced("north/large-3:high")).toBeUndefined();
    const cost = (input: number) => ({ input, output: input, cacheRead: 0, cacheWrite: 0 });
    const models: Record<string, { id: string; cost: ReturnType<typeof cost> }> = {
      "north/large-3": { id: "large-3", cost: cost(3) },
      "south/free-1": { id: "free-1", cost: cost(0) },
    };
    handlers.get("session_start")!(
      {},
      {
        model: undefined,
        modelRegistry: { find: (p: string, id: string) => models[`${p}/${id}`] },
      },
    );
    expect(priced("north/large-3:high")).toBe(true);
    expect(priced("south/free-1:medium")).toBe(false);
    expect(priced("south/free-1")).toBe(false);
    expect(priced("east/custom-9")).toBeUndefined();
  });
});
