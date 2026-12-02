// The operator's per-PR dispatch lever client — `qcr pause-pr` / `qcr resume-pr`.
//
// The same narrow channel as the deploy drain and the lesson kill switch
// (src/tui/deploy-drain.ts, src/tui/lessonswitch.ts): one command file written
// as root into the root-sealed `commands/operator/` (`docker exec -u 0`,
// payload on stdin, tmp+mv), then the daemon's own result file read back as the
// receipt. From that sealed directory a pause is the OPERATOR's: it carries no
// expiry and stands until resumed (src/levers.ts), and no session can lift it.
// A file the daemon finds unsealed is served as a session's, which bounds the
// pause; the result's `issuer` says so and this client reports it — it never
// infers acceptance from a successful write.
//
// The cutover wizard (scripts/cutover.sh stage 9) is the first caller: it
// pauses every tracked PR but one before it lifts the drain, so the board's
// first worker round is one PR's, and resumes exactly those PRs afterwards.
import { randomUUID } from "node:crypto";
import { validateCommand, type Command } from "../commands.js";
import type { TuiConfig } from "../config.js";
import type { SshRunner } from "./remote.js";
import {
  commandResultArgv,
  commandWriteArgv,
  commandWriteFailure,
  noReceiptReason,
  outcomeUnknownLine,
  resultReason,
} from "./unwedge.js";
import { resolveLayout } from "./layout.js";
import type { ReviewNowQueue } from "../reviewnow.js";

const REVIEW_NOW_QUEUES: readonly ReviewNowQueue[] = ["queued", "after-round", "covered"];

/** The payloads, read from the daemon's own `Command`: the pause pair, and
 * `review-now` (one PR queued for a human-asked round), which rides the same
 * sealed channel and the same receipt. */
export type PrLeverCommand = Extract<Command, { command: "pause-pr" | "resume-pr" | "review-now" }>;

export interface PrLeverOutcome {
  ok: boolean;
  reason?: string;
  /** No receipt was read, so whether the daemon ran the command is not
   * known — never a refusal. */
  unknown?: true;
  /** Who the daemon decided the writer was. `session` means the operator
   * directory was not sealed: a pause was bounded like a session's. */
  issuer?: "operator" | "session";
  /** The pause's ledger outcome (`unchanged` when it already stood). */
  outcome?: string;
  /** When a bounded pause lapses; absent for the operator's until-resumed one. */
  expires_at?: string;
  /** review-now: whether a round was queued, or the round in flight already
   * covers the request (src/reviewnow.ts `ReviewNowQueue`). Absent when the
   * daemon did not say. */
  queue?: ReviewNowQueue;
}

/** The exact daemon-validated payload; throws on a command the daemon's own
 * validator would refuse from the operator channel. */
export function prLeverPayload(cmd: PrLeverCommand): string {
  const v = validateCommand(cmd, { issuer: "operator" });
  if (!v.ok) throw new Error(v.reason);
  return `${JSON.stringify(cmd, null, 2)}\n`;
}

export function prLeverFileName(now: Date, clientId: string, seq: number): string {
  const ts = now.toISOString().replace(/[:.]/g, "-");
  return `${ts}-cli-prlever-${clientId}-${String(seq).padStart(4, "0")}.json`;
}

export class PrLeverSender {
  private seq = 0;
  private readonly clientId = randomUUID().slice(0, 12);

  constructor(
    private readonly cfg: TuiConfig,
    private readonly ssh: SshRunner,
    private readonly now: () => Date = () => new Date(),
    private readonly sleep: (ms: number) => Promise<void> = (ms) =>
      new Promise((resolve) => setTimeout(resolve, ms)),
  ) {}

