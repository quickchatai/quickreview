// What a coding agent's command-line tool must tell us to run a review (ADR 0003):
// one CliAdapter per tool, in adapters/. Types only: nothing here has a runtime side.
//
// Shared code starts the command, serves it our tools, reads its events and keeps
// its spend. An adapter says what is particular to one tool: its arguments, its
// event lines, its login check, its failures, and in one sentence each what it
// cannot do.

import type { ThinkingLevel } from "@quickchatai/pi-quickreview/src/reviewconfig.js";
import type { ProviderErrorKind } from "@quickchatai/pi-quickreview/src/modelerrors.js";

export type Env = Readonly<Record<string, string | undefined>>;

/** What a CLI may be unable to do. Shared code has one stated answer to each.
 * What every engine must do is not in this list: switch its own tools off and take ours,
 * hand the model our message as text, and continue a session by its id. */
export type Capability =
  | "system-prompt" // our instructions in place of its own
  | "effort"
  | "model" // says which model runs when none was named
  | "cost" // dollars, at least at the end of a turn
  | "login-check" // says without a model call whether it is signed in
  | "forget"; // deletes what it kept of a session

export interface CliAdapter {
  /** The host's id in plugins/qcr/render.mjs. */
  readonly id: string;
  /** As a person reads it. */
  readonly name: string;
  /** The executable's name. Shared code finds it (never inside the reviewed code). */
  readonly command: string;
  /** The versions it runs on: ">=A.B.C" or ">=A.B.C <D.E.F". The adapter says in a
   * comment which flag or fix sets the floor. */
  readonly versions: string;
  /** What it cannot do, each with the sentence a person reads. */
  readonly lacks: Readonly<Partial<Record<Capability, string>>>;
  /** Built-in tools it cannot switch off, and what holds each. */
  readonly leftTools: readonly { readonly tool: string; readonly heldBy: string }[];
  /** What of the person's own setup still reaches the model; [] = nothing. */
  readonly reaches: readonly string[];
  /** The levels it takes, weakest first; [] with `lacks.effort`. */
  readonly efforts: readonly ThinkingLevel[];
  /** The longest tool result, in characters, it hands the model whole. */
  readonly toolResultChars: number;
  /** `_meta` it wants on each of our tools. */
  readonly toolMeta?: Readonly<Record<string, unknown>>;
  /** The key of a tools/call `_meta` that carries its own id for the call. */
  readonly callIdKey?: string;
  /** The variables it needs beside the shared allowlist, given what is set: a name, or
   * `PREFIX_*`. Cloud credentials only when that cloud is switched on. */
  passEnv(env: Env): readonly string[];
  /** Where its login lives: fenced off from the reviewer, never opened. */
  credentialPaths(env: Env, home: string): string[];
  /** The variables that name the folder it keeps its sessions in, among those it passes
   * (`passEnv`). They go on a run's record, so that what a killed one left is deleted
   * where it is, whatever they say by then. Absent: none does. */
  readonly keepsIn?: readonly string[];
  /** The names of its login files, when it leaves copies of one beside it (`<name>.…`), or
   * a person may keep a second account in a folder beside its own (`<folder>-…`). What is
   * found there by these names is fenced off too. */
  readonly loginFiles?: readonly string[];
  /** Is it signed in, how, and which model would run (`model`: the person's, or null). No model call. */
  login(run: RunOnce, o: { env: Env; model: string | null }): Promise<CliLogin>;
  /** How to run one turn. Pure. */
  start(turn: CliTurn): CliStart;
  /** A reader for one process's stdout, line by line. */
  reader(): (line: string) => readonly CliEvent[];
  /** Why a process that ended without an `end` event failed; null = not known. */
  failure(exit: CliExit): CliFailure | null;
  /** Delete what the CLI kept of the sessions that ran in `work`. null: nothing is left;
   * else the command the person can run. Absent exactly when `lacks.forget` is there. */
  forget?(run: RunOnce, work: string): Promise<string | null>;
}

/** The command run once, outside any session: a login check, a clean-up. */
export interface RunOnce {
  /** Where `files` are written. The process starts in its empty subfolder `work`. */
  readonly dir: string;
  (
    args: readonly string[],
    o?: { stdin?: string; files?: Readonly<Record<string, string>>; timeoutMs?: number },
  ): Promise<CliExit & { readonly stdout: string }>;
}

