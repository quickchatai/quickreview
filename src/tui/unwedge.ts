// Unwedge — the operator's one-key recovery for a PR whose round is
// stuck, driven from the board instead of from the overseer's pane.
//
// WHY THIS IS A WRITE CHANNEL AT ALL. The board is otherwise read-only over
// ssh, and that property is worth keeping; this is a deliberate, narrow
// exception (the operator can always unwedge from the board, docs/tui.md). The alternative — typing into the overseer's pi — makes the lever
// depend on an LLM turn, which fails exactly when things are already stuck.
//
// WHAT IT IS NOT. It writes ONE validated command file into the root-owned
// operator directory under the daemon's existing `commands/` dir
// (`operatorCommandDirFor`) and then reads the result the daemon writes back.
// It does not touch GitHub, does not go near the MutationGate, and cannot
// invent a command: the payload is built here from a fixed shape, and
// `src/commands.ts` re-validates it against the same strict schema every
// other writer faces. The `local`-dir Slack BELT (a session's command filed
// while a non-owner Slack turn is being served is refused) does not apply to
// it: a SEALED operator file is the human at the terminal, never a Slack
// turn's, so it runs whatever turn is live. A file whose seal does not hold is
// served as a session's, and the belt applies to it as to any other
// (`CommandWatcher.handleFile`; tests/levers.test.ts pins both).
//
// Two commands, both already in the whitelist:
//   `rerun-round`     — cancel the running round and re-queue (the default).
//   `restart-session` — the same, plus kill the tmux session first, for a
//                       session that is genuinely wedged rather than idle.
import { randomUUID } from "node:crypto";
import type { TuiConfig } from "../config.js";
import type { App } from "./app.js";
import { sanitizeText } from "./paint.js";
import type { RemoteResult, SshRunner } from "./remote.js";
import { remoteSandboxRoot, resolveLayout } from "./layout.js";
import { operatorCommandWriteScriptAt } from "../operatorwrite.js";

/** The commands this channel may produce. Deliberately a closed set: the
 * daemon's whitelist is the authority, and this is the narrower subset that
 * makes sense as a keystroke on a stuck PR. */
export type UnwedgeCommand = "rerun-round" | "restart-session";

/** The daemon's command root: results land in `<root>/results/`. */
export function commandDirFor(cfg: TuiConfig): string {
  return `${remoteSandboxRoot(cfg)}/commands`;
}

/**
 * The OPERATOR's command directory. Everything this module and
 * `qcr drain` write goes here, and it is what makes an operator-issued lever
 * structurally different from a session-issued one: the directory is created
 * and written as ROOT (`docker exec -u 0`), mode 0755, and the daemon — which
 * runs as the same uid every pi session runs as — can read it but not write
 * into it. A session therefore cannot put a file here, and the daemon treats
 * a file here as the operator's only when that seal holds (`operatorSealVerdict`
 * in `src/commands.ts`). The overseer's own commands keep landing in the
 * daemon-owned `commands/` beside it, where every drain and pause is bounded.
 */
export function operatorCommandDirFor(cfg: TuiConfig): string {
  return `${commandDirFor(cfg)}/operator`;
}

/** A command file's name: the stamp, then — when given — the sender's own
 * id, then its sequence. Two senders each count from zero, so a sender that
 * shares the operator directory with another names itself: two commands in
 * one millisecond never land on one path (and never share one result). */
export function commandFileName(now: Date, seq: number, client?: string): string {
  const ts = now.toISOString().replace(/[:.]/g, "-");
  return `${ts}-tui-${client ? `${client}-` : ""}${String(seq).padStart(4, "0")}.json`;
}

/**
 * The in-container shell that writes one operator command file as root.
 * Refuses when the daemon's `commands/` root does not exist yet (creating it
 * as root would leave the daemon unable to write its own results, and a
 * daemon that has never booted cannot answer anyway) and when the operator
 * directory is a SYMLINK: `commands/` itself is the daemon's, so a session
 * could plant `operator` there ahead of the operator.
 *
 * A path check alone is not enough, because `commands/` is writable by every
 * session: it can rename the checked directory away and put a link in its
 * place between any two root commands, and every later command that names
 * the PATH would follow it (`chmod` does; only `chown -h` does not). So the
 * script `cd`s in, proves the directory it is standing in IS the configured
 * one (`pwd -P`, which resolves the directory it holds, not the name), and
 * from then on names only `.` and bare entries — a rename or a swap after
 * that moves nothing root touches. A real directory a session pre-made is
 * taken over (`chown 0:0` + `0755` is what makes it the operator's, whoever
 * created it), but it keeps its entries: a link planted at the temp name
 * would carry root's write anywhere, and a link planted at the final name
 * to a directory would make `mv` move the file INTO that directory, so both
 * names are removed first — after the takeover, when no session can put
 * either back. The expected directory is the PHYSICAL `commands/` (resolved
 * once, up front) plus `/operator`, so an install whose sandbox root sits
 * behind a symlink still writes, while a swapped `operator/` still refuses. The file's own mode is set
 * explicitly rather than left to the exec's umask, because the daemon's seal
 * check (`operatorSealVerdict`) reads both; that check also `lstat`s the
 * directory, so a link the script did not catch is still no seal there.
 *
 * `drainManualCommand` (cli.ts) prints this script inside a double-quoted
 * ssh argument and escapes it for that; run it, don't only read it
 * (`tests/levers.test.ts`).
 */
