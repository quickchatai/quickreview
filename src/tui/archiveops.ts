// The operator's archive verbs client — `qcr archive run` and
// `qcr archive restore <pr>`.
//
// The same channel as the lesson kill switch (src/tui/lessonswitch.ts): ONE
// command file written AS ROOT into the root-sealed `commands/operator/`
// (`docker exec -u 0`, payload on stdin, tmp+mv), then the daemon's own result
// file read back as the receipt. The two commands validate ONLY from that
// sealed directory (src/commands.ts `OPERATOR_COMMANDS`): a file the daemon
// finds unsealed is served as a session's and refused, and the result says
// so — this client never infers anything from a successful write.
//
// The daemon answers within OPERATOR_WAIT_MS (a tick or a restore still
// running then says `done: false` and goes on), so the client waits that
// long plus the usual message timeout.
//
// Three kinds of "not ok", told apart because the operator acts on which: a
// REFUSAL (the daemon, or the write script, turned the command down before
// anything ran), a FAILURE (the daemon ran it and it stopped part-way — its
// receipt says what it did), and an UNKNOWN outcome (no receipt was read: a
// write whose transport failed may still have published the file, and a
// published file the daemon has not answered may still be served).
import { randomUUID } from "node:crypto";
import { validateCommand, type Command } from "../commands.js";
import type { TuiConfig } from "../config.js";
import {
  OPERATOR_WAIT_MS,
  storeEntries,
  backlogPhrase,
  dbPhrase,
  filesPhrase,
  readArchiveRunFigures,
  storePhrase,
} from "../archive/status.js";
import type { SshRunner } from "./remote.js";
import { commandResultArgv, commandWriteArgv, resultReason } from "./unwedge.js";
import { resolveLayout } from "./layout.js";

/** The archive verbs' payloads, read from the daemon's own `Command`. */
export type ArchiveOpCommand = Extract<Command, { command: "archive-run" | "archive-restore" }>;

export interface ArchiveOpOutcome {
  ok: boolean;
  reason?: string;
  /** No receipt was read, so whether the daemon ran the command is not
   * known — never a refusal. */
  unknown?: true;
  /** Who the daemon decided the writer was. `session` means the operator
   * directory was NOT sealed and the command was refused. */
  issuer?: "operator" | "session";
  /** The daemon's result file, as it wrote it (the verb's own fields). */
  result?: Record<string, unknown>;
}

/** The exact daemon-validated payload; throws on a command the daemon's own
 * validator would refuse from the operator channel. */
export function archiveOpPayload(cmd: ArchiveOpCommand): string {
  const v = validateCommand(cmd, { issuer: "operator" });
  if (!v.ok) throw new Error(v.reason);
  return `${JSON.stringify(cmd, null, 2)}\n`;
}

export function archiveOpFileName(now: Date, clientId: string, seq: number): string {
  const ts = now.toISOString().replace(/[:.]/g, "-");
  return `${ts}-cli-archive-${clientId}-${String(seq).padStart(4, "0")}.json`;
}

/** How long the client waits for the daemon's answer. */
export function archiveOpTimeoutMs(cfg: Pick<TuiConfig, "msg_timeout_s">): number {
  return OPERATOR_WAIT_MS + cfg.msg_timeout_s * 1000;
}

export class ArchiveOpSender {
  private seq = 0;
  private readonly clientId = randomUUID().slice(0, 12);

  constructor(
    private readonly cfg: TuiConfig,
    private readonly ssh: SshRunner,
    private readonly now: () => Date = () => new Date(),
    private readonly sleep: (ms: number) => Promise<void> = (ms) =>
      new Promise((resolve) => setTimeout(resolve, ms)),
  ) {}

  async send(cmd: ArchiveOpCommand): Promise<ArchiveOpOutcome> {
    await resolveLayout(this.cfg, this.ssh);
    let payload: string;
    try {
      payload = archiveOpPayload(cmd);
    } catch (err) {
      return { ok: false, reason: (err as Error).message };
    }
    const name = archiveOpFileName(this.now(), this.clientId, this.seq++);
    const write = await this.ssh(this.cfg.ssh_host, commandWriteArgv(this.cfg, name), {
      stdin: payload,
    });
    // A transport failure (ssh exit 255, a timeout or spawn error: no exit
    // code) can land after the remote rename published the file, so it is not
    // proof of non-delivery: the receipt is still read. The write script's
    // own refusal (any other exit code) is definite — nothing was published.
    let unconfirmed: string | undefined;
    if (!write.ok) {
      const why = resultReason(write.stderr, `exit ${write.code ?? "?"}`);
      if (write.code !== null && write.code !== 255)
        return { ok: false, reason: `command write failed (${why})` };
      unconfirmed = why;
    }
    const deadline = this.now().getTime() + archiveOpTimeoutMs(this.cfg);
    while (this.now().getTime() < deadline) {
      await this.sleep(2000);
      const probe = await this.ssh(this.cfg.ssh_host, commandResultArgv(this.cfg, name));
      if (!probe.ok) continue;
      const body = probe.stdout.trim();
      if (body === "" || body === "pending") continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(body);
      } catch {
        // A concurrent reader can see the daemon still writing its receipt.
        continue;
      }
      // Valid JSON is not yet a receipt: anything but an object is unreadable.
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
        return { ok: false, reason: "unreadable daemon result" };
      const v = parsed as Record<string, unknown>;
      const issuer =
        v["issuer"] === "operator" || v["issuer"] === "session" ? v["issuer"] : undefined;
      if (v["ok"] !== true)
        return {
          ok: false,
          reason: resultReason(v["reason"], "no reason given"),
          ...(issuer ? { issuer } : {}),
          result: v,
        };
      return { ok: true, ...(issuer ? { issuer } : {}), result: v };
    }
    return unconfirmed !== undefined
      ? {
          ok: false,
          unknown: true,
          reason: `the command write was not confirmed (${unconfirmed}) and no daemon result came back`,
        }
      : {
          ok: false,
          unknown: true,
          reason: "no result before timeout (daemon down, or the operator channel busy?)",
        };
  }
}

