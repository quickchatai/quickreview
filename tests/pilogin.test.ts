// pi's own /login, typed for the person (src/pilogin.ts `loginInPi`): the
// script runs under sh against a fake tmux on PATH that draws pi's screens as
// pi 1.4.0 does (an input box between two editor borders, and every selection
// menu drawn inside that box) and logs every key it is sent. No pi, no
// terminal, no network.
//
//   - the keys go in once, Enter until pi takes them, and no key at all once a
//     menu is up, whatever its title: an Enter on a provider's method menu
//     picks its default, a browser login, and a key loop opened one per poll;
//   - pi starts with --no-approve, so a project folder is never trusted and
//     never stops the login at pi's trust prompt;
//   - with no terminal to attach to, the tmux session is ended, not left
//     running pi where nobody can reach it; a pi that is already gone ends
//     the wait at once.
import { describe, expect, it } from "vitest";
import { execFile } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { loginInPi } from "../src/pilogin.js";

const exec = promisify(execFile);

// The fake tmux. Screens, in pi's order: starting (no borders yet, two polls),
// the empty input box, the keys typed (the first Enter only accepts the
// autocomplete), the keys still shown for 0.6 s after the Enter that submits
// them (a slow box), the menu, and what a pick on the menu leads to. An Enter
// on the menu, or while it is being drawn, logs "picked" — the browser tab of
// the bug. PAD is pi's editorPaddingX; DEAD a pi that exited at once; STUCK a
// pi that never takes the keys.
const FAKE_TMUX = `#!/bin/sh
D="$(dirname "$0")"
log() { echo "$*" >> "$D/log"; }
border() { echo "────────────────────────────────────────"; }
cmd="$1"; shift
case "$cmd" in
  new-session)
    shift 3; log "start $*"; printf '%s\\n' "$@" > "$D/argv"; echo 0 > "$D/polls"
    if [ -n "$DEAD" ]; then echo dead > "$D/state"; else echo start > "$D/state"; fi;;
  has-session) [ "$(cat "$D/state")" != dead ];;
  capture-pane)
    echo x >> "$D/captures"
    st=$(cat "$D/state")
    [ "$st" = dead ] && exit 1
    echo " pi v1.4.0"
    case "$st" in
      start) n=$(($(cat "$D/polls") + 1)); echo $n > "$D/polls"; [ $n -ge 2 ] && echo empty > "$D/state";;
      empty) border; echo "$PAD"; border;;
      typed|accepted|submitting) border; printf '%s%s\\n' "$PAD" "$(cat "$D/keys")"; border; echo " → openai-codex  OpenAI Codex";;
      menu) border; echo; echo " $MENU"; echo; echo " → Browser login (default)"; echo; border;;
      picked) border; echo " Opening your browser…"; border;;
    esac;;
  send-keys)
    [ "$1" = -t ] && shift 2
    st=$(cat "$D/state")
    if [ "$1" = -l ]; then
      log "type $2"; [ "$st" = empty ] && { printf '%s\\n' "$2" > "$D/keys"; echo typed > "$D/state"; }
    else
      log "enter"
      case "$st" in
        typed) [ -z "$STUCK" ] && echo accepted > "$D/state";;
        accepted)
          echo submitting > "$D/state"
          (sleep 0.6; [ "$(cat "$D/state")" = submitting ] && echo menu > "$D/state") >/dev/null 2>&1 &;;
        submitting|menu) log picked; echo picked > "$D/state";;
      esac
    fi;;
  attach)
    log attach
    # DETACH=n: the first n attaches end in a detach (Ctrl-b d), pi still
    # running; then pi quits while attached and its session ends.
    # REATTACH_RC: what an attach after the first exits with.
    n=$(($(cat "$D/attaches" 2>/dev/null || echo 0) + 1)); echo $n > "$D/attaches"
    rc="\${ATTACH_RC:-0}"; [ "$n" -gt 1 ] && rc="\${REATTACH_RC:-$rc}"
    [ "$rc" = 0 ] || exit "$rc"
    if [ "$n" -le "\${DETACH:-0}" ]; then log detached; else echo dead > "$D/state"; log quit; fi
    exit 0;;
  kill-session) log kill; echo dead > "$D/state";;
esac
`;

const PI = "/opt/qcr/node_modules/.bin/pi";

