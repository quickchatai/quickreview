// The board's live pi mirror — a debug round's or a takeover's pi terminal, the
// only tmux sessions the PR pane mirrors: capture argv, escape-sequence
// hygiene, and the debounced stale-while-revalidate cache.
import { readFileSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import { TUI_DEFAULTS } from "../src/config.js";
import { App } from "../src/tui/app.js";
import { piHeader, renderBoard } from "../src/tui/board.js";
import { stripAnsi } from "../src/tui/paint.js";
import { PiMirror, keepSgrOnly, keysToTmux, splitCapture } from "../src/tui/pipane.js";
import {
  captureArgv,
  sendKeysArgv,
  type PiTerminalSession,
  type RemoteResult,
  type SshRunner,
} from "../src/tui/remote.js";
import type { PrRuntime, StatusSnapshot } from "../src/state.js";

const ok = (stdout: string): RemoteResult => ({ ok: true, stdout, stderr: "", code: 0 });
const fail = (): RemoteResult => ({ ok: false, stdout: "", stderr: "no such session", code: 1 });
const debugOf = (pr: number): PiTerminalSession => `debug-pr-${pr}`;

describe("the bot's PR sessions have no tmux path", () => {
  it("a `pr-<n>` session does not type-check as a capture or send-keys target", () => {
    // @ts-expect-error — the bot runs no `pr-<n>` tmux session
    captureArgv(TUI_DEFAULTS, "pr-5012");
    // @ts-expect-error — the bot runs no `pr-<n>` tmux session
    sendKeysArgv(TUI_DEFAULTS, "pr-5012", ["Enter"]);
  });

  it("no TUI source builds a capture-pane or send-keys for a `pr-<n>` session", () => {
    const dir = resolve(import.meta.dirname, "..", "src", "tui");
    for (const name of readdirSync(dir).filter((f) => f.endsWith(".ts"))) {
      const text = readFileSync(join(dir, name), "utf8");
      for (const line of text.split("\n")) {
        if (!/capture-pane|send-keys|captureArgv\(|sendKeysArgv\(/.test(line)) continue;
        expect(line, `${name}: ${line.trim()}`).not.toMatch(/(?<![a-z]-)pr-\$\{|"pr-\d|`pr-/);
      }
    }
  });

  it("cli.ts has no attach verb and no tmux attach to a `pr-<n>` session", () => {
    const cli = readFileSync(resolve(import.meta.dirname, "..", "src", "cli.ts"), "utf8");
    expect(cli).not.toMatch(/case "attach"/);
    expect(cli).not.toMatch(/\|attach <n>\|/);
    expect(cli).not.toMatch(/tmux attach -t (?:pr-|\$\{session\}`[^\n]*\n[^\n]*`pr-)/);
    for (const m of cli.matchAll(/tmux attach -t ([^\s`)]+)/g))
      expect(m[1], m[0]).toMatch(/^\$\{session\}$/);
    // and every `session` an attach line names is a takeover's or a debug round's
    for (const m of cli.matchAll(/const session = `([^`]+)`;/g))
      expect(m[1]).toMatch(/^(?:takeover|debug)-pr-\$\{pr\}$/);
  });
});

describe("captureArgv", () => {
  it("captures the pane inside the container, colors kept, wrapped lines joined", () => {
    expect(captureArgv(TUI_DEFAULTS, "debug-pr-5012")).toEqual([
      "sudo",
      "docker",
      "exec",
      "quickreview-sandbox",
      "tmux",
      "capture-pane",
      "-e",
      "-p",
      "-J",
      "-t",
      "=debug-pr-5012:",
    ]);
  });

  it("uses the shared docker prefix (sudo off = plain docker, no -it)", () => {
    const argv = captureArgv({ ...TUI_DEFAULTS, sudo_docker: false }, "takeover-pr-5012");
    expect(argv[0]).toBe("docker");
    expect(argv).not.toContain("-it");
    expect(argv[argv.length - 1]).toBe("=takeover-pr-5012:");
  });

  it("asks for scrollback with tmux's negative line numbers (-S above the visible top)", () => {
    expect(captureArgv(TUI_DEFAULTS, "debug-pr-5012", { startBack: 212 })).toEqual([
      "sudo",
      "docker",
      "exec",
      "quickreview-sandbox",
      "tmux",
      "capture-pane",
      "-e",
      "-p",
      "-J",
      "-S",
      "-212",
      "-t",
      "=debug-pr-5012:",
    ]);
    // Both edges when a caller knows them; `-E` is omitted by the mirror so the
    // capture always runs through the bottom of the visible pane.
    expect(
      captureArgv(TUI_DEFAULTS, "debug-pr-5012", { startBack: 30, endBack: 10 }).join(" "),
    ).toContain("-S -30 -E -10");
    expect(captureArgv(TUI_DEFAULTS, "debug-pr-5012", { startBack: 0 })).not.toContain("-S");
  });
});

describe("sendKeysArgv", () => {
  it("writes into the session's tmux pane inside the container", () => {
    expect(sendKeysArgv(TUI_DEFAULTS, "debug-pr-5012", ["-l", "hi"])).toEqual([
      "sudo",
      "docker",
      "exec",
      "quickreview-sandbox",
      "tmux",
      "send-keys",
      "-t",
      "=debug-pr-5012:",
      "-l",
      "hi",
    ]);
  });

  // tmux resolves a bare `-t name` by prefix, then as a pattern, when no
  // session has that exact name: keys for a `debug-pr-12` that has ended
  // would be typed into `debug-pr-123`'s pi. `=name:` is that session or an
  // error (verified against tmux 3.5/3.7; tui-tmux-keys.test.ts drives it).
  // MUTATION: target `name` bare in sendKeysArgs (src/tmux.ts) — this fails.
  it("aims at exactly the PR's session, never one whose name it prefixes", () => {
    const argv = sendKeysArgv(TUI_DEFAULTS, "debug-pr-12", ["-l", "--", "x"]);
    expect(argv[argv.indexOf("-t") + 1]).toBe("=debug-pr-12:");
    // MUTATION: target `session` bare in tmuxCaptureArgs — this fails.
    const capture = captureArgv(TUI_DEFAULTS, "debug-pr-12", undefined, { cols: 80, rows: 9 });
    const targets = capture.flatMap((a, i) => (capture[i - 1] === "-t" ? [a] : []));
    expect(targets).toEqual(["=debug-pr-12:", "=debug-pr-12:"]); // resize and capture
  });

  // tmux reads an argument ENDING in `;` as its command separator and drops
  // the `;`: a typed `;` never reached pi, `x;` arrived as `x`, and Alt-;
  // as `M-`. No argument may end in `;`: the trailing ones travel as `-H`
  // key codes, each group its own send-keys (literalKeyGroups, src/tmux.ts).
  // MUTATION: return the text as one `["-l", "--", text]` group from
  // literalKeyGroups — this fails.
  it.each([
    [";", [["send-keys", "-t", "=s:", "-H", "3b"]]],
    [";;", [["send-keys", "-t", "=s:", "-H", "3b", "3b"]]],
    [
      "x;",
      [
        ["send-keys", "-t", "=s:", "-l", "--", "x"],
        ["send-keys", "-t", "=s:", "-H", "3b"],
      ],
    ],
    [
      "a\\;",
      [
        ["send-keys", "-t", "=s:", "-l", "--", "a\\"],
        ["send-keys", "-t", "=s:", "-H", "3b"],
      ],
    ],
    ["a;b", [["send-keys", "-t", "=s:", "-l", "--", "a;b"]]],
    ["\x1b;", [["send-keys", "-t", "=s:", "-H", "1b", "3b"]]],
  ])("a typed %j reaches pi as typed", (typed, want) => {
    const groups = keysToTmux(Buffer.from(typed, "utf8"));
    const argvs = groups.map((g) =>
      sendKeysArgv(TUI_DEFAULTS, "debug-pr-5" as PiTerminalSession, g),
    );
    const tmux = argvs.map((argv) => argv.slice(argv.indexOf("tmux") + 1));
    expect(tmux).toEqual(want.map((args) => args.map((a) => (a === "=s:" ? "=debug-pr-5:" : a))));
    expect(tmux.flat().filter((a) => a.endsWith(";"))).toEqual([]);
  });

  it("drops sudo when configured off and passes key names through", () => {
    expect(
      sendKeysArgv({ ...TUI_DEFAULTS, sudo_docker: false }, "takeover-pr-5012", ["Enter"]),
    ).toEqual([
      "docker",
      "exec",
      "quickreview-sandbox",
      "tmux",
      "send-keys",
      "-t",
      "=takeover-pr-5012:",
      "Enter",
    ]);
  });
});

describe("keysToTmux", () => {
  const t = (s: string): string[][] => keysToTmux(Buffer.from(s, "utf8"));

  it("a complete CSI sequence the table does not name travels whole, never as Alt-[ plus its text", () => {
    expect(t("\x1b[1;3D")).toEqual([["-l", "--", "\x1b[1;3D"]]);
    expect(t("a\x1b[27;5;13~b")).toEqual([["-l", "--", "a\x1b[27;5;13~b"]]);
  });

  it("batches a printable run into one literal send-keys", () => {
    expect(t("hello world")).toEqual([["-l", "--", "hello world"]]);
    expect(t("")).toEqual([]);
  });

  it("names the specials tmux knows", () => {
    expect(t("\r")).toEqual([["Enter"]]);
    expect(t("\n")).toEqual([["Enter"]]);
    expect(t("\x1b")).toEqual([["Escape"]]);
    expect(t("\x7f")).toEqual([["BSpace"]]);
    expect(t("\t")).toEqual([["Tab"]]);
    expect(t("\x1b[A\x1b[B\x1b[C\x1b[D")).toEqual([["Up", "Down", "Right", "Left"]]);
    expect(t("\x1bOA")).toEqual([["Up"]]);
    expect(t("\x1b[5~\x1b[6~")).toEqual([["PPage", "NPage"]]);
    expect(t("\x1b[H\x1b[F")).toEqual([["Home", "End"]]);
    expect(t("\x1b[3~")).toEqual([["DC"]]);
  });

  it("maps control bytes to C-<letter> and ESC-<char> to M-<char>", () => {
    expect(t("\x01")).toEqual([["C-a"]]);
    expect(t("\x03")).toEqual([["C-c"]]);
    expect(t("\x18")).toEqual([["C-x"]]);
    expect(t("\x1a")).toEqual([["C-z"]]);
    expect(t("\x1bb")).toEqual([["M-b"]]);
    expect(t("\x1b\r")).toEqual([["M-Enter"]]);
  });

  it("never translates Ctrl-q — the focus chord belongs to the board", () => {
    expect(t("\x11")).toEqual([]);
    expect(t("a\x11b")).toEqual([["-l", "--", "ab"]]);
  });

  it("splits literal runs from named keys (send-keys -l is per invocation)", () => {
    expect(t("hi\r")).toEqual([["-l", "--", "hi"], ["Enter"]]);
    expect(t("\x1b[Aabc\rz")).toEqual([["Up"], ["-l", "--", "abc"], ["Enter"], ["-l", "--", "z"]]);
  });

  it("ends options before every literal, so text starting with '-' reaches pi as text", () => {
    // Without `--`, tmux parses a pasted markdown list item or a `--flag` as
    // its own options and refuses the send — the text never reaches pi.
    expect(t("- item")).toEqual([["-l", "--", "- item"]]);
    expect(t("--flag")).toEqual([["-l", "--", "--flag"]]);
    expect(t("a\r- b")).toEqual([["-l", "--", "a"], ["Enter"], ["-l", "--", "- b"]]);
  });

  // tmux reads an argument that ENDS in `;` as its command separator, so a
  // `;` typed on its own, or the last `;` of a run, never reached the pane.
  // A semicolon inside a run is plain text; only the trailing ones travel as
  // hex key codes, which hold no `;` for tmux to split on.
  // MUTATION: push the literal whole in keysToTmux's flushLiteral — this fails.
  it("a trailing semicolon travels as a key code, never as tmux's command separator", () => {
    expect(t(";")).toEqual([["-H", "3b"]]);
    expect(t("let x = 1;")).toEqual([
      ["-l", "--", "let x = 1"],
      ["-H", "3b"],
    ]);
    expect(t("a;b")).toEqual([["-l", "--", "a;b"]]);
    expect(t("p;q;;\r")).toEqual([["-l", "--", "p;q"], ["-H", "3b", "3b"], ["Enter"]]);
    // Alt-; is ESC then `;` — the name `M-;` would end in the separator too.
    expect(t("\x1b;")).toEqual([["-H", "1b", "3b"]]);
    expect(t("a\x1b;\r")).toEqual([["-l", "--", "a"], ["-H", "1b", "3b"], ["Enter"]]);
    // No argument of any group ends in `;` — what tmux would split on.
    for (const s of [";", "x;", ";;", "\x1b;", "a;\x1b[A;"])
      for (const g of t(s))
        for (const a of g) expect(a.endsWith(";"), JSON.stringify(s)).toBe(false);
  });

  it("keeps a pasted multi-line block to one invocation per run", () => {
    expect(t("line one\nline two")).toEqual([
      ["-l", "--", "line one"],
      ["Enter"],
      ["-l", "--", "line two"],
    ]);
  });
});

describe("keepSgrOnly", () => {
  it("keeps SGR color runs verbatim", () => {
    expect(keepSgrOnly("\x1b[38;2;1;2;3mhi\x1b[0m")).toBe("\x1b[38;2;1;2;3mhi\x1b[0m");
    expect(keepSgrOnly("\x1b[1;31mbold red\x1b[m")).toBe("\x1b[1;31mbold red\x1b[m");
  });

  it("strips cursor movement, erase and mode sequences that would corrupt the frame", () => {
    expect(keepSgrOnly("\x1b[2J\x1b[Hclean")).toBe("clean");
    expect(keepSgrOnly("a\x1b[3Db\x1b[K")).toBe("ab");
    expect(keepSgrOnly("\x1b[?25lhidden\x1b[?25h")).toBe("hidden");
    expect(keepSgrOnly("\x1b[1;40r\x1b[2Ascroll")).toBe("scroll");
  });

  it("drops OSC (titles, hyperlinks, clipboard) and stray control bytes", () => {
    expect(keepSgrOnly("\x1b]0;title\x07x")).toBe("x");
    expect(keepSgrOnly("\x1b]52;c;QUJD\x1b\\y")).toBe("y");
    expect(keepSgrOnly("a\rb\x00c")).toBe("abc");
    expect(keepSgrOnly("a\tb")).toBe("a  b");
  });

  it("never eats the ESC of a sequence it keeps", () => {
    expect(keepSgrOnly("\x1b[32mok\x1b[0m")).toContain("\x1b[32m");
  });

  // A tmux pane row has no reason to end reset — live captures end rows with
  // a background or a foreground still set — and the row does not END at
  // the mirror's edge: the pane's padding, the board's right border and the column beside it all
  // follow on the same physical line.
  it("closes a row that ends mid-style, so nothing paints past the mirror", () => {
    // The real shape: a background set, then `39` — foreground-only, which
    // looks like a reset and closes nothing of the background.
    expect(keepSgrOnly("\x1b[48;5;236mstatus bar\x1b[39m   ")).toBe(
      "\x1b[48;5;236mstatus bar\x1b[39m   \x1b[0m",
    );
    expect(keepSgrOnly("\x1b[7mreverse")).toBe("\x1b[7mreverse\x1b[0m");
  });

  it("adds nothing to rows that are already clean", () => {
    // Byte-identity matters: the mirror is repainted several times a second.
    expect(keepSgrOnly("plain output line")).toBe("plain output line");
    expect(keepSgrOnly("\x1b[32mok\x1b[0m")).toBe("\x1b[32mok\x1b[0m");
    expect(keepSgrOnly("\x1b[38;5;103mfg\x1b[39m")).toBe("\x1b[38;5;103mfg\x1b[39m");
  });

  it("survives the whole capture path — every mirrored line is self-contained", async () => {
    const { sgrOpenAtEnd } = await import("../src/tui/paint.js");
    const captured = [
      "\x1b[38;5;188mCompacted from 95,862 tokens\x1b[39m          ",
      "\x1b[7m\x1b[39m \x1b[0m",
      "\x1b[48;5;236m\x1b[38;5;103m────────\x1b[39m",
      "plain",
    ].join("\n");
    for (const line of splitCapture(captured)) expect(sgrOpenAtEnd(line)).toBe(false);
  });
});

describe("splitCapture", () => {
  it("sanitizes, trims trailing blank rows, and keeps oldest-first order", () => {
    expect(splitCapture("\x1b[Hone\ntwo\n\n\n")).toEqual(["one", "two"]);
  });
});

describe("PiMirror", () => {
  function mirrorWith(responses: Record<number, RemoteResult>, debounceMs = 300) {
    const calls: string[][] = [];
    const ssh: SshRunner = async (_h, argv) => {
      calls.push(argv);
      const pr = Number(/pr-(\d+)/.exec(argv[argv.length - 1] ?? "")?.[1]);
      return responses[pr] ?? fail();
    };
    let repaints = 0;
    const mirror = new PiMirror(TUI_DEFAULTS, ssh, () => (repaints += 1), debounceMs, debugOf);
    return { mirror, calls, repaints: () => repaints };
  }

  it("caches a successful capture per PR and serves it instantly", async () => {
    const { mirror, calls, repaints } = mirrorWith({ 5012: ok("hello\nworld\n") });
    expect(mirror.view(5012)).toEqual({
      pr: 5012,
      lines: [],
      missing: false,
      stale: false,
      offset: 0,
      session: "debug-pr-5012",
    });
    await mirror.refresh(5012);
    expect(mirror.view(5012)).toEqual({
      pr: 5012,
      lines: ["hello", "world"],
      missing: false,
      stale: false,
      offset: 0,
      session: "debug-pr-5012",
    });
    expect(calls).toHaveLength(1);
    expect(repaints()).toBe(1);
  });

  it("marks a vanished session missing but keeps the last capture as (stale)", async () => {
    let live = true;
    const ssh: SshRunner = async () => (live ? ok("output") : fail());
    const mirror = new PiMirror(TUI_DEFAULTS, ssh, () => {}, 0, debugOf);
    await mirror.refresh(7);
    live = false;
    await mirror.refresh(7);
    expect(mirror.view(7)).toEqual({
      pr: 7,
      lines: ["output"],
      missing: true,
      stale: true,
      offset: 0,
      session: "debug-pr-7",
    });
  });

  it("reports a never-seen session as missing without a stale marker", async () => {
    const { mirror } = mirrorWith({});
    await mirror.refresh(9);
    expect(mirror.view(9)).toEqual({
      pr: 9,
      lines: [],
      missing: true,
      stale: false,
      offset: 0,
      session: "debug-pr-9",
    });
  });

  it("has nothing to say without a selection", () => {
    const { mirror } = mirrorWith({});
    expect(mirror.view(undefined)).toBeUndefined();
  });

  it("debounces selection changes — scrolling the list fires one capture", async () => {
    vi.useFakeTimers();
    try {
      const { mirror, calls } = mirrorWith({ 5049: ok("x") });
      mirror.select(5012);
      mirror.select(5020);
      mirror.select(5049);
      expect(calls).toHaveLength(0);
      await vi.advanceTimersByTimeAsync(300);
      expect(calls).toHaveLength(1);
      expect(calls[0]).toContain("=debug-pr-5049:");
      mirror.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it("stop() cancels a pending debounced capture", async () => {
    vi.useFakeTimers();
    try {
      const { mirror, calls } = mirrorWith({ 1: ok("x") });
      mirror.select(1);
      mirror.stop();
      await vi.advanceTimersByTimeAsync(1000);
      expect(calls).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not stack concurrent captures for the same PR", async () => {
    let resolveIt: ((r: RemoteResult) => void) | undefined;
    const calls: string[][] = [];
    const ssh: SshRunner = (_h, argv) => {
      calls.push(argv);
      return new Promise<RemoteResult>((res) => (resolveIt = res));
    };
    const mirror = new PiMirror(TUI_DEFAULTS, ssh, () => {}, 0, debugOf);
    const first = mirror.refresh(3);
    void mirror.refresh(3);
    expect(calls).toHaveLength(1);
    resolveIt!(ok("done"));
    await first;
    expect(mirror.view(3)?.lines).toEqual(["done"]);
  });

  // Scrollback past MAX_LINES: the capture asked for the history, so the
  // mirror must keep enough of it that the parked window is not empty.
  const history = (n: number): string =>
    Array.from({ length: n }, (_, i) => `l${i}`).join("\n") + "\n";

  it("keeps the history a deep scrolled capture asked for — the window is never blank", async () => {
    const { mirror } = mirrorWith({ 6: ok(history(1000)) });
    mirror.setViewport({ cols: 80, rows: 10 });
    mirror.setOffset(6, 600);
    await mirror.refresh(6);
    const v = mirror.view(6)!;
    expect(v.offset).toBe(600);
    // The line just above the parked window's bottom edge is l399.
    expect(v.lines[v.lines.length - v.offset - 1]).toBe("l399");
  });

  it("clamps the offset to the history that exists — scrolling past the top shows the top", async () => {
    const { mirror } = mirrorWith({ 6: ok(history(50)) });
    mirror.setViewport({ cols: 80, rows: 10 });
    mirror.setOffset(6, 600);
    await mirror.refresh(6);
    const v = mirror.view(6)!;
    expect(v.offset).toBe(40);
    expect(v.lines.slice(0, v.lines.length - v.offset)).toHaveLength(10);
  });

  it("a PR with no pi terminal is never captured and has no mirror view", async () => {
    const calls: string[][] = [];
    const ssh: SshRunner = async (_h, argv) => (calls.push(argv), ok("x"));
    let session: PiTerminalSession | undefined = "takeover-pr-8";
    const mirror = new PiMirror(
      TUI_DEFAULTS,
      ssh,
      () => {},
      0,
      () => session,
    );
    await mirror.refresh(8);
    expect(mirror.view(8)?.lines).toEqual(["x"]);
    session = undefined; // the takeover ended: the PR is a worker's again
    await mirror.refresh(8);
    expect(calls).toHaveLength(1); // no capture of a `pr-8` that does not exist
    expect(mirror.view(8)).toBeUndefined();
    session = "debug-pr-8"; // a debug round: nothing of the takeover's text survives
    expect(mirror.view(8)?.lines).toEqual([]);
  });

  // A capture answers for the terminal it set out to read. The board can move
  // the PR's pane to another terminal (a debug round ends and a takeover
  // starts) while the capture is in flight; landing it then would paint the
  // old terminal's text, or its "no session" flag, under the new one.
  // MUTATION: apply the result without re-checking the session — this fails.
  it("a capture that lands after the PR's terminal changed is dropped, output and missing flag alike", async () => {
    const pending: Array<(r: RemoteResult) => void> = [];
    const ssh: SshRunner = () => new Promise<RemoteResult>((res) => pending.push(res));
    let session: PiTerminalSession = "debug-pr-8";
    const mirror = new PiMirror(
      TUI_DEFAULTS,
      ssh,
      () => {},
      0,
      () => session,
    );
    const fresh = {
      pr: 8,
      lines: [],
      missing: false,
      stale: false,
      offset: 0,
      session: "takeover-pr-8",
    };

    const first = mirror.refresh(8);
    session = "takeover-pr-8";
    expect(mirror.view(8)).toEqual(fresh); // the board repaints on the new terminal
    pending.shift()!(ok("the debug round's last words"));
    await first;
    expect(mirror.view(8)).toEqual(fresh);

    session = "debug-pr-8";
    const second = mirror.refresh(8);
    session = "takeover-pr-8";
    mirror.view(8);
    pending.shift()!(fail()); // the debug session is gone — not the takeover
    await second;
    expect(mirror.view(8)).toEqual(fresh);
  });

  it("a capture in flight when the mirror is dropped does not bring it back", async () => {
    const pending: Array<(r: RemoteResult) => void> = [];
    const ssh: SshRunner = () => new Promise<RemoteResult>((res) => pending.push(res));
    const mirror = new PiMirror(TUI_DEFAULTS, ssh, () => {}, 0, debugOf);
    const first = mirror.refresh(4);
    mirror.invalidate(4);
    pending.shift()!(ok("before the drop"));
    await first;
    expect(mirror.view(4)?.lines).toEqual([]);
  });

  it("invalidate drops a PR's mirror", async () => {
    const { mirror } = mirrorWith({ 4: ok("y") });
    await mirror.refresh(4);
    mirror.invalidate(4);
    expect(mirror.view(4)).toEqual({
      pr: 4,
      lines: [],
      missing: false,
      stale: false,
      offset: 0,
      session: "debug-pr-4",
    });
  });
});

// ---- the board follows the selection --------------------------------------

// Both PRs are in a debug round: the pane's pi terminal is `debug-pr-<n>`. A PR
// with any other runtime gets the transcript viewer (tests/tui-viewer-pane.test.ts).
const runtime: PrRuntime = "debug";

const snapshot: StatusSnapshot = {
  written_at: "2026-08-14T12:00:00Z",
  dry_run: true,
  prs: [
    { number: 5012, state: "reviewing", title: "a", head_sha: "aa", stale_recheck: 0, runtime },
    { number: 5049, state: "reviewing", title: "b", head_sha: "bb", stale_recheck: 0, runtime },
  ],
  running_rounds: 0,
  max_concurrent_rounds: 12,
  total_spend_usd: 0,
  today_spend_usd: 0,
  heartbeat: "2026-08-14T12:00:00Z",
};

function fakeStreams() {
  const out = new EventEmitter() as any;
  let buf = "";
  out.columns = 100;
  out.rows = 24;
  out.write = (s: string) => ((buf += s), true);
  const input = new EventEmitter() as any;
  input.isTTY = false;
  input.resume = () => {};
  input.pause = () => {};
  input.setRawMode = () => {};
  return {
    out,
    input,
    written: () => buf,
    type: (s: string | Buffer) => input.emit("data", Buffer.from(s)),
  };
}

function appWith(
  opts: {
    liveSessions?: number[];
    sendLatencyMs?: (n: number) => number;
    sendFails?: (n: number) => boolean;
  } = {},
) {
  const captures: number[] = [];
  const captureArgvs: string[][] = [];
  const sendKeys: string[][] = [];
  let sendsStarted = 0;
  const ssh: SshRunner = async (_h, argv) => {
    if (argv.includes("capture-pane")) {
      const pr = Number(/pr-(\d+)/.exec(argv.join(" "))?.[1]);
      captures.push(pr);
      captureArgvs.push(argv);
      if (opts.liveSessions && !opts.liveSessions.includes(pr)) return fail();
      // A real session has scrollback above the pane: without it every
      // scrolled (-S) capture reaches the top of history and clamps to live.
      const above = argv.includes("-S") ? "history\n".repeat(300) : "";
      return ok(`${above}pane of pr-${pr}`);
    }
    if (argv.includes("send-keys")) {
      // Recorded on ARRIVAL, after the simulated ssh latency, so a test can
      // see the order keystrokes actually reach tmux in.
      const n = sendsStarted++;
      const delay = opts.sendLatencyMs?.(n) ?? 0;
      if (delay > 0) await new Promise((r) => setTimeout(r, delay));
      sendKeys.push(argv);
      return opts.sendFails?.(n)
        ? { ok: false, stdout: "", stderr: "ssh: timed out", code: 255 }
        : ok("");
    }
    if (argv[0] === "cat") return ok(JSON.stringify(snapshot));
    if (argv.includes("events")) return ok(JSON.stringify({ events: [] }));
    return ok("{}");
  };
  const streams = fakeStreams();
  const app = new App(TUI_DEFAULTS, ssh, streams.out, streams.input);
  const running = app.run(); // installs the input handler and the poller
  app.view.snapshot = snapshot;
  app.selectPr(5012);
  return { app, streams, captures, captureArgvs, sendKeys, running };
}

/** Let the fire-and-forget send/capture chains settle (real timers). */
const settle = async (): Promise<void> => {
  for (let i = 0; i < 8; i++) await new Promise((r) => setImmediate(r));
};

/** A click inside the pane region of a 100x24 board (piTop 12, rows 13–22). */
const CLICK_IN_PANE = "\x1b[<0;40;18M\x1b[<0;40;18m";
const CLICK_ON_ROW = "\x1b[<0;20;3M\x1b[<0;20;3m";

describe("App ↔ pi mirror", () => {
  it("follows the selection through a debounce and caches per PR", async () => {
    vi.useFakeTimers();
    try {
      const { app, streams, captures, running } = appWith();
      await vi.advanceTimersByTimeAsync(300); // initial poll + first capture settle
      captures.length = 0;

      streams.type("j"); // move to #5049
      expect(captures).toEqual([]); // debounced, not one ssh per keystroke
      await vi.advanceTimersByTimeAsync(300);
      expect(captures).toEqual([5049]);
      expect(app.view.pi).toMatchObject({ pr: 5049, missing: false });
      expect(app.view.pi?.lines[0]).toContain("pr-5049");

      streams.type("k"); // back to #5012: the cached capture paints immediately
      expect(app.view.pi?.pr).toBe(5012);
      expect(app.view.pi?.lines[0]).toContain("pr-5012");
      await vi.advanceTimersByTimeAsync(300);
      expect(captures).toEqual([5049, 5012]);
      app.quit();
      await running;
    } finally {
      vi.useRealTimers();
    }
  });

  it("a click on the pane focuses it in place — it never opens the full-screen attach", async () => {
    const { app, streams, running } = appWith();
    app.repaint(); // publish the frame the hit test reads
    streams.type(CLICK_IN_PANE);
    // Structural: there is no attach hook to fire at all.
    expect("attach" in app.hooks).toBe(false);
    expect(app.piFocused()).toBe(true);
    expect(app.view.piPr).toBe(5012);
    app.quit();
    await running;
  });

  it("⏎ and 'a' focus the EMBEDDED pane — never the full-screen attach", async () => {
    // Nothing goes full-screen, the board's pi included. The pane is the PR
    // session's live terminal, bounded to its region — so no full-screen hook
    // may fire for a PR row at all.
    const { app, streams, running } = appWith();
    app.repaint();
    streams.type("\r");
    expect(app.piFocused()).toBe(true);
    expect(app.view.piPr).toBe(5012);
    // Ctrl-q releases, and 'a' (the attach verb) does the same thing as ⏎.
    streams.type("\x11");
    expect(app.piFocused()).toBe(false);
    streams.type("a");
    expect(app.piFocused()).toBe(true);
    app.quit();
    await running;
  });
});

// ---- the pane as an embedded terminal --------------------------------------

describe("focused pi pane — keys go to the session", () => {
  async function focused() {
    const h = appWith();
    h.app.repaint();
    h.streams.type(CLICK_IN_PANE);
    await settle();
    h.sendKeys.length = 0;
    h.captureArgvs.length = 0;
    return h;
  }

  it("forwards printable text as one literal send-keys and re-captures", async () => {
    const { app, streams, sendKeys, captureArgvs, running } = await focused();
    streams.type("hello");
    await settle();
    expect(sendKeys).toEqual([
      [
        "sudo",
        "docker",
        "exec",
        "quickreview-sandbox",
        "tmux",
        "send-keys",
        "-t",
        "=debug-pr-5012:",
        "-l",
        "--",
        "hello",
      ],
    ]);
    expect(captureArgvs.length).toBeGreaterThan(0); // echo lands now, not next tick
    app.quit();
    await running;
  });

  it("keystrokes reach tmux in the order they were typed, whatever each ssh costs", async () => {
    const h = appWith({ sendLatencyMs: (n) => (n === 0 ? 30 : 0) });
    h.app.repaint();
    h.streams.type(CLICK_IN_PANE);
    await settle();
    h.sendKeys.length = 0;
    h.streams.type("a");
    h.streams.type("\r");
    // Until both sends land, by deadline: a fixed sleep around the 30ms first
    // send races it on a loaded machine.
    const deadline = Date.now() + 4_000;
    while (h.sendKeys.length < 2 && Date.now() < deadline)
      await new Promise((r) => setTimeout(r, 10));
    await settle();
    expect(h.sendKeys.map((a) => a.slice(8))).toEqual([["-l", "--", "a"], ["Enter"]]);
    h.app.quit();
    await h.running;
  });

  // A chunk that never reached tmux must not let the Enter queued behind it
  // submit pi's input with a hole in it. MUTATION: ignore the send's result — red.
  it("a keystroke send that fails drops what is queued behind it, and says so", async () => {
    const h = appWith({ sendLatencyMs: (n) => (n === 0 ? 30 : 0), sendFails: (n) => n === 0 });
    h.app.repaint();
    h.streams.type(CLICK_IN_PANE);
    await settle();
    h.sendKeys.length = 0;
    h.streams.type("a"); // fails, after 30 ms
    h.streams.type("\r"); // queued behind it
    const deadline = Date.now() + 4_000;
    while (!h.app.view.noticeLine?.includes("not delivered") && Date.now() < deadline)
      await new Promise((r) => setTimeout(r, 10));
    await settle();
    expect(h.sendKeys.map((a) => a.slice(8))).toEqual([["-l", "--", "a"]]);
    expect(h.app.view.noticeLine).toContain("pr-5012: keys not delivered (ssh: timed out)");
    // Once the queue drained, the next keystroke is sent again.
    h.streams.type("b");
    await settle();
    expect(h.sendKeys.map((a) => a.slice(8))).toEqual([
      ["-l", "--", "a"],
      ["-l", "--", "b"],
    ]);
    h.app.quit();
    await h.running;
  });

  // The same PR in a takeover instead of its debug round: another pi, another
  // tmux session, behind the same pane.
  const takeover: StatusSnapshot = {
    ...snapshot,
    prs: snapshot.prs.map((p) =>
      p.number === 5012 ? { ...p, runtime: "takeover" as PrRuntime } : p,
    ),
  };
  const pollWith = (app: App, s: StatusSnapshot): void => {
    app.poller.stop(); // only this poll moves the runtime
    app.poller.state.snapshot = s;
    (app as unknown as { onPoll(): void }).onPoll();
  };

  // A key queued behind a slow send belongs to the pi it was typed at.
  // MUTATION: resolve the session when the queued send runs instead of when
  // the key was typed — the ⏎ reaches takeover-pr-5012, red.
  it("a key queued while the PR's pi terminal becomes another session never reaches the new one", async () => {
    const h = appWith({ sendLatencyMs: (n) => (n === 0 ? 30 : 0) });
    h.app.repaint();
    h.streams.type(CLICK_IN_PANE);
    await settle();
    h.sendKeys.length = 0;
    h.streams.type("a"); // in flight to debug-pr-5012 for 30 ms
    h.streams.type("\r"); // queued behind it
    await settle(); // the first send has reached its ssh
    pollWith(h.app, takeover); // the debug round became a takeover meanwhile
    const deadline = Date.now() + 4_000;
    while (!h.app.view.noticeLine?.includes("dropped") && Date.now() < deadline)
      await new Promise((r) => setTimeout(r, 10));
    await settle();
    expect(h.sendKeys.map((a) => a[7])).toEqual(["=debug-pr-5012:"]); // its exact target
    expect(h.app.view.noticeLine).toContain("debug-pr-5012 is now takeover-pr-5012");
    h.app.quit();
    await h.running;
  });

  // MUTATION: hand the keyboard back only on a viewer/terminal flip — red.
  it("a PR whose pi terminal becomes another session hands the keyboard back", async () => {
    const { app, running } = await focused();
    pollWith(app, takeover);
    expect(app.piFocused()).toBe(false);
    expect(app.view.noticeLine).toContain("keyboard back on the board");
    app.quit();
    await running;
  });

  it("board bindings are just text while focused — j/k/q/1-5 never act", async () => {
    const { app, streams, sendKeys, running } = await focused();
    const before = app.view.selected;
    streams.type("j");
    streams.type("k");
    streams.type("q");
    streams.type("5");
    streams.type("?");
    await settle();
    expect(sendKeys.map((a) => a.slice(-3))).toEqual([
      ["-l", "--", "j"],
      ["-l", "--", "k"],
      ["-l", "--", "q"],
      ["-l", "--", "5"],
      ["-l", "--", "?"],
    ]);
    expect(app.view.selected).toBe(before);
    expect(app.tab).toBe("board");
    expect(app.view.help).toBe(false);
    app.quit();
    await running;
  });

  it("translates specials: Enter, Escape, arrows, Ctrl-x", async () => {
    const { app, streams, sendKeys, running } = await focused();
    streams.type("\r");
    streams.type("\x1b");
    streams.type("\x1b[A");
    streams.type("\x18");
    await settle();
    expect(sendKeys.map((a) => a.slice(8))).toEqual([["Enter"], ["Escape"], ["Up"], ["C-x"]]);
    app.quit();
    await running;
  });

  it("Ctrl-q hands the keyboard back to the list and never reaches the session", async () => {
    const { app, streams, sendKeys, running } = await focused();
    streams.type("\x11");
    await settle();
    expect(sendKeys).toEqual([]);
    expect(app.piFocused()).toBe(false);
    streams.type("j"); // the board answers again
    expect(app.view.selected).toBe(1);
    app.quit();
    await running;
  });

  it("locks follow: a selection change cannot move the keyboard to another session", async () => {
    const { app, streams, captures, running } = await focused();
    app.selectPr(5049); // e.g. an event jump while typing
    await settle();
    expect(app.view.piPr).toBe(5012);
    expect(captures).not.toContain(5049);
    streams.type("x");
    await settle();
    expect(app.view.piPr).toBe(5012);
    app.quit();
    await running;
  });

  it("clicking back in the list blurs the pane and still selects the row", async () => {
    const { app, streams, running } = await focused();
    streams.type(CLICK_ON_ROW);
    await settle();
    expect(app.piFocused()).toBe(false);
    expect(app.currentPr()).toBe(5012); // first sorted row
    app.quit();
    await running;
  });

  it("drops focus gracefully when the focused session dies", async () => {
    const live = [5012];
    const h = appWith({ liveSessions: live });
    h.app.repaint();
    h.streams.type(CLICK_IN_PANE);
    await settle();
    expect(h.app.piFocused()).toBe(true);

    live.length = 0; // the round finished, tmux session archived
    await h.app.pi.refresh(5012);
    await settle();
    expect(h.app.piFocused()).toBe(false);
    expect(h.app.view.pi?.stale).toBe(true); // the last capture stays on screen
    expect(h.app.view.noticeLine).toContain("gone");
    h.streams.type("j"); // the board has the keyboard back
    expect(h.app.view.selected).toBe(1);
    h.app.quit();
    await h.running;
  });
});

describe("pi pane scrollback (wheel)", () => {
  it("wheel over the pane scrolls its history and shows the offset", async () => {
    const { app, streams, captureArgvs, running } = appWith();
    app.repaint();
    captureArgvs.length = 0;
    streams.type("\x1b[<64;40;18M"); // wheel-up inside the pane
    await settle();
    expect(app.view.pi?.offset).toBe(3);
    // The resize rides the same invocation as the capture (100×24 terminal →
    // a 96×7 mirror rectangle: at 100 columns the command bar wraps to three
    // rows); without it pi would wrap at tmux's detached 80-column
    // default and the capture would crowd into the left of the pane.
    expect(captureArgvs.at(-1)).toEqual([
      "sudo",
      "docker",
      "exec",
      "quickreview-sandbox",
      "tmux",
      "resize-window",
      "-t",
      "=debug-pr-5012:",
      "-x",
      "96",
      "-y",
      "7",
      ";",
      "capture-pane",
      "-e",
      "-p",
      "-J",
      "-S",
      "-203",
      "-t",
      "=debug-pr-5012:",
    ]);
    expect(stripAnsi(piHeader(5012, app.view.pi, true))).toContain("↑ 3 lines back · End live");

    streams.type("\x1b[<65;40;18M"); // wheel-down: back to the live tail
    await settle();
    expect(app.view.pi?.offset).toBe(0);
    expect(captureArgvs.at(-1)).not.toContain("-S");
    app.quit();
    await running;
  });

  it("a keypress while parked in history snaps the pane back to live", async () => {
    const { app, streams, captureArgvs, running } = appWith();
    app.repaint();
    streams.type(CLICK_IN_PANE);
    streams.type("\x1b[<64;40;18M");
    streams.type("\x1b[<64;40;18M");
    await settle();
    expect(app.view.pi?.offset).toBe(6);
    captureArgvs.length = 0;
    streams.type("z");
    await settle();
    expect(app.view.pi?.offset).toBe(0);
    expect(captureArgvs.at(-1)).not.toContain("-S");
    app.quit();
    await running;
  });

  // The board's detail is cut at the body's height; the wheel over it is the
  // way to the sections below. MUTATION: drop the scrollDetail branch from the
  // board's wheel handling — the wheel moves the selection instead, red.
  it("wheel over a long detail scrolls it; moving the selection starts the next PR's at its top", async () => {
    const { app, streams, running } = appWith();
    await settle();
    app.view.detail = {
      pr: 5012,
      known: true,
      state: "reviewing",
      title: "a",
      head_sha: "aa",
      spend_usd: 0,
      rounds: [],
      threads: { open: 0, total: 0 },
      ledger: Array.from({ length: 40 }, (_, i) => `- finding ${i}`).join("\n"),
    } as never;
    app.repaint();
    const meta = renderBoard(app.view, 100, 24).meta;
    expect(meta["detailMax"]).toBeGreaterThan(3);
    const overDetail = `${meta["listW"]! + 10};4`;
    streams.type(`\x1b[<65;${overDetail}M`); // wheel-down over the detail
    expect(app.view.detailScroll).toBe(3);
    expect(app.view.selected).toBe(0); // the selection stayed put
    streams.type(`\x1b[<64;${overDetail}M`);
    expect(app.view.detailScroll).toBe(0);
    streams.type(`\x1b[<65;${overDetail}M`);
    streams.type("j"); // another PR: its detail starts at the top
    expect(app.view.selected).toBe(1);
    expect(app.view.detailScroll).toBe(0);
    app.quit();
    await running;
  });

  it("wheel outside the pane keeps its board meaning (move the selection)", async () => {
    const { app, streams, running } = appWith();
    app.repaint();
    streams.type("\x1b[<65;20;3M"); // wheel-down over the PR list
    await settle();
    expect(app.view.selected).toBe(1);
    expect(app.view.pi?.offset ?? 0).toBe(0);
    app.quit();
    await running;
  });
});
