import { describe, expect, it } from "vitest";
import type { DockerResult, DockerRunner } from "../src/tui/companion.js";
import { displayWidth, stripAnsi } from "../src/tui/paint.js";
import {
  clampSidebarWidth,
  CompanionSidebar,
  defaultSidebarWidth,
  paintSidebar,
  restorePreferredSidebarWidth,
  SIDEBAR_BORDER,
  SIDEBAR_MIN_INNER_COLS,
  SIDEBAR_MIN_WIDTH,
  SIDEBAR_PLACEHOLDER,
  sidebarHit,
  sidebarPaneSize,
  sidebarResizeHit,
  sidebarWidth,
  type SidebarView,
} from "../src/tui/sidebar.js";

const CFG = { container_name: "qcr-companion", session: "companion" };

const OK: DockerResult = { ok: true, stdout: "", stderr: "", code: 0 };
const FAIL: DockerResult = { ok: false, stdout: "", stderr: "no server running", code: 1 };

/** Records every docker call and answers from a scripted queue (tests never
 * spawn docker — same discipline as tui-companion.test.ts). */
function fakeDocker(answer: (argv: string[]) => DockerResult = () => OK): {
  runner: DockerRunner;
  calls: string[][];
} {
  const calls: string[][] = [];
  const runner: DockerRunner = async (argv) => {
    calls.push(argv);
    return answer(argv);
  };
  return { runner, calls };
}

const VIEW = (over: Partial<SidebarView> = {}): SidebarView => ({
  header: { up: true, piUp: true, day: "2026-08-21", lastWake: "3m ago", memory: "ok" },
  lines: [],
  focused: false,
  available: true,
  offset: 0,
  alerts: [],
  ...over,
});

const WIDE = 80;

describe("sidebarWidth", () => {
  it("gives the conversation half of a wide terminal — and there is no width for 'off'", () => {
    expect(defaultSidebarWidth(200)).toBe(100);
    expect(sidebarWidth(200)).toBe(100);
    expect(sidebarWidth(160)).toBe(WIDE);
    // The signature takes no `available`/`collapsed` at all. The
    // column is layout; what the companion is doing changes its contents.
    expect(sidebarWidth(200, {})).toBe(100);
  });

  it("never collapses or hides — a narrow terminal cramps the tab, not the column", () => {
    const both = SIDEBAR_MIN_INNER_COLS + SIDEBAR_MIN_WIDTH;
    expect(sidebarWidth(both)).toBe(SIDEBAR_MIN_WIDTH);
    expect(sidebarWidth(both - 1)).toBe(SIDEBAR_MIN_WIDTH);
    expect(sidebarWidth(39)).toBe(SIDEBAR_MIN_WIDTH); // never hidden, however narrow
    expect(sidebarWidth(10)).toBe(SIDEBAR_MIN_WIDTH);
  });

  it("uses a resized preference and preserves a usable tab beside it", () => {
    expect(sidebarWidth(160, { preferredWidth: 60 })).toBe(60);
    expect(clampSidebarWidth(160, 500)).toBe(160 - SIDEBAR_MIN_INNER_COLS);
    expect(clampSidebarWidth(160, 2)).toBe(SIDEBAR_MIN_WIDTH);
    expect(sidebarWidth(80, { preferredWidth: 60 })).toBe(SIDEBAR_MIN_WIDTH);
  });

  it("does not let the old hot-reload default pin the narrow layout", () => {
    expect(restorePreferredSidebarWidth(46)).toBeUndefined();
    expect(restorePreferredSidebarWidth(60)).toBe(60);
    expect(restorePreferredSidebarWidth(undefined)).toBeUndefined();
  });

  it("recognizes only the expanded column's left seam as a resize handle", () => {
    expect(sidebarResizeHit(81, 160, WIDE)).toBe(true);
    expect(sidebarResizeHit(82, 160, WIDE)).toBe(false);
    expect(sidebarResizeHit(160, 160, 0)).toBe(false);
  });
});

