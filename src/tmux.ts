// A thin tmux wrapper (spec §9: tmux lives inside the container; the local
// build targets the same commands). Every session-manager command — git, tmux,
// pi — goes through the injectable ExecFn (packages/pi-plugin/src/execfn.ts, re-exported here) so
// tests can record invocations instead of spawning anything.
import {
  nodeExec,
  runOrThrow,
  type ExecFn,
  type ExecResult,
} from "@quickchatai/pi-quickreview/src/execfn.js";

export {
  ExecError,
  nodeExec,
  runOrThrow,
  type ExecFn,
  type ExecOpts,
  type ExecResult,
} from "@quickchatai/pi-quickreview/src/execfn.js";

/** `Tmux.listSessionsKnown`'s default bound: a tmux that has not answered by
 * then is killed and read as "could not ask" (null). */
export const LIST_SESSIONS_TIMEOUT_MS = 10_000;

/**
 * Does tmux's stderr say "no server running"? Exactly two answers do:
 * `no server running on <sock>` (a stale socket, ECONNREFUSED) and
 * `error connecting to <sock> (No such file or directory)` (no socket at all).
 * tmux prints the same `error connecting to` prefix for EVERY other connect
 * errno — Permission denied, EAGAIN — and those are "could not ask", never
 * "none alive".
 */
export function isNoTmuxServer(stderr: string): boolean {
  return /no server running|error connecting to .*\(No such file or directory\)/i.test(stderr);
}

/** `;` as a `send-keys -H` key code. */
const SEMICOLON_HEX = "3b";

/**
 * The `send-keys` argument groups that type `text` literally, each one run as
 * its own `send-keys` invocation, in order.
 *
 * tmux parses its argv into a command list, and an argument that ENDS in `;`
 * is the separator between two commands: `send-keys -l -- "x;"` types `x` and
 * the `;` is gone, and a lone `;` types nothing. The backslash escape for that
 * is unescaped once more by newer tmux, so no spelling of a trailing `;`
 * survives every version. A `;` inside the text is plain text; the trailing
 * ones travel as `-H` key codes, which hold no `;` for tmux to split on. `--`
 * ends tmux's options, so text that begins with `-` is text, not flags.
 */
export function literalKeyGroups(text: string): string[][] {
  const body = text.replace(/;+$/, "");
  const groups: string[][] = body.length > 0 ? [["-l", "--", body]] : [];
  const trailing = text.length - body.length;
  if (trailing > 0) groups.push(["-H", ...Array<string>(trailing).fill(SEMICOLON_HEX)]);
  return groups;
}

/** The tmux target of exactly session `name`'s active pane. A bare name is
 * resolved by prefix, then as a pattern, when no session has it exactly, so
 * keys or a capture for a `debug-pr-12` that is gone would land in
 * `debug-pr-123`. `=` makes the match exact; the trailing `:` makes it a
 * target tmux 3.5 takes for a pane too (it rejects a bare `=name` there). */
export function exactPaneTarget(name: string): string {
  return `=${name}:`;
}

/**
 * One `send-keys` invocation, its argv after `tmux`, typing one key group — a
 * `literalKeyGroups` group or a run of tmux key names — into exactly session
 * `name`. Every path that types into a tmux session builds its argv here: the
 * daemon's `Tmux.send`, the board's pi pane (src/tui/remote.ts `sendKeysArgv`)
 * and the companion column (src/tui/sidebar.ts), so a trailing `;` is handled
 * once, by `literalKeyGroups`, for all three.
 */
export function sendKeysArgs(name: string, group: readonly string[]): string[] {
  return ["send-keys", "-t", exactPaneTarget(name), ...group];
}

/** A successful listing's session names, one per non-blank line. */
function sessionNames(stdout: string): string[] {
  return stdout
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
}

export interface TmuxOptions {
  exec?: ExecFn;
  /** Binary name — overridable for the container wrapper. */
  bin?: string;
}

/**
 * Minimal tmux surface used by the session manager. Deliberately tiny: list,
 * has, new, kill, send. Nothing here ever kills a session it did not name.
 */
