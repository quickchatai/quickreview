// The price step (packages/pi-plugin/src/pricestep.ts): the window a session
// gets ends below the request size at which its model's price steps up.
//
// Three seams: the rule on literals, the rule over the installed pi's whole
// catalog, and a real pi session that has to compact before its next request
// would cross the step.
import { getBuiltinModels, getBuiltinProviders } from "@earendil-works/pi-ai/providers/all";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CONTEXT_FLOOR } from "@quickchatai/pi-quickreview/src/modelpick.js";
import {
  PRICE_STEP_HEADROOM,
  avoidablePriceStep,
  withinPriceStep,
  type SteppedModel,
} from "@quickchatai/pi-quickreview/src/pricestep.js";
import { type HostRig, createHostRig, useOfflineGuard } from "./pi-canary/harness.js";

const STEP = 272_000;
const tiers = (...above: number[]) => ({ tiers: above.map((n) => ({ inputTokensAbove: n })) });

describe("withinPriceStep — the rule, exactly", () => {
  // MUTATION: return `m` unchanged from withinPriceStep — the first two fail.
  it("a window that reaches past the step ends a headroom below it", () => {
    const m = { id: "wide", contextWindow: 1_050_000, cost: { input: 1, ...tiers(STEP) } };
    const got = withinPriceStep(m);
    expect(got.contextWindow).toBe(STEP - PRICE_STEP_HEADROOM);
    // A copy: the catalog's own entry is not edited, and nothing else moves.
    expect(m.contextWindow).toBe(1_050_000);
    expect(got).toEqual({ ...m, contextWindow: STEP - PRICE_STEP_HEADROOM });
  });

  // MUTATION: compare `window > step` instead of `window > cap` — a window
  // that is the step itself is left there and this fails.
  it("a window that IS the step ends a headroom below it too", () => {
    expect(withinPriceStep({ contextWindow: STEP, cost: tiers(STEP) }).contextWindow).toBe(
      STEP - PRICE_STEP_HEADROOM,
    );
  });

  it("a window already under the cap, and a model with no step, are returned as they are", () => {
    const under = { contextWindow: 200_000, cost: tiers(STEP) };
    expect(withinPriceStep(under)).toBe(under);
    const flat = { contextWindow: 1_000_000, cost: {} };
    expect(withinPriceStep(flat)).toBe(flat);
    const unpriced = { contextWindow: 1_000_000 };
    expect(withinPriceStep(unpriced)).toBe(unpriced);
  });

  // MUTATION: drop the CONTEXT_FLOOR filter in avoidablePriceStep — the
  // window is cut to 15,616 tokens, where no review fits, and this fails.
  it("a step no review fits under is not held; the next one up is", () => {
    const low = { contextWindow: 1_000_000, cost: tiers(32_000) };
    expect(avoidablePriceStep(low)).toBeNull();
    expect(withinPriceStep(low)).toBe(low);
    const two = { contextWindow: 1_000_000, cost: tiers(32_000, 256_000) };
    expect(avoidablePriceStep(two)).toBe(256_000);
    expect(withinPriceStep(two).contextWindow).toBe(256_000 - PRICE_STEP_HEADROOM);
    // The floor is inclusive: a cap of exactly a review's window is held.
    const edge = CONTEXT_FLOOR + PRICE_STEP_HEADROOM;
    expect(avoidablePriceStep({ cost: tiers(edge) })).toBe(edge);
    expect(avoidablePriceStep({ cost: tiers(edge - 1) })).toBeNull();
  });

  // MUTATION: take the last tier instead of the lowest in avoidablePriceStep
  // (or the first) — one of the two orders answers 512,000 and this fails.
  it("of several steps a review fits under, the lowest is the one held, in any order", () => {
    expect(avoidablePriceStep({ cost: tiers(STEP, 512_000) })).toBe(STEP);
    expect(avoidablePriceStep({ cost: tiers(512_000, STEP) })).toBe(STEP);
  });

  it("a threshold or a window that is not a usable number decides nothing", () => {
    const bad = {
      contextWindow: 1_000_000,
      cost: { tiers: [{ inputTokensAbove: Number.NaN }, {}, { inputTokensAbove: Infinity }] },
    };
    expect(withinPriceStep(bad)).toBe(bad);
    for (const contextWindow of [0, -1, Number.NaN, undefined]) {
      const m: SteppedModel = { contextWindow, cost: tiers(STEP) };
      expect(withinPriceStep(m)).toBe(m);
    }
  });
});

