// A fake CLI put on disk: an executable of its own in a new folder, the script it
// plays, and the journal of what each start of it saw (play.mjs).
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { ProviderErrorKind } from "@quickchatai/pi-quickreview/src/modelerrors.js";
import type { CliTokens } from "../../../src/engine/cli/contract.js";

/** One thing the model or the machine does. Several fields in one step happen in the
 * order they stand in here. */
export interface FakeStep {
  /** Milliseconds to wait first. */
  wait?: number;
  /** A line as it is, garbage included. */
  print?: string;
  /** A piece of a message, while it is written. */
  delta?: string;
  /** A model call that failed and is tried again. */
  retry?: ProviderErrorKind;
  /** It shortens its context. */
  compact?: true;
  /** The plan is used up, or now bills. */
  limit?: "reached" | "billed";
  resetsAt?: number;
  /** An answer of the CLI's own, without the model. */
  local?: string;
  /** A model message, with the calls it asks for. A `stray` one is of a tool that is
   * not ours: the CLI runs it itself. */
  say?: string;
  call?: readonly { tool: string; args?: Record<string, unknown>; stray?: true }[];
  /** End with this code in the middle of the message, its calls begun. */
  cut?: number;
  tokens?: CliTokens;
  /** What the message cost. Default one cent. */
  usd?: number;
  /** A message that costs this much, or all the start was given. */
  spend?: number | "all";
  /** The turn fails so, in the CLI's own way. */
  fail?: ProviderErrorKind;
  text?: string;
  /** Go on for ever; `deaf`: through SIGINT and SIGTERM too. */
  hang?: true | "deaf";
  /** End here with this code and no closing word. */
  exit?: number;
  stderr?: string;
}

export interface FakeScript {
  /** Only for a start whose message holds this. */
  when?: string;
  /** The CLI does not start the tool server. */
  server?: false;
  /** Tools of its own that it offers the model. */
  offers?: readonly string[];
  /** Whether its closing figures are the turn's or the whole session's. */
  figures?: "turn" | "session";
  /** Its process stays after its closing word, until it is stopped. */
  stays?: true;
  steps: readonly FakeStep[];
}

/** What one start saw. */
export interface FakeStart {
  kind: "version" | "login" | "forget" | "turn" | "other";
  pid: number;
  serverPid?: number;
  argv: string[];
  env: Record<string, string>;
  cwd: string;
  signals: string[];
  /** Its folder was on the caller's record when it started. */
  recorded: boolean;
  /** Of a clean-up: the folder to forget. */
  work?: string;
  /** The message as the model reads it; null when the CLI took it for a command. */
  message?: string | null;
  systemPrompt?: string | null;
  model?: string | null;
  effort?: string | null;
  capUsd?: number | null;
  /** The CLI's own id of the session, and the messages it already held. */
  id?: string;
  heard?: string[];
  served?: { name: string; description: string; inputSchema: unknown; _meta?: unknown }[];
  results: { tool: string; args: Record<string, unknown>; isError: boolean; text: string }[];
  /** Dollars this start has cost so far. */
  spent?: number;
  /** It waits, and goes on only when it is let or stopped. */
  hangs?: boolean;
}

export interface FakeState {
  version?: string;
  /** What its login check says; `in: false` signs it out. */
  login?: { in: boolean; [more: string]: unknown };
  /** The model it runs when none is named. */
  model?: string;
  /** false: it refuses to forget. */
  forgets?: boolean;
  /** Each start that is asked to forget waits while this is true. */
  forgetsSlowly?: boolean;
  /** The folder of the caller's records, for `recorded`. */
  records?: string;
}

export interface FakeInstall {
  readonly exe: string;
  /** What the next starts play, in order; the last one goes on being played. */
  plays(...scripts: FakeScript[]): void;
  /** Change the state of the machine it stands on. */
  is(state: FakeState): void;
  /** Every start so far, in order, or those of one kind. */
  starts(kind?: FakeStart["kind"]): FakeStart[];
  /** The folders of the sessions it still keeps. */
  keeps(): string[];
}

/** Put the fake whose voice is `module` (a file in this folder) into the new folder
 * `dir`, as an executable named `command`. `build` picks one of the voice's builds. */
export function installFake(
  dir: string,
  o: { module: string; command: string; build?: string },
): FakeInstall {
  const home = join(dir, "home");
  const bin = join(dir, "bin");
  mkdirSync(home, { recursive: true });
  mkdirSync(bin, { recursive: true });
  const exe = join(bin, o.command);
  const voice = pathToFileURL(join(import.meta.dirname, o.module)).href;
  const args = [home, o.build ?? null].map((a) => JSON.stringify(a)).join(", ");
  writeFileSync(
    exe,
    `#!${process.execPath}\nimport(${JSON.stringify(voice)}).then((m) => m.main(${args}));\n`,
    { mode: 0o755 },
  );
  let state: FakeState = {};
  const json = (path: string): unknown => JSON.parse(readFileSync(path, "utf8"));
  const list = (path: string): string[] => (existsSync(path) ? readdirSync(path) : []);
  return {
    exe,
    plays(...scripts) {
      for (const f of list(home))
        if (f.startsWith("used-")) rmSync(join(home, f), { recursive: true });
      writeFileSync(join(home, "scripts.json"), JSON.stringify(scripts));
    },
    is(more) {
      state = { ...state, ...more };
      // Moved into place: a start may be reading it.
      writeFileSync(join(dir, "state.json"), JSON.stringify(state));
      renameSync(join(dir, "state.json"), join(home, "state.json"));
    },
    starts(kind) {
      const all = list(join(home, "starts"))
        .sort((a, b) => Number(a) - Number(b))
        .map((n) => join(home, "starts", n, "seen.json"))
        // A folder with no file yet: that start is a moment old.
        .filter((file) => existsSync(file))
        .map((file) => json(file) as FakeStart);
      return kind === undefined ? all : all.filter((s) => s.kind === kind);
    },
    keeps: () =>
      list(join(home, "sessions")).flatMap((f) => {
        try {
          return [(json(join(home, "sessions", f)) as { work: string }).work];
        } catch {
          // forgotten between the two looks
          return [];
        }
      }),
  };
}
