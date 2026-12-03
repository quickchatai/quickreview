// What an operator command write's outcome is, for every sender of one: the
// TUI's levers (src/tui/unwedge.ts and its siblings), `qcr drain`, and the
// onboarding wizard's proof round (src/onboard/steps/proof.ts). A module of
// its own, with only the text sanitizer beside it, so the wizard shares the
// one rule without reaching the TUI's module graph (src/tui/unwedge.ts
// re-exports it for the TUI's senders).
import { sanitizeText } from "./tui/paint.js";

/** A finished command write, as a remote runner reports it: `code` is null
 * when the process gave none (a timeout, a spawn error). */
export interface CommandWrite {
  ok: boolean;
  stderr: string;
  code: number | null;
  /** A runner that keeps a numeric `code` for a process that gave none (the
   * onboarding runners' ProcessResult, src/onboard/engine.ts, keeps 1) says
   * so in one of these instead: its deadline stopped the write, or the write
   * ended with no exit code of its own. Either reads as a null `code`. */
  timedOut?: true;
  noExitCode?: true;
  /** The runner refused before running the write at all (the TUI's runner
   * with no ssh host): nothing was sent, whatever `code` says. */
  notRun?: true;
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
 * `definite` — nothing was published — and so is the runner's refusal to run
 * it at all (`notRun`: no ssh host), whose remedy is the setting its stderr
 * names. A transport failure (ssh exit 255, a
 * timeout or spawn error: no exit code, or a runner's flag saying so) can
 * land after the remote rename published the file, so it is no proof of
 * non-delivery: the caller still reads the daemon's receipt, and says the
 * outcome is unknown when none comes. Undefined for a write that succeeded.
 * The reason is the last stderr line, made safe to paint. */
export function commandWriteFailure(
  write: CommandWrite,
): { definite: boolean; reason: string } | undefined {
  if (write.ok) return undefined;
  const why = write.stderr.trim().split("\n").at(-1) ?? "";
  const code = write.timedOut === true || write.noExitCode === true ? null : write.code;
  return {
    definite: write.notRun === true || (code !== null && code !== 255),
    reason: resultReason(why, `exit ${code ?? "?"}`),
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