async function runLogin(
  provider: string | undefined,
  menu: string,
  env: Record<string, string> = {},
  opts: { pi?: string; agentDir?: string } = {},
): Promise<{ log: string[]; captures: number; code: number; argv: string[]; ended: boolean }> {
  // Each run removes its own scratch dir: the cases run concurrently, so an
  // afterEach sweep would pull a sibling's fake tmux from under it.
  const dir = mkdtempSync(join(tmpdir(), "qcr-pilogin-"));
  try {
    writeFileSync(join(dir, "tmux"), FAKE_TMUX);
    chmodSync(join(dir, "tmux"), 0o755);
    writeFileSync(join(dir, "log"), "");
    writeFileSync(join(dir, "captures"), "");
    writeFileSync(join(dir, "argv"), "");
    const [sh, c, script] = loginInPi(provider, opts.pi ?? PI, opts.agentDir);
    let code = 0;
    try {
      await exec(sh!, [c!, script!], {
        env: { PATH: `${dir}:${process.env["PATH"] ?? ""}`, MENU: menu, ...env },
      });
    } catch (err) {
      code = (err as { code?: number }).code ?? -1;
    }
    const lines = (f: string): string[] =>
      readFileSync(join(dir, f), "utf8").split("\n").filter(Boolean);
    // Is pi's session gone at the moment the script returned? Read before
    // anything else can change it.
    const ended = readFileSync(join(dir, "state"), "utf8").trim() === "dead";
    return {
      log: lines("log"),
      captures: lines("captures").length,
      code,
      argv: lines("argv"),
      ended,
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("loginInPi: keys go in until pi takes them, never on a menu", () => {
  // MUTATION: restore the title match in src/pilogin.ts
  // (`case "$p" in *"Select authentication"*|*"Select provider"*) break;; esac`,
  // keys retyped whenever the box does not hold them) — the provider-method
  // titles and the unknown title fail with "picked" in the log.
  // MUTATION: drop the `sleep 1;` after the Enter that submits the keys — the
  // keys are still on screen at the next poll, and every case logs "picked".
  // MUTATION: drop `--no-approve` from the new-session line — every case fails
  // on the "start" line.
  it.concurrent.each([
    ["openai-codex", "Select OpenAI Codex login method:"],
    ["anthropic", "Select Anthropic login method:"],
    ["example", "How do you want to sign in to Example?"],
    [undefined, "Select authentication method:"],
    [undefined, "Select provider to configure:"],
  ])("/login %s stops at %j", async (provider, menu) => {
    const keys = provider ? `/login ${provider}` : "/login";
    const r = await runLogin(provider, menu);
    expect(r.log).toEqual([
      `start ${PI} --no-approve`,
      `type ${keys}`,
      "enter",
      "enter",
      "attach",
      "quit",
    ]);
    expect(r.code).toBe(0);
  });

  // MUTATION: drop the two `sub(...)` trims from the awk — the padded keys no
  // longer equal the keys, the loop stops with them unsubmitted, and the log
  // has one "enter".
  it.concurrent("pi's editor padding (editorPaddingX) does not hide the typed keys", async () => {
    const r = await runLogin("openai-codex", "Select OpenAI Codex login method:", { PAD: "  " });
    expect(r.log).toEqual([
      `start ${PI} --no-approve`,
      "type /login openai-codex",
      "enter",
      "enter",
      "attach",
      "quit",
    ]);
  });

  // MUTATION: drop the two `i=$((i+3));` — the settle seconds stop counting
  // toward the 30 s, about 100 Enters go in over 130 s, and the case outlasts
  // its minute (PROCESS_TIMEOUT_MS).
  it.concurrent(
    "a pi that never takes the keys still gets the terminal in about 30 s",
    async () => {
      const r = await runLogin("openai-codex", "Select OpenAI Codex login method:", { STUCK: "1" });
      const enters = r.log.filter((l) => l === "enter").length;
      // 100 polls, four for each Enter (its own and its second's three)
      expect(enters).toBe(25);
      expect(r.log.filter((l) => l.startsWith("type"))).toHaveLength(1);
      expect(r.log.slice(-2)).toEqual(["attach", "quit"]);
    },
  );

  // MUTATION: put `exec tmux attach -t "$s"` back — the log has no "kill".
  it.concurrent("with no terminal to attach to, the session is ended", async () => {
    const r = await runLogin("openai-codex", "Select OpenAI Codex login method:", {
      ATTACH_RC: "1",
    });
    expect(r.log.slice(-2)).toEqual(["attach", "kill"]);
    expect(r.log).not.toContain("picked");
    expect(r.code).toBe(1);
  });

  // MUTATION: drop `tmux has-session -t "$s" 2>/dev/null || break;` — the loop
  // polls a session that is gone 100 times, 30 s, before it fails.
  it.concurrent("a pi that exited at once ends the wait without polling", async () => {
    const r = await runLogin("openai-codex", "Select OpenAI Codex login method:", {
      DEAD: "1",
      ATTACH_RC: "1",
    });
    expect(r.log).toEqual([`start ${PI} --no-approve`, "attach", "kill"]);
    expect(r.captures).toBe(0);
    expect(r.code).toBe(1);
  });
});

describe("loginInPi: the pi it starts, and where pi keeps the login", () => {
  // MUTATION: restore the plain-path refusal (`/^[A-Za-z0-9._/@+-]+$/` on
  // `pi`, a throw otherwise) — the spaced and quoted paths throw before pi
  // starts, and this fails.
  // MUTATION: put `${pi}` back into the new-session line unquoted — the
  // spaced path reaches tmux as two words, and the argv check fails.
  it.concurrent.each([
    ["a space", "/home/Jane Doe/.npm-global/lib/node_modules/.bin/pi"],
    ["a quote", "/opt/it's here/node_modules/.bin/pi"],
    ["shell words, kept inert", "/opt/pi; touch pwned"],
  ])("a pi installed under a path with %s starts as that one path", async (_what, pi) => {
    const r = await runLogin("openai-codex", "Select OpenAI Codex login method:", {}, { pi });
    expect(r.argv).toEqual([pi, "--no-approve"]);
    expect(r.log.slice(1)).toEqual([
      "type /login openai-codex",
      "enter",
      "enter",
      "attach",
      "quit",
    ]);
    expect(r.code).toBe(0);
  });

  it("a path no terminal could carry is still refused", () => {
    expect(() => loginInPi(undefined, "/opt/pi\n--no-approve")).toThrow(
      /pi .* is not a usable path/,
    );
    expect(() => loginInPi(undefined, "")).toThrow(/pi .* is not a usable path/);
    expect(() => loginInPi(undefined, PI, "/home/x\u0007/.pi/agent")).toThrow(
      /agent dir .* is not a usable path/,
    );
  });

  // A tmux server that is already running starts every new session in the
  // environment IT started with, not the caller's: the agent dir rides the
  // command itself, so pi signs in where qcr pauses the refresher and looks.
  // MUTATION: drop the `env PI_CODING_AGENT_DIR=…` words from loginInPi —
  // this fails.
  it.concurrent(
    "names pi's agent dir on pi's own command line, whatever tmux's environment",
    async () => {
      const agentDir = "/home/Jane Doe/.pi/agent";
      const r = await runLogin(
        undefined,
        "Select provider to configure:",
        { PI_CODING_AGENT_DIR: "/somewhere/else" },
        { agentDir },
      );
      expect(r.argv).toEqual(["env", `PI_CODING_AGENT_DIR=${agentDir}`, PI, "--no-approve"]);
      expect(r.code).toBe(0);
    },
  );
});

// A detach (Ctrl-b d) ends `tmux attach` with 0 while pi runs on in its
// session. The script's end is what `qcr login` and `qcr scan login` take for
// pi's: the refresher's hold is released and the login store read then, so
// the script ends only when pi's session has.
describe("loginInPi: the script ends when pi does, never at a detach", () => {
  // MUTATION: end the script at the first `tmux attach` again (drop the
  // re-attach loop) — the log stops at "detached" and pi is still running.
  it.concurrent("a detach puts the terminal back on pi until pi quits", async () => {
    const r = await runLogin("openai-codex", "Select OpenAI Codex login method:", {
      DETACH: "2",
    });
    expect(r.log.slice(4)).toEqual(["attach", "detached", "attach", "detached", "attach", "quit"]);
    expect(r.ended).toBe(true);
    expect(r.code).toBe(0);
  });

  // MUTATION: leave the session be when a re-attach fails — the log has no
  // "kill" and pi runs on where nobody can reach it.
  it.concurrent("a detached pi with no terminal to come back to is ended", async () => {
    const r = await runLogin("openai-codex", "Select OpenAI Codex login method:", {
      DETACH: "1",
      REATTACH_RC: "1",
    });
    expect(r.log.slice(4)).toEqual(["attach", "detached", "attach", "kill"]);
    expect(r.ended).toBe(true);
    expect(r.code).toBe(1);
  });
});
