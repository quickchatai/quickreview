// The runtime a local review hosts its sessions on, as `[engine] runtime` and
// `[pi] lens_runtime` select it: the SDK runtime (reviewsdk.ts), with the
// engine's lens tools and, with `[pi] engine_wave`, the board the round starts
// the planned wave on. Each host route builds it with its own process facts:
// `qcr review` owns its process (a wedged turn exits it, diagnostics go to
// stderr); the pi plugin's /qcr-review runs inside the user's pi, owns nothing,
// and leaves a wedged turn to its own sessions' abort.
//
// The SDK host loads on the first session, not here: a preview, a refusal and
// an unchanged head never load the pi SDK.
import type { CoreConfig } from "../reviewconfig.js";
import { selectRuntime } from "./select.js";
import { LensWave, type EngineRoute, type EngineRouteRuntime } from "./lens/wave.js";
import type { ReviewSdkOptions, ReviewSdkRuntime } from "./reviewsdk.js";

/** What a route decides about the SDK host: everything but the lens route,
 * which the config decides. */
export type ReviewRuntimeOptions = Omit<ReviewSdkOptions, "engine" | "lens" | "extras">;

/** The review runtime, built lazily; `dispose` releases the host once one was
 * built. One runtime hosts one review at a time. */
export type LazyReviewRuntime = EngineRouteRuntime & { dispose(): Promise<void> };

export function lazyReviewRuntime(
  cfg: Pick<CoreConfig, "engine" | "pi">,
  options: ReviewRuntimeOptions = {},
): LazyReviewRuntime {
  const engine = cfg.pi.lens_runtime === "engine";
  return selectRuntime(cfg.engine.runtime, "review", () =>
    lazyEngineRuntime(
      (wave) =>
        import("./reviewsdk.js").then((m) =>
          m.reviewSdkRuntime({
            ...options,
            ...(engine ? { engine: { wave, plannedWave: cfg.pi.engine_wave } } : {}),
          }),
        ),
      engine ? cfg.pi.engine_wave : undefined,
    ),
  ) as LazyReviewRuntime;
}

/**
 * A review SDK runtime that `load` builds at its first session. With
 * `plannedWave` given, the runtime is an engine route from the start: the
 * round reads `engineLens` before any session exists, so the route is named
 * here, on the board `load` is handed, and its runner reaches the one the host
 * builds. Without it the runtime carries no route. `dispose` releases the host
 * once one was built.
 */
export function lazyEngineRuntime(
  load: (wave: LensWave) => Promise<ReviewSdkRuntime>,
  plannedWave: boolean | undefined,
): LazyReviewRuntime {
  const wave = new LensWave();
  let built: Promise<ReviewSdkRuntime> | undefined;
  const get = (): Promise<ReviewSdkRuntime> => (built ??= load(wave));
  const engineLens: EngineRoute | undefined =
    plannedWave === undefined
      ? undefined
      : {
          wave,
          runner: { run: async (request) => (await get()).engineLens!.runner.run(request) },
          plannedWave,
        };
  return {
    create: async (spec) => (await get()).create(spec),
    resume: async (file, spec) => (await get()).resume(file, spec),
    ...(engineLens ? { engineLens } : {}),
    dispose: async () => {
      const b = built;
      built = undefined;
      if (b !== undefined) await (await b).dispose();
    },
  };
}