describe("paintSidebar geometry", () => {
  const shapes: Array<[number, number]> = [
    [WIDE, 40],
    [WIDE, 24],
    [WIDE, 11],
    [WIDE, 7],
    [WIDE, 5],
    [WIDE, 4],
    [WIDE, 3],
    [WIDE, 2],
    [WIDE, 1],
    [30, 20],
    [3, 20], // one content cell — no spine special case, the same panel code
    [3, 2],
    [2, 5], // narrower than its own borders: blank cells, still the exact width
  ];

  for (const [width, rows] of shapes) {
    it(`emits exactly ${rows} rows of width ${width}`, () => {
      const out = paintSidebar(
        VIEW({
          lines: ["one", "two", "three", "four", "five", "six"],
          alerts: [{ tier: "alert", title: "companion stalled", ts: "12:01" }],
          focused: true,
        }),
        width,
        rows,
      );
      expect(out).toHaveLength(rows);
      for (const line of out) expect(displayWidth(line)).toBe(width);
    });
  }

  it("returns nothing for 0 rows and blank rows for a hidden column", () => {
    expect(paintSidebar(VIEW(), WIDE, 0)).toEqual([]);
    expect(paintSidebar(VIEW(), 0, 3)).toEqual(["", "", ""]);
  });

  it("carries the junction glyphs that continue the inner frame", () => {
    const out = paintSidebar(VIEW(), WIDE, 12);
    expect(out[0]).toBe(`┬${"─".repeat(WIDE - SIDEBAR_BORDER)}┐`);
    expect(out[11]).toBe(`┴${"─".repeat(WIDE - SIDEBAR_BORDER)}┘`);
    for (const line of out.slice(1, 11)) {
      expect(line.startsWith("│")).toBe(true);
      expect(line.endsWith("│")).toBe(true);
    }
  });

  it("shows the header facts and the input placeholder", () => {
    const out = paintSidebar(VIEW(), WIDE, 16).map(stripAnsi);
    expect(out[1]).toContain("companion");
    expect(out[1]).toContain("2026-08-21");
    expect(out[1]).toContain("mem ok");
    expect(out[2]).toContain("last wake 3m ago");
    expect(out[14]).toContain(SIDEBAR_PLACEHOLDER);
  });

  it("marks a down pi and a degraded memory in the header", () => {
    const out = paintSidebar(
      VIEW({ header: { up: true, piUp: false, day: "", lastWake: "—", memory: "degraded" } }),
      WIDE,
      16,
    ).map(stripAnsi);
    expect(out[1]).toContain("mem degraded");
    expect(out[2]).toContain("pi down");
  });

  it("says the companion is off in the input row when unavailable", () => {
    const out = paintSidebar(VIEW({ available: false }), WIDE, 16).map(stripAnsi);
    expect(out[14]).toContain("companion off");
  });

  // The checklist stays on screen after a failed start (its ✗ line is the
  // diagnosis), so the checklist alone cannot be what says "starting up".
  // MUTATION: drop the `starting === false` branch in sidebar.ts hintContent
  // (or have view() ignore the `starting` option) — this fails.
  it("says the companion is down, not starting, once its start failed and nothing is running", () => {
    const failed = ["✓ memory forward · adopted", "✗ companion container · docker is not running"];
    const sb = new CompanionSidebar(CFG, fakeDocker().runner, {
      available: () => false,
      starting: () => false,
    });
    sb.setStartup(failed);
    const down = paintSidebar(sb.view(), WIDE, 16).map(stripAnsi);
    expect(down.join("\n")).toContain("docker is not running"); // the diagnosis stays
    expect(down[14]).toContain("companion down — the ✗ above says why");
    expect(down.join("\n")).not.toContain("starting up");
    expect(down[3]).not.toContain("starting");

    // A retry is a start again: while it runs, the column says so.
    let running = true;
    const retry = new CompanionSidebar(CFG, fakeDocker().runner, {
      available: () => false,
      starting: () => running,
    });
    retry.setStartup(["⟳ companion container · 2s"]);
    expect(paintSidebar(retry.view(), WIDE, 16).map(stripAnsi)[14]).toContain(
      "starting up — progress above",
    );
    running = false;
    expect(paintSidebar(retry.view(), WIDE, 16).map(stripAnsi)[14]).toContain("companion down");
    sb.stop();
    retry.stop();
  });
});

