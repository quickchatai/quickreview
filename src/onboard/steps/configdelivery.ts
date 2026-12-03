import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { CheckResult, StepContext } from "../engine.js";
import type { IngressOption } from "./ingress.js";
import { writeAtomic } from "./compose.js";
import { stackTransportFor, type TransportOptions } from "./transport.js";

function restartOwedMarker(ctx: StepContext, stepId: string): string {
  return join(ctx.adapters.paths.stateDir, "onboarding", `${stepId}.config-delivery-owed`);
}

/** Record, BEFORE the config edit reaches disk, that its delivery is owed.
 * Step data is saved only when a run returns, so a run interrupted between the
 * write and the restart would otherwise forget the obligation and the retry
 * (whose edit is then a no-op) would report success without delivering it. The
 * marker survives until `deliverConfigChange` completes the delivery. */
export function markConfigDeliveryOwed(ctx: StepContext, stepId: string): void {
  writeAtomic(restartOwedMarker(ctx, stepId), `${ctx.adapters.clock().toISOString()}\n`);
}

/** Deliver a config edit through the existing topology transport; failures
 * keep the caller's persisted restart obligation outstanding. */
export async function deliverConfigChange(
  ctx: StepContext,
  options: TransportOptions | undefined,
  owed: boolean,
  stepId: string,
): Promise<{ restartOwed: boolean; checks: CheckResult[] }> {
  const marker = restartOwedMarker(ctx, stepId);
  if (!owed && !existsSync(marker)) return { restartOwed: false, checks: [] };
  const retry = `run the ${stepId} step again`;
  try {
    const transport = stackTransportFor(ctx, options);
    const state = await transport.daemonState();
    if (state.state === "unknown")
      return {
        restartOwed: true,
        checks: [
          {
            name: "daemon-restart",
            ok: false,
            detail: `config is on disk but its delivery is unknown (${state.detail}); restore host access and ${retry}`,
          },
        ],
      };
    const restarted = await transport.restart(
      (line) => ctx.adapters.log?.(line),
      state.state === "running",
    );
    if (restarted.ok) rmSync(marker, { force: true });
    return { restartOwed: !restarted.ok, checks: [restarted] };
  } catch (err) {
    return {
      restartOwed: true,
      checks: [
        {
          name: "daemon-restart",
          ok: false,
          detail: `config reload failed (${err instanceof Error ? err.message : "unknown error"}); ${retry}`,
        },
      ],
    };
  }
}

/** A failed delivery stays visible during read-only verification. */
export function configDeliveryChecks(ctx: StepContext): CheckResult[] {
  return ctx.data.restart_owed === true
    ? [
        {
          name: "daemon-restart",
          ok: false,
          detail: "config is on disk but its delivery is still owed — run this step again",
        },
      ]
    : [];
}

/** Bring what runs beside the daemon to the chosen ingress shape through the
 * topology transport. On compose a sidecar that did not stop or start keeps
 * the delivery owed, so the step's next run retries it; on the server route a
 * missing tunnel service is the deploy step's to install, not a retry. */
export async function applyIngressShape(
  ctx: StepContext,
  options: TransportOptions | undefined,
  ingress: IngressOption,
): Promise<{ owed: boolean; checks: CheckResult[] }> {
  try {
    const transport = stackTransportFor(ctx, options);
    const checks = await transport.applyIngress(ingress, (line) => ctx.adapters.log?.(line));
    return { owed: transport.kind === "compose" && checks.some((c) => !c.ok), checks };
  } catch (err) {
    return {
      owed: true,
      checks: [
        {
          name: "ingress-sidecar",
          ok: false,
          detail: `could not bring the running tunnel to the ${ingress.id} shape (${err instanceof Error ? err.message : "unknown error"}); run the ingress step again`,
        },
      ],
    };
  }
}