export function operatorCommandWriteScript(cfg: TuiConfig, name: string): string {
  return operatorCommandWriteScriptAt(commandDirFor(cfg), name);
}

/** argv for the atomic command write. The payload rides STDIN, never the
 * command line: nothing about the request can be shell-interpreted, and the
 * tmp+mv means the watcher never sees a half-written file (its own writes use
 * the same idiom). `-u 0` is the operator seal — see `operatorCommandDirFor`. */
export function commandWriteArgv(cfg: TuiConfig, name: string): string[] {
  return [
    ...(cfg.sudo_docker ? ["sudo"] : []),
    "docker",
    "exec",
    "-i",
    "-u",
    "0",
    cfg.container,
    "sh",
    "-c",
    operatorCommandWriteScript(cfg, name),
  ];
}

/** The `reason` of a daemon result file, made safe to paint. Every result
 * this channel reads sits in `<commands>/results/` — operator results
 * included (commands.ts writes them to the parent results dir) — and that
 * dir is writable by the session uid, so the text is untrusted: no control
 * byte may reach the operator's terminal (ESC/CSI/OSC would repaint or
 * forge the frame), and no newline may split a one-line notice. Shared by
 * every reader of that dir (unwedge, deploy drain, issue sink). */
export function resultReason(value: unknown, fallback: string): string {
  const text = sanitizeText(String(value ?? fallback))
    .replace(/\s+/g, " ")
    .trim();
  return text === "" ? fallback : text;
}

/** What a failed command write proves. The write script's own refusal (any
 * exit code but ssh's 255: no commands dir, a symlinked operator dir) is
 * `definite` — nothing was published. A transport failure (ssh exit 255, a
 * timeout or spawn error: no exit code) can land after the remote rename
 * published the file, so it is no proof of non-delivery: the caller still
 * reads the daemon's receipt, and says the outcome is unknown when none comes.
 * Undefined for a write that succeeded. The reason is the last stderr line,
 * made safe to paint. */
export function commandWriteFailure(
  write: RemoteResult,
): { definite: boolean; reason: string } | undefined {
  if (write.ok) return undefined;
  const why = write.stderr.trim().split("\n").at(-1) ?? "";
  return {
    definite: write.code !== null && write.code !== 255,
    reason: resultReason(why, `exit ${write.code ?? "?"}`),
  };
}

const UNKNOWN_HEAD = "outcome unknown — ";

/** Why a command has no answer at the deadline: the daemon's silence (the
 * caller may word it for its channel), or — after a write that was never
 * confirmed — an outcome nobody knows. */
export function noReceiptReason(
  unconfirmed: { reason: string } | undefined,
  silence = "no result before timeout (daemon down?)",
): string {
  return unconfirmed === undefined
    ? silence
    : `${UNKNOWN_HEAD}the command write was not confirmed (${unconfirmed.reason}) and no result came before timeout`;
}

/** The headline a sender's `unknown` outcome renders as: `outcome unknown:
 * <why>`, the phrase said once though noReceiptReason's own text opens with
 * it. */
export function outcomeUnknownLine(reason: string): string {
  return `outcome unknown: ${reason.startsWith(UNKNOWN_HEAD) ? reason.slice(UNKNOWN_HEAD.length) : reason}`;
}

/** argv reading the daemon's result file for a command, or `pending`. */
export function commandResultArgv(cfg: TuiConfig, name: string): string[] {
  const dir = commandDirFor(cfg);
  const base = name.replace(/\.json$/, "");
  return [
    ...(cfg.sudo_docker ? ["sudo"] : []),
    "docker",
    "exec",
    cfg.container,
    "sh",
    "-c",
    `if [ -f '${dir}/results/${base}.result.json' ]; then cat '${dir}/results/${base}.result.json'; else echo pending; fi`,
  ];
}