const str = (v: unknown): string | null => (typeof v === "string" ? v : null);
const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);

/** One line of untrusted text (the result file sits in a dir sessions can
 * write): no control bytes, one line. */
const safe = (v: unknown, fallback: string): string => resultReason(v, fallback);

/** A line for the operator's terminal: the daemon's strings sit in a dir the
 * sessions can write, so no control byte reaches the terminal. */
const clean = (line: string): string => line.replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ");

/** The daemon's figures under a tick's headline: backlog, db, files, stores
 * — or one line saying they could not be read whole (never a guess). */
function runFigureLines(r: Record<string, unknown>): string[] {
  const figures = readArchiveRunFigures(r);
  if (!figures)
    return ["  the daemon's figures could not be read whole — see `qcr archive status`"];
  const lines: string[] = [];
  const view = { ...figures, plan_at: null };
  lines.push(`  ${backlogPhrase(view)}`);
  const db = dbPhrase(view);
  if (db) lines.push(`  ${db}`);
  const files = filesPhrase(view);
  if (files) lines.push(`  ${files}`);
  for (const [label, st] of storeEntries(figures.stores)) {
    const line = storePhrase(label, st);
    if (line) lines.push(`  ${line}`);
  }
  return lines;
}

/** What `qcr archive run|restore` prints for the daemon's answer. */
export function renderArchiveOp(cmd: ArchiveOpCommand, out: ArchiveOpOutcome): string[] {
  const lines: string[] = [];
  const r = out.result ?? {};
  if (!out.ok) {
    const reason = out.reason ?? "no reason given";
    if (out.unknown) {
      lines.push(`? outcome unknown: ${reason}`);
      lines.push(
        "  the command may have run, or may still — see `qcr archive status` before sending it again",
      );
      return lines.map(clean);
    }
    // `done: true` on a failed receipt: the daemon RAN the verb and it
    // stopped part-way, so what it already did is real and is said.
    if (r["done"] === true) {
      if (cmd.command === "archive-restore") {
        lines.push(`✖ pr-${cmd.pr} restore FAILED after it started: ${reason}`);
        lines.push(
          `  ${num(r["restored"]) ?? "?"} file(s) put back before it stopped, ${num(r["present"]) ?? "?"} already present — see \`qcr archive status\``,
        );
      } else {
        lines.push(`✖ tick FAILED (mode ${safe(r["mode"], "?")}): ${reason}`);
        lines.push(...runFigureLines(r));
      }
      return lines.map(clean);
    }
    lines.push(`✖ refused: ${reason}`);
    if (out.issuer === "session")
      lines.push(
        "  the daemon found commands/operator/ UNSEALED (writable by its own uid), so it served the file as a session's — check the directory is root-owned 0755 in the container",
      );
    return lines;
  }
  if (r["done"] === false) {
    lines.push(`… ${safe(r["note"], "still running — see `qcr archive status`")}`);
    return lines;
  }
  if (cmd.command === "archive-run") {
    const state = str(r["state"]) ?? "unknown";
    const held = str(r["held_reason"]);
    const until = str(r["held_until"]);
    lines.push(
      `✓ tick ran (mode ${safe(r["mode"], "?")}) — ${state === "held" ? `HELD (${safe(held, "reason unknown")})${until ? ` until ${safe(until, "?")}` : ""}` : state}` +
        `${r["planned"] === true ? "; plan recomputed" : ""}`,
    );
    lines.push(...runFigureLines(r));
    return lines.map(clean);
  }
  const outcome = str(r["outcome"]);
  if (outcome === "none") {
    lines.push(`• nothing restored: ${safe(r["note"], "no archive to restore")}`);
    return lines;
  }
  const restored = num(r["restored"]);
  const present = num(r["present"]);
  const differs = Array.isArray(r["live_differs"]) ? r["live_differs"].length : 0;
  lines.push(
    `✓ pr-${cmd.command === "archive-restore" ? cmd.pr : "?"} restored — ${restored ?? "?"} file(s) back, ${present ?? "?"} already present` +
      (differs > 0 ? `, ${differs} differing live file(s) left as found` : ""),
  );
  return lines;
}