  async send(cmd: PrLeverCommand): Promise<PrLeverOutcome> {
    await resolveLayout(this.cfg, this.ssh);
    let payload: string;
    try {
      payload = prLeverPayload(cmd);
    } catch (err) {
      return { ok: false, reason: (err as Error).message };
    }
    const name = prLeverFileName(this.now(), this.clientId, this.seq++);
    const write = await this.ssh(this.cfg.ssh_host, commandWriteArgv(this.cfg, name), {
      stdin: payload,
    });
    // A dropped ssh may have published the file: the receipt decides.
    const failed = commandWriteFailure(write);
    if (failed?.definite) return { ok: false, reason: `command write failed (${failed.reason})` };
    const deadline = this.now().getTime() + this.cfg.msg_timeout_s * 1000;
    while (this.now().getTime() < deadline) {
      await this.sleep(2000);
      const probe = await this.ssh(this.cfg.ssh_host, commandResultArgv(this.cfg, name));
      if (!probe.ok) continue;
      const body = probe.stdout.trim();
      if (body === "" || body === "pending") continue;
      let v: Record<string, unknown>;
      try {
        v = JSON.parse(body) as Record<string, unknown>;
      } catch {
        // A concurrent reader can see the daemon still writing its receipt.
        continue;
      }
      if (typeof v !== "object" || v === null || Array.isArray(v)) continue;
      const issuer =
        v["issuer"] === "operator" || v["issuer"] === "session" ? v["issuer"] : undefined;
      if (v["ok"] !== true)
        return {
          ok: false,
          reason: resultReason(v["reason"], "no reason given"),
          ...(issuer ? { issuer } : {}),
        };
      // Untrusted like the reason: the result sits in a session-writable dir.
      const outcome = typeof v["outcome"] === "string" ? resultReason(v["outcome"], "") : "";
      const expires = typeof v["expires_at"] === "string" ? resultReason(v["expires_at"], "") : "";
      const queue = REVIEW_NOW_QUEUES.find((q) => q === v["queue"]);
      return {
        ok: true,
        ...(issuer ? { issuer } : {}),
        ...(outcome ? { outcome } : {}),
        ...(expires ? { expires_at: expires } : {}),
        ...(queue ? { queue } : {}),
      };
    }
    // No receipt: whether the daemon ran it is not known — never a refusal.
    return { ok: false, unknown: true, reason: noReceiptReason(failed) };
  }
}

/** What the CLI prints for a lever's answer, and its exit code. A pause that
 * came back bounded (the directory unsealed) is a failure: the operator asked
 * for a pause that stands until resumed, and a lapsing one would let the PR's
 * rounds start on their own. */
export function renderPrLever(
  cmd: PrLeverCommand,
  out: PrLeverOutcome,
): { lines: string[]; code: number } {
  const pr = `#${cmd.pr}`;
  if (!out.ok && out.unknown)
    return {
      lines: [
        `? ${cmd.command} ${pr} ${outcomeUnknownLine(out.reason ?? "no daemon result")}`,
        `  the command may have run, or may still — check \`qcr why ${cmd.pr}\` before sending it again`,
      ],
      code: 1,
    };
  if (!out.ok) {
    const lines = [`✖ ${cmd.command} ${pr} refused: ${out.reason ?? "no reason given"}`];
    if (out.issuer === "session")
      lines.push(
        "  the daemon found commands/operator/ UNSEALED (writable by its own uid), so it served the file as a session's — check the directory is root-owned 0755 in the container",
      );
    return { lines, code: 1 };
  }
  if (cmd.command === "resume-pr") return { lines: [`✓ ${pr} resumed`], code: 0 };
  if (cmd.command === "review-now") {
    const what =
      cmd.security && cmd.state_machines
        ? "a security and a state-machine review"
        : cmd.security
          ? "a security review"
          : cmd.state_machines
            ? "a state-machine review"
            : "review";
    // The daemon's word on the queue, never assumed: a PR whose round is in
    // flight absorbs the ask without queueing anything new.
    const head =
      out.queue === "queued"
        ? `✓ ${pr} queued for ${what}`
        : out.queue === "after-round"
          ? `✓ ${pr} queued for ${what} once the round in flight settles (it reviews an older head)`
          : out.queue === "covered"
            ? `✓ ${pr}: the round in flight already reviews this head — no new round queued`
            : `✓ ${pr}: ${what} asked — the daemon did not say whether it queued a round`;
    return {
      lines: [
        `${head}${out.outcome ? ` (${out.outcome})` : ""} — follow it with \`qcr why ${cmd.pr}\` or on the board`,
      ],
      code: 0,
    };
  }
  if (out.issuer !== "operator") {
    return {
      lines: [
        `✖ ${pr} paused, but NOT as the operator's: the daemon bounded it like a session's — lapses ${out.expires_at ?? "(unknown)"}`,
        "  check commands/operator/ is root-owned 0755 in the container (not a symlink), then pause again",
      ],
      code: 1,
    };
  }
  return {
    lines: [
      `✓ ${pr} ${out.outcome === "unchanged" ? "already paused" : "paused"} by the operator until resumed (qcr resume-pr ${cmd.pr})`,
    ],
    code: 0,
  };
}