describe("paintSidebar content", () => {
  it("paints the mirror tail, newest at the bottom", () => {
    const lines = Array.from({ length: 30 }, (_, i) => `line-${i}`);
    const out = paintSidebar(VIEW({ lines }), WIDE, 12).map(stripAnsi);
    expect(out[9]).toContain("line-29"); // the last mirror row, above the input row
    expect(out.join("\n")).not.toContain("line-0");
  });

  it("scrollback offset parks the window above the live tail", () => {
    const lines = Array.from({ length: 30 }, (_, i) => `line-${i}`);
    const out = paintSidebar(VIEW({ lines, offset: 5 }), WIDE, 12).map(stripAnsi);
    expect(out.join("\n")).toContain("line-24");
    expect(out.join("\n")).not.toContain("line-25");
    expect(out.join("\n")).toContain("↑5");
  });

  it("keeps display width exact when truncating SGR-styled mirror lines", () => {
    const styled = `\x1b[38;5;73m${"x".repeat(200)}\x1b[0m and \x1b[1mmore\x1b[0m`;
    const out = paintSidebar(VIEW({ lines: [styled] }), WIDE, 10);
    for (const line of out) expect(displayWidth(line)).toBe(WIDE);
    // The cut lands inside the run, never mid-escape: no bare "[38" leaks.
    expect(out.join("\n")).not.toContain("[38;5;73mx…");
    expect(stripAnsi(out[7] ?? "")).toContain("…");
  });

  it("shows at most three alerts, newest last", () => {
    const alerts: SidebarView["alerts"] = [
      { tier: "notice", title: "a1", ts: "10:00" },
      { tier: "notice", title: "a2", ts: "10:01" },
      { tier: "alert", title: "a3", ts: "10:02" },
      { tier: "alert", title: "a4", ts: "10:03" },
    ];
    const text = paintSidebar(VIEW({ alerts }), WIDE, 24).map(stripAnsi).join("\n");
    expect(text).not.toContain("a1");
    expect(text).toContain("a2");
    expect(text).toContain("a4");
    expect(text.indexOf("a2")).toBeLessThan(text.indexOf("a4"));
  });

  it("sheds the alerts block before the mirror on a short terminal", () => {
    const alerts: SidebarView["alerts"] = [{ tier: "alert", title: "boom", ts: "10:00" }];
    const out = paintSidebar(VIEW({ lines: ["tail-line"], alerts }), WIDE, 7).map(stripAnsi);
    expect(out).toHaveLength(7);
    expect(out.join("\n")).not.toContain("boom");
    expect(out.join("\n")).toContain("tail-line");
  });
});

describe("sidebarHit", () => {
  const cols = 160;
  const rows = 30;

  it("routes clicks inside the expanded column and ignores the tab side", () => {
    expect(sidebarHit(cols - WIDE, 10, cols, rows, WIDE)).toBeUndefined();
    expect(sidebarHit(cols + 1, 10, cols, rows, WIDE)).toBeUndefined();
    expect(sidebarHit(cols - WIDE + 1, 1, cols, rows, WIDE)).toBeUndefined(); // top border: chrome
    expect(sidebarHit(cols, 2, cols, rows, WIDE)).toBe("header");
    expect(sidebarHit(cols, 3, cols, rows, WIDE)).toBe("header");
    expect(sidebarHit(cols, 10, cols, rows, WIDE)).toBe("mirror");
    expect(sidebarHit(cols, rows - 1, cols, rows, WIDE)).toBe("input");
    expect(sidebarHit(cols, rows, cols, rows, WIDE)).toBeUndefined();
    expect(sidebarHit(cols, rows + 1, cols, rows, WIDE)).toBeUndefined();
  });

  it("has no spine: a three-cell column is a (tiny) panel, and a zero-width one is inert", () => {
    expect(sidebarHit(cols, 10, cols, rows, 3)).toBe("mirror");
    expect(sidebarHit(cols, 1, cols, rows, 3)).toBeUndefined();
    expect(sidebarHit(cols, 10, cols, rows, 0)).toBeUndefined();
  });
});