export class Tmux {
  private readonly exec: ExecFn;
  readonly bin: string;

  constructor(opts: TmuxOptions = {}) {
    this.exec = opts.exec ?? nodeExec;
    this.bin = opts.bin ?? "tmux";
  }

  /** Session names, empty when no tmux server is running. */
  async listSessions(): Promise<string[]> {
    const res = await this.exec(this.bin, ["list-sessions", "-F", "#{session_name}"]);
    if (res.code !== 0) return []; // "no server running on ..." is not an error here
    return sessionNames(res.stdout);
  }

  /**
   * Session names — or null when tmux could not be asked: its binary would
   * not start, it did not answer inside `timeoutMs` (killed), or it failed for
   * any reason but having no server. `listSessions` folds every failure into
   * []; a caller that must never read "could not ask" as "none alive" — the
   * archiver's eligibility — reads this one.
   *
   * Only `isNoTmuxServer`'s two answers mean "no server, so no sessions"
   * (the `rollover.ts` kill reads the same two).
   */
  async listSessionsKnown(timeoutMs = LIST_SESSIONS_TIMEOUT_MS): Promise<string[] | null> {
    let res: ExecResult;
    try {
      res = await this.exec(this.bin, ["list-sessions", "-F", "#{session_name}"], { timeoutMs });
    } catch {
      return null;
    }
    // A negative code is a kill (the timeout) or no exit status at all.
    if (res.code < 0) return null;
    if (res.code !== 0) return isNoTmuxServer(res.stderr) ? [] : null;
    return sessionNames(res.stdout);
  }

  /** Does tmux have `name`? Every failed probe — absent, no server, or one
   * that could not ask (a socket it may not open) — reads as false; a caller
   * that must not read "could not ask" as "gone" reads `listSessionsKnown`. */
  async hasSession(name: string): Promise<boolean> {
    const res = await this.exec(this.bin, ["has-session", "-t", `=${name}`]);
    return res.code === 0;
  }

  /**
   * Detached session running `command` (argv form — no shell interpolation of
   * caller data; tmux itself joins the argv).
   */
  async newSession(
    name: string,
    command: string[],
    opts: { cwd?: string; env?: NodeJS.ProcessEnv } = {},
  ): Promise<void> {
    const args = ["new-session", "-d", "-s", name];
    if (opts.cwd) args.push("-c", opts.cwd);
    args.push(...command);
    await runOrThrow(this.exec, this.bin, args, { env: opts.env, cwd: opts.cwd });
  }

  /** The pid of the session's active pane (the leader of its process group), or
   * undefined when there is no such session. */
  async panePid(name: string): Promise<number | undefined> {
    const res = await this.exec(this.bin, ["list-panes", "-t", `=${name}:`, "-F", "#{pane_pid}"]);
    if (res.code !== 0) return undefined;
    const pid = Number(res.stdout.split("\n")[0]?.trim());
    return Number.isInteger(pid) && pid > 0 ? pid : undefined;
  }

  /** When the session last had client or pane activity, in epoch milliseconds;
   * undefined when tmux does not say. */
  async lastActivityMs(name: string): Promise<number | undefined> {
    const res = await this.exec(this.bin, [
      "display-message",
      "-p",
      "-t",
      `=${name}:`,
      "#{session_activity}",
    ]);
    if (res.code !== 0) return undefined;
    const seconds = Number(res.stdout.trim());
    return Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : undefined;
  }

  async killSession(name: string): Promise<void> {
    await this.exec(this.bin, ["kill-session", "-t", `=${name}`]);
  }

  /** Literal text into the session's active pane; `enter` appends Enter.
   * Target is `=name:` — tmux 3.5 rejects a bare `=name` as a PANE target
   * ("can't find pane"), while the trailing colon keeps exact-match session
   * semantics and resolves to the active window's active pane. */
  async send(name: string, text: string, enter = true): Promise<void> {
    for (const group of literalKeyGroups(text))
      await runOrThrow(this.exec, this.bin, sendKeysArgs(name, group));
    if (enter) await runOrThrow(this.exec, this.bin, sendKeysArgs(name, ["Enter"]));
  }
}