describe("the rule over pi's catalog", () => {
  const models = [...getBuiltinProviders()].flatMap((provider) =>
    (getBuiltinModels(provider) as (SteppedModel & { id: string })[]).map((m) => ({
      ref: `${provider}/${m.id}`,
      m,
    })),
  );

  // MUTATION: return `m` unchanged from withinPriceStep — every model whose
  // window reaches its step is named here and this fails.
  it("no model a session is handed has a window within a headroom of a step it can stay under", () => {
    const stepped = models.filter(({ m }) => avoidablePriceStep(m) !== null);
    // Not vacuous on this pi: the catalog has both shapes the rule exists for.
    expect(stepped.some(({ m }) => m.contextWindow === avoidablePriceStep(m))).toBe(true);
    expect(stepped.some(({ m }) => (m.contextWindow ?? 0) > (avoidablePriceStep(m) ?? 0))).toBe(
      true,
    );
    const over = stepped
      .filter(({ m }) => {
        const window = withinPriceStep(m).contextWindow ?? 0;
        return window > (avoidablePriceStep(m) ?? 0) - PRICE_STEP_HEADROOM;
      })
      .map(({ ref }) => ref);
    expect(over).toEqual([]);
  });

  it("a model is still handed a window a review fits in", () => {
    const small = models
      .filter(({ m }) => (m.contextWindow ?? 0) >= CONTEXT_FLOOR)
      .filter(({ m }) => (withinPriceStep(m).contextWindow ?? 0) < CONTEXT_FLOOR)
      .map(({ ref }) => ref);
    expect(small).toEqual([]);
  });
});

describe("a real session compacts before its next request would cross the step", () => {
  useOfflineGuard();
  let rig: HostRig;
  beforeEach(async () => {
    // pi's shipped compaction, as a daemon's session runs it.
    rig = await createHostRig({ settings: { retry: { enabled: false } } });
  });
  afterEach(() => rig.close());

  /** Two prompts on one session: the first is measured by the provider, the
   * second brings pi's estimate of the next request to `tokens`. Answers
   * whether pi compacted before sending it. */
  async function compactsAt(tokens: number, model: object): Promise<boolean> {
    const session = await rig.host.makeSession({
      cwd: rig.dir,
      env: {},
      model: model as never,
      tools: [],
    });
    let compacted = false;
    session.subscribe((e) => {
      if (e.type === "compaction_start") compacted = true;
    });
    // The faux provider and pi both count four characters a token.
    const first = 150_000;
    rig.faux.setResponses([
      fauxAssistantMessage("read"),
      // Either the summary and then the answer, or the answer and a spare.
      fauxAssistantMessage("summary"),
      fauxAssistantMessage("done"),
    ]);
    await session.prompt("a".repeat(first * 4));
    await session.prompt("b".repeat((tokens - first) * 4));
    return compacted;
  }

  // MUTATION: hand pi the resolved model without withinPriceStep in
  // PiHost.makeSession — the session runs to its catalog window, the request
  // above the trigger is sent as it is, and the first expectation fails.
  it("on a model whose window reaches far past its step", async () => {
    const wide = {
      ...rig.faux.getModel(),
      contextWindow: 1_050_000,
      cost: { input: 8, output: 40, cacheRead: 0.4, cacheWrite: 10, ...tiers(STEP) },
    };
    // pi's trigger: the window it was handed, less its own reserve.
    const trigger = STEP - PRICE_STEP_HEADROOM - 16_384;
    expect(await compactsAt(trigger + 4_000, wide)).toBe(true);
  });

  it("and not while the next request is still well under it", async () => {
    const wide = {
      ...rig.faux.getModel(),
      contextWindow: 1_050_000,
      cost: { input: 8, output: 40, cacheRead: 0.4, cacheWrite: 10, ...tiers(STEP) },
    };
    expect(await compactsAt(200_000, wide)).toBe(false);
  });
});