describe("CompanionSidebar", () => {
  it("captures with -e -p -J and keeps the last good mirror on failure", async () => {
    let ok = true;
    const { runner, calls } = fakeDocker(() => (ok ? { ...OK, stdout: "alpha\nbeta\n" } : FAIL));
    const sb = new CompanionSidebar(CFG, runner);
    await sb.refresh();
    expect(calls[0]).toEqual([
      "exec",
      "qcr-companion",
      "tmux",
      "capture-pane",
      "-e",
      "-p",
      "-J",
      "-t",
      "=companion:",
    ]);
    expect(sb.lines).toEqual(["alpha", "beta"]);
    expect(sb.view().header.piUp).toBe(true);

    ok = false;
    await sb.refresh();
    expect(sb.lines).toEqual(["alpha", "beta"]); // never blanked on a transient error
    expect(sb.view().header.piUp).toBe(false);
    sb.stop();
  });

  it("resizes detached tmux to the painted mirror before capturing", async () => {
    const { runner, calls } = fakeDocker(() => ({ ...OK, stdout: "wide\n" }));
    const sb = new CompanionSidebar(CFG, runner);
    sb.setViewport(100, 60);
    expect(sidebarPaneSize(sb.view(), 100, 60)).toEqual({ cols: 97, rows: 54 });
    await sb.refresh();
    expect(calls[0]).toEqual([
      "exec",
      "qcr-companion",
      "tmux",
      "resize-window",
      "-t",
      "=companion:",
      "-x",
      "97",
      "-y",
      "54",
      ";",
      "capture-pane",
      "-e",
      "-p",
      "-J",
      "-t",
      "=companion:",
    ]);
    expect(sb.lines).toEqual(["wide"]);
    sb.stop();
  });

  it("does not capture at all while the companion is unavailable", async () => {
    const { runner, calls } = fakeDocker();
    const sb = new CompanionSidebar(CFG, runner, { available: () => false });
    await sb.refresh();
    expect(calls).toEqual([]);
    expect(sb.view().available).toBe(false);
    expect(sb.view().header.up).toBe(false);
    sb.stop();
  });

  it("asks for history above the window once parked in scrollback", async () => {
    const { runner, calls } = fakeDocker(() => ({ ...OK, stdout: "x\n" }));
    const sb = new CompanionSidebar(CFG, runner);
    sb.scroll(1);
    await sb.refresh();
    expect(calls[calls.length - 1]).toContain("-S");
    sb.stop();
  });

  it("sends literal text and Enter as two invocations", async () => {
    const { runner, calls } = fakeDocker();
    const sb = new CompanionSidebar(CFG, runner);
    await sb.send("hello there");
    const sends = calls.filter((c) => c[3] === "send-keys");
    expect(sends).toEqual([
      [
        "exec",
        "qcr-companion",
        "tmux",
        "send-keys",
        "-t",
        "=companion:",
        "-l",
        "--",
        "hello there",
      ],
      ["exec", "qcr-companion", "tmux", "send-keys", "-t", "=companion:", "Enter"],
    ]);
    sb.stop();
  });

  // The column types through the one send-keys builder (sendKeysArgs): exactly the
  // companion's session, and a `;` that reaches pi as text.
  // MUTATION: build the column's send-keys argv by hand again — this fails.
  it("a message ending in ';' keeps it, aimed at exactly the companion's session", async () => {
    const { runner, calls } = fakeDocker();
    const sb = new CompanionSidebar(CFG, runner);
    await sb.send("run it;");
    const sends = calls.filter((c) => c[3] === "send-keys");
    expect(sends.slice(0, 2)).toEqual([
      ["exec", "qcr-companion", "tmux", "send-keys", "-t", "=companion:", "-l", "--", "run it"],
      ["exec", "qcr-companion", "tmux", "send-keys", "-t", "=companion:", "-H", "3b"],
    ]);
    sb.stop();
  });

  // MUTATION: send `["-l", "--", text]` whole in CompanionSidebar.send — this
  // fails: tmux reads the trailing `;` as its separator and pi never gets it.
  it("sends a draft's trailing semicolon as a key code, not as tmux's separator", async () => {
    const { runner, calls } = fakeDocker();
    const sb = new CompanionSidebar(CFG, runner);
    await sb.send("run it;");
    const sends = calls.filter((c) => c[3] === "send-keys").map((c) => c.slice(6));
    expect(sends).toEqual([["-l", "--", "run it"], ["-H", "3b"], ["Enter"]]);
    sb.stop();
  });

  it("strips newlines from a pasted draft so the row discipline holds", async () => {
    const { runner, calls } = fakeDocker();
    const sb = new CompanionSidebar(CFG, runner);
    await sb.send("one\ntwo\tthree");
    expect(calls[0]![calls[0]!.length - 1]).toBe("onetwothree");
    sb.stop();
  });

  it("throws with tmux's own stderr when a send fails", async () => {
    const { runner } = fakeDocker(() => FAIL);
    const sb = new CompanionSidebar(CFG, runner);
    await expect(sb.send("x")).rejects.toThrow(/no server running/);
    sb.stop();
  });

  it("forwards raw stdin through keysToTmux, one invocation per group", async () => {
    const { runner, calls } = fakeDocker();
    const sb = new CompanionSidebar(CFG, runner);
    await sb.sendKeys(Buffer.from("ab\x1b[A\r"));
    const sends = calls.filter((c) => c[3] === "send-keys").map((c) => c.slice(6));
    expect(sends).toEqual([
      ["-l", "--", "ab"],
      ["Up", "Enter"],
    ]);
    sb.stop();
  });

  it("delivers keystrokes in arrival order even when an earlier send is slower", async () => {
    // Each stdin event fires its own send, un-awaited (app.ts). Unqueued, a
    // slow `docker exec` for "a" lets the Enter behind it reach tmux first and
    // submit pi's input without it.
    const arrived: string[][] = [];
    let first = true;
    const runner: DockerRunner = async (argv) => {
      if (argv[3] === "send-keys") {
        const delay = first ? 30 : 0;
        first = false;
        await new Promise((r) => setTimeout(r, delay));
        arrived.push(argv.slice(6));
      }
      return OK;
    };
    const sb = new CompanionSidebar(CFG, runner);
    const a = sb.sendKeys(Buffer.from("a"));
    const b = sb.sendKeys(Buffer.from("\r"));
    await Promise.all([a, b]);
    expect(arrived).toEqual([["-l", "--", "a"], ["Enter"]]);
    sb.stop();
  });

  it("a failed send does not wedge the queue for the next keystroke", async () => {
    let n = 0;
    const runner: DockerRunner = async (argv) => (argv[3] === "send-keys" && n++ === 0 ? FAIL : OK);
    const sb = new CompanionSidebar(CFG, runner);
    await expect(sb.sendKeys(Buffer.from("a"))).rejects.toThrow(/no server running/);
    await expect(sb.sendKeys(Buffer.from("b"))).resolves.toBeUndefined();
    sb.stop();
  });

  it("serializes overlapping refreshes — an older capture never overwrites a newer one", async () => {
    const answers = [
      { delay: 30, out: "older\n" },
      { delay: 0, out: "newer\n" },
    ];
    const runner: DockerRunner = async (argv) => {
      if (!argv.includes("capture-pane")) return OK;
      const next = answers.shift() ?? { delay: 0, out: "newer\n" };
      await new Promise((r) => setTimeout(r, next.delay));
      return { ...OK, stdout: next.out };
    };
    const sb = new CompanionSidebar(CFG, runner);
    await Promise.all([sb.refresh(), sb.refresh()]);
    expect(sb.view().lines.filter((l) => l.trim() !== "")).toEqual(["newer"]);
    sb.stop();
  });

  it("sends nothing when the chunk translates to no keys", async () => {
    const { runner, calls } = fakeDocker();
    const sb = new CompanionSidebar(CFG, runner);
    await sb.sendKeys(Buffer.from([0x11])); // Ctrl-q — the TUI's own focus chord
    expect(calls).toEqual([]);
    sb.stop();
  });

  const history = (n: number): string =>
    Array.from({ length: n }, (_, i) => `l${i}`).join("\n") + "\n";

  it("keeps the history a deep scrolled capture asked for — the window is never blank", async () => {
    const { runner } = fakeDocker(() => ({ ...OK, stdout: history(1000) }));
    const sb = new CompanionSidebar(CFG, runner);
    sb.offset = 600;
    await sb.refresh();
    const v = sb.view();
    expect(sb.offset).toBe(600);
    expect(v.lines[v.lines.length - sb.offset - 1]).toBe("l399");
    sb.stop();
  });

  it("clamps the scrollback offset to the history that exists", async () => {
    const { runner } = fakeDocker(() => ({ ...OK, stdout: history(50) }));
    const sb = new CompanionSidebar(CFG, runner);
    sb.offset = 600;
    await sb.refresh();
    expect(sb.offset).toBeGreaterThan(0);
    expect(sb.offset).toBeLessThan(50);
    sb.stop();
  });

  it("clamps the scrollback offset at the live tail", async () => {
    const { runner } = fakeDocker(() => ({ ...OK, stdout: "x\n" }));
    const sb = new CompanionSidebar(CFG, runner);
    sb.scroll(2);
    expect(sb.offset).toBe(6);
    sb.scroll(-5);
    expect(sb.offset).toBe(0);
    sb.scroll(-5);
    expect(sb.offset).toBe(0);
    sb.stop();
  });

  it("focus forwards its seed straight to pi — there is NO draft to seed", async () => {
    // The seed is the character that focused the column from the board. It
    // must land in pi's OWN input line; a TUI-side buffer would be invisible
    // to pi and would need a second, worse editor to manage it.
    const { runner, calls } = fakeDocker();
    const sb = new CompanionSidebar(CFG, runner);
    sb.focus("h");
    await new Promise((r) => setTimeout(r, 5));
    expect(sb.view().focused).toBe(true);
    const sent = calls.filter((c) => c.includes("send-keys"));
    expect(sent.length).toBe(1);
    expect(sent[0]).toEqual(expect.arrayContaining(["-l", "h"]));
    sb.blur();
    expect(sb.view().focused).toBe(false);
    sb.stop();
  });

  it("has no draft state at all (the regression this prevents)", () => {
    const { runner } = fakeDocker();
    const sb = new CompanionSidebar(CFG, runner);
    // Structural, not prompted: if a draft field comes back, this fails.
    expect("input" in (sb as unknown as Record<string, unknown>)).toBe(false);
    expect("input" in (sb.view() as unknown as Record<string, unknown>)).toBe(false);
    sb.stop();
  });

  it("does not take focus while the companion is down", () => {
    const { runner } = fakeDocker();
    const sb = new CompanionSidebar(CFG, runner, { available: () => false });
    sb.focus("h");
    expect(sb.view().focused).toBe(false);
    sb.stop();
  });

  it("resizes from the seam and clamps both ends", () => {
    const { runner } = fakeDocker();
    const sb = new CompanionSidebar(CFG, runner);
    expect(sb.resizeFromPointer(160, 101)).toBe(60);
    expect(sb.preferredWidth).toBe(60);
    expect(sidebarWidth(160, { preferredWidth: sb.preferredWidth })).toBe(60);
    // No collapse to remember the width across: the class has no such state.
    expect("collapsed" in sb).toBe(false);
    expect("toggleCollapse" in sb).toBe(false);
    expect(sb.resizeFromPointer(160, 159)).toBe(SIDEBAR_MIN_WIDTH);
    expect(sb.resizeFromPointer(160, 1)).toBe(160 - SIDEBAR_MIN_INNER_COLS);
    sb.stop();
  });

  it("carries orchestrator-supplied header facts into the view", () => {
    const { runner } = fakeDocker();
    const sb = new CompanionSidebar(CFG, runner);
    sb.setHeader({ day: "2026-08-21", memory: "ok", lastWake: "3m ago" });
    sb.setAlerts([{ tier: "notice", title: "n", ts: "10:00" }]);
    expect(sb.view().header).toMatchObject({
      day: "2026-08-21",
      memory: "ok",
      lastWake: "3m ago",
      up: true,
    });
    expect(sb.view().alerts).toHaveLength(1);
    sb.stop();
  });
});

it("cancels already queued Enter after a failed character, then admits fresh input", async () => {
  let release!: () => void;
  const sent: string[][] = [];
  let first = true;
  const runner: DockerRunner = async (argv) => {
    if (argv[3] !== "send-keys") return OK;
    sent.push(argv.slice(6));
    if (first) {
      first = false;
      await new Promise<void>((r) => (release = r));
      return FAIL;
    }
    return OK;
  };
  const sb = new CompanionSidebar(CFG, runner);
  const a = sb.sendKeys(Buffer.from("a"));
  const enter = sb.sendKeys(Buffer.from("\r"));
  await Promise.resolve();
  release();
  await expect(a).rejects.toThrow();
  await expect(enter).rejects.toThrow();
  expect(sent).toEqual([["-l", "--", "a"]]);
  await sb.sendKeys(Buffer.from("b"));
  expect(sent.at(-1)).toEqual(["-l", "--", "b"]);
  sb.stop();
});
