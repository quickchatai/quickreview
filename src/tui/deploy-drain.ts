// Deploy-tab drain command client. This is the same narrow, validated
// command-file channel as the board's `u` recovery action: one atomic write,
// then the daemon's result is the receipt. It does not infer acceptance from a
// successful ssh write and it cannot produce any command except drain on/off.
import { randomUUID } from "node:crypto";
import type { TuiConfig } from "../config.js";
import {
  commandResultArgv,
  commandWriteArgv,
  commandWriteFailure,
  noReceiptReason,
  resultReason,
} from "./unwedge.js";
import type { SshRunner } from "./remote.js";
import { resolveLayout } from "./layout.js";

export interface DrainCommandOutcome {
  ok: boolean;
  reason?: string;
  draining?: boolean;
  running_rounds?: number;
  dropped_deliveries?: number;
  /** Who the daemon recorded as holding the drain. `session` from
   * an operator client means the operator channel was not sealed (the
   * directory was writable by the daemon's uid) and the drain was bounded
   * like a session's — the caller must say so, never read it as the deploy
   * drain it asked for. */
  issuer?: "operator" | "session";
  /** When a bounded drain lapses; absent for the operator's until-lifted hold. */
  expires_at?: string;
  /** The daemon's word on the no-auto-lift HOLD: true = no boot lifts
   * it. Absent when the daemon said nothing (an older daemon). */
  hold?: boolean;
  /** Set on a failure that is not a refusal: the write was never confirmed
   * (the transport died) and no receipt came, so the daemon may or may not
   * have taken the command. */
  unconfirmed?: true;
}

export interface DeployDrainSender {
  set(on: boolean, hold?: boolean): Promise<DrainCommandOutcome>;
}

/** Exact daemon-whitelisted shape. `hold` (on only) asks for the operator's
 * no-auto-lift drain; a plain drain's payload is byte-identical to before. */
export function drainPayload(on: boolean, hold = false): string {
  const body = on && hold ? { command: "drain", on, hold: true } : { command: "drain", on };
  return `${JSON.stringify(body, null, 2)}\n`;
}

/** What a lifted deploy drain left owed, said honestly. The drain dropped
 * every delivery unread (src/webhook.ts); the reconcile poll re-derives
 * triggers, heads, closes and the comment record from GitHub, but it answers
 * no author reply in a bot thread and applies no [feedback] comment that
 * arrived meanwhile — only a GitHub redelivery serves those. `dropped`
 * undefined is a count the daemon did not give. */
export function droppedDeliveriesNote(dropped: number | undefined): string {
  if (dropped === 0) return "no webhook delivery was dropped";
  return (
    `${dropped ?? "an unknown number of"} webhook delivery(ies) were dropped: the reconcile poll re-derives ` +
    "triggers, heads, closes and the comment record, but answers no author reply in a bot thread and applies " +
    "no [feedback] comment that arrived meanwhile — redeliver those from the GitHub App's Recent Deliveries"
  );
}

export function drainCommandFileName(now: Date, clientId: string, seq: number): string {
  const ts = now.toISOString().replace(/[:.]/g, "-");
  return `${ts}-tui-deploy-drain-${clientId}-${String(seq).padStart(4, "0")}.json`;
}

export class CommandDrainSender implements DeployDrainSender {
  private seq = 0;
  private readonly clientId = randomUUID().slice(0, 12);

  constructor(
    private readonly cfg: TuiConfig,
    private readonly ssh: SshRunner,
    private readonly now: () => Date = () => new Date(),
    private readonly sleep: (ms: number) => Promise<void> = (ms) =>
      new Promise((resolve) => setTimeout(resolve, ms)),
  ) {}

  async set(on: boolean, hold = false): Promise<DrainCommandOutcome> {
    await resolveLayout(this.cfg, this.ssh);
    const name = drainCommandFileName(this.now(), this.clientId, this.seq++);
    const write = await this.ssh(this.cfg.ssh_host, commandWriteArgv(this.cfg, name), {
      stdin: drainPayload(on, hold),
    });
    // A dropped ssh may have published the file: the receipt decides, and a
    // drain the daemon accepted is never reported as failed (unwedge.ts).
    const failed = commandWriteFailure(write);
    if (failed?.definite) return { ok: false, reason: `command write failed (${failed.reason})` };

    const deadline = this.now().getTime() + this.cfg.msg_timeout_s * 1000;
    while (this.now().getTime() < deadline) {
      await this.sleep(2000);
      const probe = await this.ssh(this.cfg.ssh_host, commandResultArgv(this.cfg, name));
      if (!probe.ok) continue;
      const body = probe.stdout.trim();
      if (body === "" || body === "pending") continue;
      let value: {
        ok?: unknown;
        reason?: unknown;
        draining?: unknown;
        running_rounds?: unknown;
        dropped_deliveries?: unknown;
        issuer?: unknown;
        expires_at?: unknown;
        hold?: unknown;
      };
      try {
        value = JSON.parse(body) as typeof value;
      } catch {
        // A concurrent reader can see the daemon still writing its receipt.
        continue;
      }
      // Valid JSON that is not an object (null, an array, a number) is no receipt: read again.
      if (typeof value !== "object" || value === null || Array.isArray(value)) continue;
      if (value.ok !== true)
        return { ok: false, reason: resultReason(value.reason, "no reason given") };
      if (value.draining !== on)
        return { ok: false, reason: `daemon result did not confirm drain ${on ? "on" : "off"}` };
      if (on) {
        if (
          typeof value.running_rounds !== "number" ||
          !Number.isInteger(value.running_rounds) ||
          value.running_rounds < 0
        ) {
          return { ok: false, reason: "daemon result omitted running_rounds" };
        }
        // Untrusted like the reason: the result sits in a session-writable dir.
        const expires =
          typeof value.expires_at === "string" ? resultReason(value.expires_at, "") : "";
        return {
          ok: true,
          draining: true,
          running_rounds: value.running_rounds,
          ...(value.issuer === "operator" || value.issuer === "session"
            ? { issuer: value.issuer }
            : {}),
          ...(expires ? { expires_at: expires } : {}),
          ...(typeof value.hold === "boolean" ? { hold: value.hold } : {}),
        };
      }
      // A receipt without a count is unknown, never a zero.
      const dropped =
        typeof value.dropped_deliveries === "number" && Number.isInteger(value.dropped_deliveries)
          ? value.dropped_deliveries
          : undefined;
      return {
        ok: true,
        draining: false,
        ...(dropped !== undefined ? { dropped_deliveries: dropped } : {}),
      };
    }
    return {
      ok: false,
      reason: noReceiptReason(failed),
      ...(failed !== undefined ? { unconfirmed: true as const } : {}),
    };
  }
}