/** The command payload. Built here rather than accepted from a caller, so a
 * malformed or unexpected command cannot be produced by this module at all. */
export function commandPayload(command: UnwedgeCommand, pr: number): string {
  return `${JSON.stringify({ command, pr }, null, 2)}\n`;
}

export type UnwedgeState = "pending" | "done" | "failed";

export interface UnwedgeSender {
  send(
    command: UnwedgeCommand,
    pr: number,
    onState: (state: UnwedgeState, label: string) => void,
  ): Promise<void>;
}

export class CommandFileSender implements UnwedgeSender {
  private seq = 0;
  private readonly clientId = `unwedge-${randomUUID().slice(0, 8)}`;

  constructor(
    private readonly cfg: TuiConfig,
    private readonly ssh: SshRunner,
    private readonly now: () => Date = () => new Date(),
    private readonly sleep: (ms: number) => Promise<void> = (ms) =>
      new Promise((r) => setTimeout(r, ms)),
  ) {}

  async send(
    command: UnwedgeCommand,
    pr: number,
    onState: (state: UnwedgeState, label: string) => void,
  ): Promise<void> {
    await resolveLayout(this.cfg, this.ssh);
    if (!Number.isInteger(pr) || pr <= 0) {
      onState("failed", `✖ ${command} refused (bad PR number)`);
      return;
    }
    const name = commandFileName(this.now(), this.seq++, this.clientId);
    onState("pending", `→ ${command} #${pr} pending…`);
    const write = await this.ssh(this.cfg.ssh_host, commandWriteArgv(this.cfg, name), {
      stdin: commandPayload(command, pr),
    });
    // A transport failure (ssh exit 255, a timeout or spawn error: no exit
    // code) can land after the remote rename published the file, so it is not
    // proof of non-delivery: the result is still read, and the final notice
    // says the write was unconfirmed. The write script's own refusal (no
    // commands dir, a symlinked operator dir: any other exit code) is
    // definite — the operator acts on which (commandWriteFailure).
    const failed = commandWriteFailure(write);
    if (failed?.definite) {
      onState("failed", `✖ ${command} #${pr} failed (write failed: ${failed.reason})`);
      return;
    }
    // Read the daemon's own verdict on the request rather than assuming the
    // write was the outcome. A refusal (tier belt, unknown PR) is a real
    // answer and the operator must see it, not a silent success.
    const deadline = this.now().getTime() + this.cfg.msg_timeout_s * 1000;
    // The daemon writes its result in place, so a read can land mid-write: an
    // unreadable result is read again until the deadline, and only then said.
    let unreadable = false;
    while (this.now().getTime() < deadline) {
      await this.sleep(2000);
      const probe = await this.ssh(this.cfg.ssh_host, commandResultArgv(this.cfg, name));
      if (!probe.ok) continue;
      const body = probe.stdout.trim();
      if (body === "pending" || body === "") continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(body);
      } catch {
        unreadable = true;
        continue;
      }
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
        unreadable = true;
        continue;
      }
      unreadable = false;
      const result = parsed as { ok?: unknown; reason?: unknown; cancelled_rounds?: unknown };
      if (result.ok === true) {
        const cancelled = Array.isArray(result.cancelled_rounds)
          ? result.cancelled_rounds.length
          : 0;
        onState(
          "done",
          `✓ ${command} #${pr}${cancelled > 0 ? ` — ${cancelled} round(s) cancelled` : ""}`,
        );
        return;
      }
      onState(
        "failed",
        `✖ ${command} #${pr} refused (${resultReason(result.reason, "no reason given")})`,
      );
      return;
    }
    if (failed !== undefined) {
      onState(
        "failed",
        `✖ ${command} #${pr} outcome unknown (write failed: ${failed.reason}; no result found)`,
      );
      return;
    }
    onState(
      "failed",
      unreadable
        ? `✖ ${command} #${pr} failed (unreadable result)`
        : `✖ ${command} #${pr} — no result (daemon down?)`,
    );
  }
}

/** Bind the board's `u` key to the command channel. Same shape as
 * `installMessageHooks`: the sender is injectable so tests never spawn ssh. */
export function installUnwedgeHooks(app: App, sender?: UnwedgeSender): void {
  const s = sender ?? new CommandFileSender(app.cfg, app.ssh);
  app.hooks.unwedge = (pr, theApp) => {
    void s.send("rerun-round", pr, (_state, label) => theApp.notice(label));
  };
}
