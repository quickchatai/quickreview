// The board's pi-pane argvs against a real tmux on a scratch socket. Which
// session a `-t` resolves to, and what a typed `;` becomes, are tmux's own
// answers (its target lookup falls back to a prefix match; an argument ending
// in `;` is its command separator), so they are asked of tmux, not modelled.
// The argv after `… tmux` is what `sendKeysArgv` / `captureArgv` build, run
// as is. Skipped where no tmux is installed, like tui-tmux-socket.test.ts.
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { TUI_DEFAULTS } from "../src/config.js";
import { captureArgv, sendKeysArgv, type PiTerminalSession } from "../src/tui/remote.js";
import { keysToTmux } from "../src/tui/termmirror.js";

describe.skipIf(spawnSync("tmux", ["-V"]).status !== 0)(
  "the board's pi pane against a real tmux",
  () => {
    let dir = "";
    let socket = "";
    const tmux = (args: string[]) =>
      spawnSync("tmux", ["-S", socket, ...args], { encoding: "utf8" });
    /** A TUI argv, from its `tmux` on, run on the scratch server. */
    const run = (argv: string[]) => tmux(argv.slice(argv.indexOf("tmux") + 1));
    const type = (session: PiTerminalSession, typed: string) =>
      keysToTmux(Buffer.from(typed, "utf8")).map((g) =>
        run(sendKeysArgv(TUI_DEFAULTS, session, g)),
      );

    /** The pane's text once it shows `want`, or what it shows at the deadline. */
    async function screen(session: PiTerminalSession, want: string): Promise<string> {
      const deadline = Date.now() + 10_000;
      let text = "";
      while (Date.now() < deadline) {
        text = run(captureArgv(TUI_DEFAULTS, session)).stdout;
        if (text.includes(want)) return text;
        await new Promise((r) => setTimeout(r, 50));
      }
      return text;
    }

    beforeAll(() => {
      dir = mkdtempSync(join(tmpdir(), "qcr-tmux-keys-"));
      socket = join(dir, "s.sock");
      // Only PR 123 has a pi terminal; PR 12's debug round has ended.
      const born = tmux([
        "-f",
        "/dev/null",
        "new-session",
        "-d",
        "-s",
        "debug-pr-123",
        ...["-x", "120", "-y", "10", "cat"],
      ]);
      expect(born.status, born.stderr).toBe(0);
    });
    afterAll(() => {
      if (socket) tmux(["kill-server"]);
      if (dir) rmSync(dir, { recursive: true, force: true });
    });

    // MUTATION: target `name` bare in sendKeysArgs (src/tmux.ts) — this fails.
    it("keys for a PR whose session is gone reach no other PR's pi", async () => {
      const lost = type("debug-pr-12", "leaked into 123");
      expect(lost.every((r) => r.status !== 0)).toBe(true);
      expect(lost[0]!.stderr).toMatch(/can't find session/);
      // MUTATION: target `session` bare in tmuxCaptureArgs — this fails.
      expect(run(captureArgv(TUI_DEFAULTS, "debug-pr-12")).status).not.toBe(0);
      for (const r of type("debug-pr-123", "marker\r")) expect(r.status, r.stderr).toBe(0);
      const shown = await screen("debug-pr-123", "marker");
      expect(shown).toContain("marker");
      expect(shown).not.toContain("leaked");
    });

    // MUTATION: return the text as one `-l` group from literalKeyGroups
    // (src/tmux.ts) — this fails.
    it("a typed ';' reaches pi — alone, ending a run, after a backslash, and with Alt", async () => {
      for (const typed of [";", "x;", "a\\;", "\x1b;", "b;c", "\r"])
        for (const r of type("debug-pr-123", typed)) expect(r.status, r.stderr).toBe(0);
      // the terminal's echo of the line, as cat received it (Alt-; is ESC ;)
      expect(await screen("debug-pr-123", ";x;a\\;^[;b;c")).toContain(";x;a\\;^[;b;c");
    });
  },
);
