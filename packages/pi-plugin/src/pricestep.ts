// The price step: the request size above which a provider prices the whole
// request at a higher rate, and the window a session gets so that it stays
// under it.
//
// pi's catalog states a step as `cost.tiers[].inputTokensAbove`, and pi-ai
// prices a request above one at that tier's rates in full: input, cached
// input and output. pi compacts a session when its estimate of the next
// request passes the model's window less its own reserve. So:
//
//   - a model whose window reaches past its step spends every request between
//     the two at the higher rate, and a sticky session lives there for rounds;
//   - a model whose window IS its step is one under-estimate away from it:
//     what arrived since the last measured request (tool results, a round
//     order) is counted at four characters a token, and code runs denser.
//
// A session is therefore handed its model with the window ending a headroom
// below the step, and pi's reserve comes off below that.
//
// Everything is read from catalog metadata. No model, family or provider is
// named, and none may be (modelpick.ts says why).

import { CONTEXT_FLOOR } from "./modelpick.js";

/** How far below a price step a session's window ends. pi's compaction
 * reserve (16,384 tokens as shipped) comes off the window again, so the
 * session compacts once pi's estimate is within the two of the step: pi would
 * have to under-count what it has not measured by more than both for a
 * request to cross. */
export const PRICE_STEP_HEADROOM = 16_384;

/** What the rule reads of a model: a structural subset of pi's own model
 * type. */
export interface SteppedModel {
  contextWindow?: number;
  cost?: { tiers?: readonly { inputTokensAbove?: number }[] };
}

/** The lowest price step a review can stay under, or null when the model has
 * none. A step that would leave less than `CONTEXT_FLOOR` cannot be avoided:
 * a review does not fit under it, so the next one up is the one to hold. */
export function avoidablePriceStep(m: SteppedModel): number | null {
  const steps = (m.cost?.tiers ?? [])
    .map((t) => t.inputTokensAbove)
    .filter((n): n is number => typeof n === "number" && Number.isFinite(n))
    .filter((n) => n - PRICE_STEP_HEADROOM >= CONTEXT_FLOOR);
  return steps.length > 0 ? Math.min(...steps) : null;
}

/** The model a session runs on: itself, or a copy whose window ends
 * `PRICE_STEP_HEADROOM` below its lowest avoidable price step. A model with
 * no such step, or whose window already ends there, is returned as it is. A
 * model with no usable window is too: pi does not compact one, and a window
 * invented here would be a guess. */
export function withinPriceStep<M extends SteppedModel>(m: M): M {
  const step = avoidablePriceStep(m);
  if (step === null) return m;
  const window = m.contextWindow;
  if (typeof window !== "number" || !Number.isFinite(window) || window <= 0) return m;
  const cap = step - PRICE_STEP_HEADROOM;
  return window > cap ? { ...m, contextWindow: cap } : m;
}