export interface CliExit {
  readonly code: number | null;
  readonly signal: string | null;
  /** The last 4,000 characters. */
  readonly stderr: string;
}

export type CliLogin =
  | {
      in: true;
      /** true: a flat plan, the turn costs nothing extra. false: billed. null: it does not say. */
      subscription: boolean | null;
      model: string | null; // null with `lacks.model`
      how: string;
    }
  | { in: false; how: string } // what to do about it
  | { in: "model-needed"; how: string } // signed in, and it runs only with a model named
  | { in: "unknown"; model: string | null; why: string };

export interface CliTurn {
  /** This session's own private folder, never in a checkout. `CliStart.files` go here. */
  readonly dir: string;
  /** `<dir>/work`, where the process starts. Empty, unless the CLI finds its instructions
   * only in the folder it runs in. The same for every turn of the session. */
  readonly work: string;
  readonly model: string | null; // null: the CLI's own default
  readonly effort: ThinkingLevel | null; // already one of `efforts`
  /** "" with `lacks["system-prompt"]`: the instructions then lead the message. */
  readonly systemPrompt: string;
  /** Holds text under review. It must reach the model as it is: no file mention expanded,
   * no command read out of it, never in argv. */
  readonly message: string;
  /** null: one turn, keep nothing. */
  readonly session: { readonly id: string; readonly resume: boolean } | null;
  readonly server: {
    readonly name: "qcr";
    readonly command: string; // absolute
    readonly args: readonly string[];
    readonly env: Readonly<Record<string, string>>;
    readonly tools: readonly string[];
    /** A call may take this long: a `lens_wave` runs for half an hour. */
    readonly callTimeoutMs: number;
  };
  /** Dollars this turn may still spend; null: no limit. */
  readonly capUsd: number | null;
}

export interface CliStart {
  readonly args: readonly string[];
  readonly env?: Readonly<Record<string, string>>;
  /** Relative to `dir`, written 0600 before the start. `work/…` lands where the process starts. */
  readonly files?: Readonly<Record<string, string>>;
  readonly stdin?: string;
}

export interface CliTokens {
  readonly input: number; // without cached input
  readonly output: number;
  readonly cacheRead: number;
  readonly cacheWrite: number;
}

export interface CliCall {
  /** The CLI's id for the call; null when it gives none. */
  readonly id: string | null;
  /** Ours: the bare name (`read`). Not ours: the CLI's name for it. */
  readonly tool: string;
  readonly ours: boolean;
  readonly args: unknown;
}

export type CliEvent =
  /** The CLI began: its session id, and what it says of the run when it does. */
  | {
      type: "session";
      id: string;
      model?: string;
      tools?: readonly Pick<CliCall, "tool" | "ours">[];
    }
  | { type: "delta"; kind: "text" | "thinking"; text: string }
  /** One whole model message, once, with the calls it asks for. A CLI that reports a call
   * on its own line sends a message with that call and no text. */
  | {
      type: "message";
      text: string;
      calls: readonly CliCall[];
      tokens: CliTokens | null;
      failure?: CliFailure;
    }
  | { type: "retry"; attempt: number; failure: CliFailure }
  | { type: "compaction" }
  /** The plan: used up, or a call that now costs money. `text` says that and no more:
   * until when it is used up (`resetsAt`, ms), and how a person can go on, are added. */
  | { type: "limit"; state: "reached" | "billed"; resetsAt?: number; text: string }
  | {
      type: "end";
      /** The model answered to the end. An answer the CLI gave by itself is not ok. */
      ok: boolean;
      text: string;
      failure?: CliFailure;
      /** Ended by `capUsd`. */
      capped?: boolean;
      /** Read only when no message carried any. */
      tokens: CliTokens | null;
      costUsd: number | null; // null = it does not say; never 0 for unknown
      /** Are `tokens` and `costUsd` this turn's, or the whole session's so far? */
      totals: "turn" | "session";
    };

export interface CliFailure {
  readonly kind: ProviderErrorKind;
  readonly text: string;
}
