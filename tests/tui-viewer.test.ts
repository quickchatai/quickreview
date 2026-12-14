// The board's transcript viewer (src/tui/viewer.ts): which surface a PR's
// runtime gets, how a LiveEvent log reads as a transcript, and what the viewer
// asks the box for. The logs here are a replay of a recorded PR session through
// the LiveEvent writer (the real write path) and hand-written ones where the
// test needs to name the bytes.
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { TUI_DEFAULTS, type TuiConfig } from "../src/config.js";
import { piHeader } from "../src/tui/board.js";
import { stripAnsi } from "../src/tui/paint.js";
import { liveListArgv, liveReadArgv } from "../src/tui/remote.js";
import { TranscriptViewer, paneSurface, surfaceSession, wrapRow } from "../src/tui/viewer.js";
import { eventsFromSession, mkReplayRoot, replay, type Replayed } from "./helpers/live-replay.js";
import { stateDirRunner } from "./helpers/live-state-runner.js";
import { readLiveEvents } from "@quickchatai/pi-quickreview/src/live/events.js";
import { projectRoundProgress } from "@quickchatai/pi-quickreview/src/live/projection.js";

const tmp = mkdtempSync(join(tmpdir(), "tui-viewer-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

const text = (lines: readonly string[] | undefined): string[] =>
  (lines ?? []).map((l) => stripAnsi(l));

describe("paneSurface — the runtime picks the surface, nothing else does", () => {
  it("absent or tmux is the viewer: the bot runs no `pr-<n>` tmux session to mirror", () => {
    expect(paneSurface(undefined, 7)).toEqual({ kind: "viewer" });
    expect(paneSurface("tmux", 7)).toEqual({ kind: "viewer" });
  });

  it("worker, answer and idle get the viewer", () => {
    for (const r of ["worker", "answer", "idle"])
      expect(paneSurface(r, 7), r).toEqual({ kind: "viewer" });
  });

  it("debug and takeover are pi terminals of their own tmux sessions", () => {
    expect(paneSurface("debug", 7)).toEqual({ kind: "terminal", session: "debug-pr-7" });
    expect(paneSurface("takeover", 7)).toEqual({ kind: "terminal", session: "takeover-pr-7" });
  });

  it("a runtime it does not know is the viewer, which only reads — never a terminal to type into", () => {
    expect(paneSurface("quantum", 7)).toEqual({ kind: "viewer" });
    expect(paneSurface("", 7).kind).toBe("viewer");
  });

  it("only a pi terminal has a tmux session, and it is never `pr-<n>`", () => {
    expect(surfaceSession(paneSurface("worker", 7))).toBeUndefined();
    expect(surfaceSession(paneSurface("debug", 7))).toBe("debug-pr-7");
    expect(surfaceSession(paneSurface("takeover", 7))).toBe("takeover-pr-7");
    for (const r of [undefined, "tmux", "idle", "quantum"])
      expect(surfaceSession(paneSurface(r, 7)), String(r)).toBeUndefined();
  });
});

describe("liveReadArgv / liveListArgv", () => {
  const LOCAL: TuiConfig = { ...TUI_DEFAULTS, target: "local", sudo_docker: false };

  it("cats the whole file, or tails from the byte after the last one read", () => {
    const rel = ["pr-7", "r2", "main.jsonl"];
    expect(liveReadArgv(TUI_DEFAULTS, rel)).toEqual([
      "cat",
      "/opt/quickreview/state/live/pr-7/r2/main.jsonl",
    ]);
    expect(liveReadArgv(TUI_DEFAULTS, rel, 0)).toEqual(liveReadArgv(TUI_DEFAULTS, rel));
    expect(liveReadArgv(TUI_DEFAULTS, rel, 1234)).toEqual([
      "tail",
      "-c",
      "+1235",
      "/opt/quickreview/state/live/pr-7/r2/main.jsonl",
    ]);
  });

  it("is the same command on both transports; the laptop one runs it in the container", () => {
    const rel = ["pr-7", "r2", "main.jsonl"];
    const vm = liveReadArgv(TUI_DEFAULTS, rel, 10);
    const laptop = liveReadArgv(LOCAL, rel, 10);
    expect(laptop).toEqual(["docker", "exec", "quickreview-sandbox", ...vm]);
    expect(liveListArgv(TUI_DEFAULTS, ["pr-7"])).toEqual([
      "ls",
      "-1",
      "/opt/quickreview/state/live/pr-7",
    ]);
    expect(liveListArgv(LOCAL, ["pr-7"]).slice(3)).toEqual(liveListArgv(TUI_DEFAULTS, ["pr-7"]));
  });

  it("refuses a path component that is not a plain token", () => {
    for (const bad of ["..", "a/b", "", "-x", "a b", "a;b"])
      expect(() => liveReadArgv(TUI_DEFAULTS, ["pr-7", bad])).toThrow(/not a live log path/);
  });
});

describe("wrapRow", () => {
  it("leaves a row that fits, breaks at spaces, and keeps the indent", () => {
    expect(wrapRow("    short", 20)).toEqual(["    short"]);
    expect(wrapRow("    the quick brown fox jumps", 16)).toEqual([
      "    the quick",
      "    brown fox",
      "    jumps",
    ]);
  });

  it("hard-breaks a word longer than the row, and never exceeds the width", () => {
    const rows = wrapRow("x".repeat(25), 10);
    expect(rows).toEqual(["x".repeat(10), "x".repeat(10), "x".repeat(5)]);
    for (const w of [4, 7, 13]) {
      const wrapped = wrapRow("ab cdefghij klm nopqrstuvwxyz 日本語のテキスト end", w);
      expect(wrapped.join("").replace(/ /g, "")).toBe(
        "abcdefghijklmnopqrstuvwxyz日本語のテキストend",
      );
    }
  });
});

// ---- hand-written logs -----------------------------------------------------------

const ROOT = (name: string): string => join(tmp, name);

let clock = 0;
const line = (seq: number, body: Record<string, unknown>): string =>
  JSON.stringify({
    v: 1,
    seq,
    at: `2026-10-19T12:${String(Math.floor(seq / 60) % 60).padStart(2, "0")}:${String(seq % 60).padStart(2, "0")}.000Z`,
    ...body,
  }) + "\n";

function put(root: string, rel: string, lines: string): string {
  const path = join(root, "state", "live", rel);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, lines);
  return path;
}

/** Round `round` of PR 7: a user order, streamed assistant text, a lens call
 * that started two `pass-security` sessions (L1, L2), and a settled turn. */
function mainLog(round: number, over: { settle?: boolean } = {}): string {
  const bodies: Array<Record<string, unknown>> = [
    {
      type: "session_start",
      stream: "main",
      key: "pr-7",
      round,
      pr: 7,
      session: "s7",
    },
    { type: "agent_start" },
    { type: "message_start", role: "user", text: `Round order for PR 7 round ${round}` },
    { type: "message_delta", text: "Looking at " },
    { type: "message_delta", text: "the diff\nsecond line" },
    { type: "message_end", role: "assistant", stop_reason: "toolUse", tool_calls: ["lens"] },
    {
      type: "tool_start",
      id: "t1",
      tool: "lens",
      executions: [{ agent: "pass-security--deep" }, { agent: "pass-security--deep" }],
    },
    {
      type: "tool_update",
      id: "t1",
      tool: "lens",
      n: 2,
      results: [
        {
          slot: 0,
          agent: "pass-security--deep",
          id: "L1",
          progress: { status: "running", tool_count: 2 },
        },
        {
          slot: 1,
          agent: "pass-security--deep",
          id: "L2",
          progress: { status: "running", tool_count: 1 },
        },
      ],
    },
  ];
  if (over.settle !== false) bodies.push({ type: "agent_settled", aborted: false });
  return bodies.map((b, i) => line(i + 1, b)).join("");
}

function lensLog(id: string, round: number, said: string): string {
  return [
    {
      type: "session_start",
      stream: "lens",
      key: "pr-7",
      round,
      pr: 7,
      session: `lens-${id}`,
      lens_id: id,
      agent: "pass-security--deep",
    },
    { type: "message_delta", text: said },
  ]
    .map((b, i) => line(i + 1, b))
    .join("");
}

function fixture(name: string): string {
  const root = ROOT(name);
  put(root, "pr-7/r1/main.jsonl", mainLog(1));
  put(root, "pr-7/r1/lens-L1.jsonl", lensLog("L1", 1, "first lens speaking"));
  put(root, "pr-7/r1/lens-L2.jsonl", lensLog("L2", 1, "second lens speaking"));
  return root;
}

function viewerOver(root: string, over: { now?: () => number } = {}) {
  const runner = stateDirRunner(root);
  let updates = 0;
  const v = new TranscriptViewer(
    TUI_DEFAULTS,
    runner.ssh,
    () => updates++,
    0,
    over.now ?? (() => clock),
  );
  v.setViewport({ cols: 60, rows: 6 });
  return { v, runner, updates: () => updates };
}

const lists = (calls: string[][]): string[][] => calls.filter((c) => c[0] === "ls");
const reads = (calls: string[][]): string[][] =>
  calls.filter((c) => c[0] === "cat" || c[0] === "tail");

describe("TranscriptViewer — a hand-written round", () => {
  it("reads the main log as a transcript: the order, streamed text joined into its line, the tool call", async () => {
    const { v, updates } = viewerOver(fixture("main"));
    await v.refresh(7);
    expect(updates()).toBe(1);
    const view = v.view(7)!;
    const lines = text(view.lines);
    expect(view.missing).toBe(false);
    expect(lines.some((l) => l.includes("> Round order for PR 7 round 1"))).toBe(true);
    expect(lines).toContain("    Looking at the diff");
    expect(lines).toContain("    second line");
    expect(lines.join(" ")).toMatch(/tool lens pass-security--deep, pass-security--deep/);
    expect(lines.some((l) => /agent settled/.test(l))).toBe(true);
    // the assistant's text streamed, so message_end does not print it again
    expect(lines.filter((l) => l.includes("Looking at")).length).toBe(1);
    expect(view.viewer).toMatchObject({
      round: 1,
      rounds: 1,
      roundIndex: 1,
      atLatest: true,
      stream: "main",
      streamIndex: 1,
      streams: 3,
      live: false,
    });
  });

  it("strips terminal control bytes out of foreign text", async () => {
    const root = ROOT("hostile");
    put(
      root,
      "pr-7/r1/main.jsonl",
      line(1, { type: "message_start", role: "user", text: "a\x1b[2Jb\x07\rc" }) +
        line(2, { type: "message_delta", text: "x\x1b]0;title\x07y\x9bz" }),
    );
    const { v } = viewerOver(root);
    await v.refresh(7);
    for (const l of v.view(7)!.lines) {
      // only our own SGR styling may be left
      expect(l.replace(/\x1b\[[0-9;]*m/g, "")).not.toMatch(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/);
    }
  });

  // A line's envelope can parse while its body is malformed. The read has
  // already moved past the batch, so a throw here lost every later event of
  // it for good. MUTATION: drop the try/catch around `this.one(e)` in
  // LogState.ingest — this fails.
  it("a malformed event body is named and skipped; the rest of the read still shows", async () => {
    const root = ROOT("malformed");
    put(
      root,
      "pr-7/r1/main.jsonl",
      line(1, { type: "message_start", role: "user", text: "the order" }) +
        line(2, { type: "tool_update", id: "t", tool: "lens", n: 1 }) +
        line(3, { type: "message_start", role: "user", text: "after the bad line" }),
    );
    const { v } = viewerOver(root);
    await v.refresh(7);
    const lines = text(v.view(7)!.lines).join("\n");
    expect(lines).toContain("> the order");
    expect(lines).toContain("(unreadable tool_update event #2 skipped)");
    expect(lines).toContain("> after the bad line");
  });

  it("wraps to the pane width", async () => {
    const root = ROOT("wide");
    put(
      root,
      "pr-7/r1/main.jsonl",
      line(1, { type: "message_delta", text: `${"word ".repeat(40)}end` }),
    );
    const { v } = viewerOver(root);
    await v.refresh(7);
    const lines = text(v.view(7)!.lines);
    expect(lines.length).toBeGreaterThan(3);
    for (const l of lines) expect(l.length).toBeLessThanOrEqual(60);
    expect(lines.join(" ").replace(/\s+/g, " ")).toContain("word word word");
  });

  it("asks for only what was appended: cat once, then tail -c +<offset>", async () => {
    const root = fixture("tail");
    const { v, runner } = viewerOver(root);
    await v.refresh(7);
    const first = reads(runner.calls).at(-1)!;
    expect(first[0]).toBe("cat");
    const path = join(root, "state/live/pr-7/r1/main.jsonl");
    const size = readFileSync(path).length;
    appendFileSync(path, line(10, { type: "message_delta", text: "late news" }));
    await v.refresh(7);
    const second = reads(runner.calls).at(-1)!;
    expect(second.slice(0, 3)).toEqual(["tail", "-c", `+${size + 1}`]);
    expect(text(v.view(7)!.lines).join("\n")).toContain("late news");
  });

  it("leaves a half-written last line for the next read, then shows it whole", async () => {
    const root = ROOT("torn");
    const path = put(root, "pr-7/r1/main.jsonl", line(1, { type: "message_delta", text: "whole" }));
    const { v } = viewerOver(root);
    await v.refresh(7);
    const whole = line(2, { type: "message_delta", text: " and later" });
    appendFileSync(path, whole.slice(0, 20));
    await v.refresh(7);
    expect(text(v.view(7)!.lines)).toEqual(["    whole"]);
    appendFileSync(path, whole.slice(20));
    await v.refresh(7);
    expect(text(v.view(7)!.lines)).toEqual(["    whole and later"]);
  });

  it("follows the tail by default and parks a stable window above it", async () => {
    const root = ROOT("park");
    const body = Array.from({ length: 30 }, (_, i) =>
      line(i + 1, { type: "message_start", role: "user", text: `row ${i + 1}` }),
    ).join("");
    const path = put(root, "pr-7/r1/main.jsonl", body);
    const { v } = viewerOver(root);
    await v.refresh(7);
    expect(v.offsetFor(7)).toBe(0);
    // bottom-anchored: the last rows are the tail
    expect(text(v.view(7)!.lines).at(-1)).toContain("row 30");

    expect(v.scroll(7, 2)).toBe(6); // two notches of three rows
    const before = text(v.view(7)!.lines);
    const shown = (view: ReturnType<typeof v.view>): string[] =>
      text(view!.lines)
        .slice(0, view!.lines.length - view!.offset)
        .slice(-6);
    const parked = shown(v.view(7));

    // three more rows arrive while parked: the window keeps its text
    appendFileSync(
      path,
      [31, 32, 33]
        .map((n) => line(n, { type: "message_start", role: "user", text: `row ${n}` }))
        .join(""),
    );
    await v.refresh(7);
    expect(v.offsetFor(7)).toBe(9);
    expect(shown(v.view(7))).toEqual(parked);
    expect(text(v.view(7)!.lines).length).toBe(before.length + 3);

    // End follows the tail again
    v.setOffset(7, 0);
    expect(text(v.view(7)!.lines).at(-1)).toContain("row 33");
    // the top of the log is the limit
    expect(v.setOffset(7, 10_000)).toBe(33 - 6);
    expect(v.page(7, -1)).toBe(33 - 6 - 5);
  });

  it("steps through the streams: main, then each lens the main log named", async () => {
    const { v, runner } = viewerOver(fixture("streams"));
    await v.refresh(7);
    v.stepStream(7, 1);
    await v.refresh(7);
    let view = v.view(7)!;
    expect(view.viewer).toMatchObject({
      stream: "pass-security--deep",
      streamIndex: 2,
      streams: 3,
    });
    expect(text(view.lines).join("\n")).toContain("first lens speaking");
    expect(reads(runner.calls).some((c) => c.at(-1)!.endsWith("/r1/lens-L1.jsonl"))).toBe(true);

    v.stepStream(7, 1);
    await v.refresh(7);
    view = v.view(7)!;
    expect(view.viewer?.streamIndex).toBe(3);
    expect(text(view.lines).join("\n")).toContain("second lens speaking");

    v.stepStream(7, 1); // past the last: stays
    expect(v.view(7)!.viewer?.streamIndex).toBe(3);
    v.stepStream(7, -1);
    v.stepStream(7, -1);
    expect(v.view(7)!.viewer).toMatchObject({ stream: "main", streamIndex: 1 });
    expect(text(v.view(7)!.lines).join("\n")).toContain("Round order");
  });

  it("a progress row picks its lens: the nth run of that lens the main log named", async () => {
    const { v } = viewerOver(fixture("rows"));
    await v.refresh(7);
    expect(v.selectLens(7, 1, "pass-security", 1)).toBe(true);
    await v.refresh(7);
    expect(text(v.view(7)!.lines).join("\n")).toContain("second lens speaking");
    expect(v.selectLens(7, 1, "pass-security", 0)).toBe(true);
    await v.refresh(7);
    expect(text(v.view(7)!.lines).join("\n")).toContain("first lens speaking");
    // a lens the round never started has no transcript to show
    expect(v.selectLens(7, 1, "pass-tests", 0)).toBe(false);
    expect(v.view(7)!.viewer?.stream).toBe("pass-security--deep");
    // nor a run of a lens the main log has not named: never another run instead
    // (MUTATION: fall back to `runs.at(-1)` again — the third run opens the
    // second's transcript, red)
    expect(v.selectLens(7, 1, "pass-security", 2)).toBe(false);
    await v.refresh(7);
    expect(text(v.view(7)!.lines).join("\n")).toContain("first lens speaking");
    // a row of another round picks nothing in the round the viewer shows
    // (MUTATION: drop the round check from selectLens — r2's second run opens
    // r1's, red)
    expect(v.selectLens(7, 2, "pass-security", 1)).toBe(false);
    expect(text(v.view(7)!.lines).join("\n")).toContain("first lens speaking");
  });

  it("follows the newest round, and a past round stays pinned and is read no more", async () => {
    const root = fixture("rounds");
    const { v, runner } = viewerOver(root, { now: () => clock });
    await v.refresh(7);
    expect(v.view(7)!.viewer).toMatchObject({ round: 1, rounds: 1, atLatest: true });

    put(root, "pr-7/r2/main.jsonl", mainLog(2, { settle: false }));
    clock += 10_000; // past the listing throttle
    await v.refresh(7);
    expect(v.view(7)!.viewer).toMatchObject({ round: 2, rounds: 2, roundIndex: 2, atLatest: true });
    expect(v.view(7)!.viewer?.live).toBe(true);
    expect(text(v.view(7)!.lines).join("\n")).toContain("round 2");

    v.stepRound(7, -1);
    expect(v.view(7)!.viewer).toMatchObject({ round: 1, atLatest: false });
    clock += 10_000;
    await v.refresh(7); // one last catch-up read of r1, which r2 has replaced
    expect(text(v.view(7)!.lines).join("\n")).toContain("round 1");
    runner.calls.length = 0;
    clock += 10_000;
    await v.refresh(7);
    // r1 is final now: not read again
    const asked = reads(runner.calls).map((c) => c.at(-1)!);
    expect(asked.some((p) => p.includes("/r1/"))).toBe(false);

    put(root, "pr-7/r3/main.jsonl", mainLog(3, { settle: false }));
    clock += 10_000;
    await v.refresh(7);
    expect(v.view(7)!.viewer).toMatchObject({ round: 1, rounds: 3, atLatest: false }); // pinned
    v.stepRound(7, 1);
    v.stepRound(7, 1);
    expect(v.view(7)!.viewer).toMatchObject({ round: 3, atLatest: true }); // follows again
    v.stepRound(7, 1); // past the newest: stays
    expect(v.view(7)!.viewer?.round).toBe(3);
  });

  it("lists the box only every few seconds, but reads the log every tick", async () => {
    const { v, runner } = viewerOver(fixture("throttle"));
    await v.refresh(7);
    const first = lists(runner.calls).length;
    expect(first).toBe(2); // the PR's rounds, then the round's logs
    await v.refresh(7);
    await v.refresh(7);
    expect(lists(runner.calls).length).toBe(first);
    expect(reads(runner.calls).length).toBeGreaterThanOrEqual(3);
    clock += 4_000;
    await v.refresh(7);
    expect(lists(runner.calls).length).toBe(first + 2);
  });

  it("says so when a PR has no round log, and when the box cannot be read", async () => {
    const empty = viewerOver(ROOT("nothing-here"));
    await empty.v.refresh(9);
    expect(text(empty.v.view(9)!.lines)).toEqual([
      "no transcript for #9 yet — it has no round log",
    ]);
    expect(empty.v.view(9)!.viewer?.round).toBeUndefined();

    const broken = new TranscriptViewer(
      TUI_DEFAULTS,
      async () => ({ ok: false, stdout: "", stderr: "ssh: connect timed out", code: 255 }),
      () => {},
      0,
      () => clock,
    );
    await broken.refresh(9);
    expect(text(broken.view(9)!.lines)[0]).toMatch(/could not be read: ssh: connect timed out/);
  });

  it("before the first read it says it is waiting, and a view of no PR is nothing", () => {
    const { v } = viewerOver(ROOT("unread"));
    expect(text(v.view(7)!.lines)).toEqual(["waiting for the first read…"]);
    expect(v.view(undefined)).toBeUndefined();
  });

  it("invalidate forgets a PR", async () => {
    const { v } = viewerOver(fixture("forget"));
    await v.refresh(7);
    v.invalidate(7);
    expect(text(v.view(7)!.lines)).toEqual(["waiting for the first read…"]);
  });
});

// ---- a recorded session, replayed through the writer --------------------------------

describe("TranscriptViewer — a recorded PR session", () => {
  const done: Replayed[] = [];
  afterEach(() => {
    for (const r of done.splice(0)) r.cleanup();
  });

  it("reads back the round the LiveEvent writer logged from it", async () => {
    const root = mkReplayRoot(5409);
    const session = readFileSync(
      join(import.meta.dirname, "fixtures", "live-events", "pr-session.jsonl"),
      "utf8",
    );
    done.push(replay({ root, pr: 5409, events: eventsFromSession(session, root) }));
    const { v } = viewerOver(root);
    await v.refresh(5409);
    const view = v.view(5409)!;
    const lines = text(view.lines);
    expect(lines.some((l) => l.includes("> Round order for PR 5409."))).toBe(true);
    expect(lines.some((l) => /tool bash/.test(l))).toBe(true);
    expect(lines.some((l) => /agent settled/.test(l))).toBe(true);
    expect(view.viewer).toMatchObject({ round: 1, rounds: 1, stream: "main", live: false });
    expect(view.lines.length).toBeGreaterThan(10);
  });
});

describe("TranscriptViewer — selfimprove src-tui-9", () => {
  const rows = (from: number, to: number): string =>
    Array.from({ length: to - from + 1 }, (_, i) =>
      line(from + i, { type: "message_start", role: "user", text: `row ${from + i}` }),
    ).join("");

  it("following a newly listed round starts at its tail, like stepping onto it", async () => {
    const root = ROOT("auto-follow");
    put(root, "pr-7/r1/main.jsonl", rows(1, 30));
    const { v } = viewerOver(root);
    await v.refresh(7);
    expect(v.scroll(7, 2)).toBe(6);
    put(root, "pr-7/r2/main.jsonl", rows(1, 30));
    clock += 10_000;
    await v.refresh(7);
    expect(v.view(7)!.viewer?.round).toBe(2);
    expect(v.offsetFor(7)).toBe(0);
    expect(text(v.view(7)!.lines).at(-1)).toContain("row 30");
  });

  it("a failed refresh over cached rows is marked stale, and clears on recovery", async () => {
    const root = ROOT("stale");
    put(root, "pr-7/r1/main.jsonl", rows(1, 5));
    const inner = stateDirRunner(root);
    let down = false;
    const v = new TranscriptViewer(
      TUI_DEFAULTS,
      async (h, a, o) =>
        down ? { ok: false, stdout: "", stderr: "ssh: timed out", code: 255 } : inner.ssh(h, a, o),
      () => {},
      0,
      () => clock,
    );
    v.setViewport({ cols: 60, rows: 6 });
    await v.refresh(7);
    expect(v.view(7)!.stale).toBe(false);
    down = true;
    await v.refresh(7);
    expect(text(v.view(7)!.lines).join("\n")).toContain("row 5");
    expect(v.view(7)!.stale).toBe(true);
    down = false;
    await v.refresh(7);
    expect(v.view(7)!.stale).toBe(false);
  });

  it("a parked window stays put once the row cap drops old rows", async () => {
    const root = ROOT("cap");
    const path = put(root, "pr-7/r1/main.jsonl", rows(1, 4000));
    const { v } = viewerOver(root);
    await v.refresh(7);
    v.scroll(7, 2);
    const shown = (view: ReturnType<typeof v.view>): string[] =>
      text(view!.lines)
        .slice(0, view!.lines.length - view!.offset)
        .slice(-6);
    const parked = shown(v.view(7));
    appendFileSync(path, rows(4001, 4001));
    await v.refresh(7);
    expect(shown(v.view(7))).toEqual(parked);
  });

  // d8a14a7a127d: an empty listing used to count as "never listed", so a PR
  // with no transcript (or a round with no logs yet) listed the box on every
  // refresh instead of every few seconds.
  it("a PR with no transcript, or a round with no logs, is listed on the throttle too", async () => {
    const roots = {
      "no directory": ROOT("no-dir"),
      "no round": ROOT("no-round"),
      "an empty round": ROOT("empty-round"),
    };
    mkdirSync(join(roots["no round"], "state", "live", "pr-7"), { recursive: true });
    mkdirSync(join(roots["an empty round"], "state", "live", "pr-7", "r1"), { recursive: true });
    for (const [what, root] of Object.entries(roots)) {
      const { v, runner } = viewerOver(root);
      await v.refresh(7);
      const first = lists(runner.calls).length;
      await v.refresh(7);
      await v.refresh(7);
      expect(lists(runner.calls).length, what).toBe(first);
      clock += 4_000;
      await v.refresh(7);
      expect(lists(runner.calls).length, what).toBe(first * 2);
    }
  });

  it("stepping onto another round lists it at once, whatever the clock says", async () => {
    const root = fixture("step-lists");
    put(root, "pr-7/r2/main.jsonl", mainLog(2));
    const { v, runner } = viewerOver(root);
    await v.refresh(7);
    v.stepRound(7, -1);
    runner.calls.length = 0;
    await v.refresh(7);
    expect(lists(runner.calls).map((c) => c.at(-1)!.split("/").at(-1))).toEqual(["pr-7", "r1"]);
    expect(v.view(7)!.viewer).toMatchObject({ round: 1, streams: 3 });
  });

  // 589df815763d: a round whose log listing failed showed `main` alone (or the
  // previous round's lenses) as a known inventory. Unread is unknown.
  it("a round whose log listing failed shows an unknown stream count, never a guessed one", async () => {
    const root = fixture("files-unread");
    const inner = stateDirRunner(root);
    let down = true;
    const v = new TranscriptViewer(
      TUI_DEFAULTS,
      async (h, a, o) =>
        down && a[0] === "ls" && /\/r\d+$/.test(a.at(-1)!)
          ? { ok: false, stdout: "", stderr: "ls: Permission denied", code: 2 }
          : inner.ssh(h, a, o),
      () => {},
      0,
      () => clock,
    );
    v.setViewport({ cols: 60, rows: 6 });
    await v.refresh(7);
    expect(v.view(7)!.viewer).toMatchObject({ round: 1, stream: "main", streamIndex: 1 });
    expect(v.view(7)!.viewer?.streams).toBeUndefined();
    expect(stripAnsi(piHeader(7, v.view(7)))).toContain("main (1/?)");
    // `]` has no inventory to step through: it stays on main.
    v.stepStream(7, 1);
    expect(v.view(7)!.viewer?.stream).toBe("main");

    down = false;
    clock += 4_000;
    await v.refresh(7);
    expect(v.view(7)!.viewer?.streams).toBe(3);
    v.stepStream(7, 1);
    expect(v.view(7)!.viewer?.stream).toBe("pass-security--deep");

    // A later failure keeps the last names it read, but not the claim that
    // they are current.
    down = true;
    clock += 4_000;
    await v.refresh(7);
    expect(v.view(7)!.viewer).toMatchObject({ stream: "pass-security--deep", streamIndex: 2 });
    expect(v.view(7)!.viewer?.streams).toBeUndefined();
    expect(stripAnsi(piHeader(7, v.view(7)))).toContain("(2/?)");

    // A newly followed round whose listing failed never borrows the old
    // round's lenses (its main log names L1 and L2 as well).
    put(root, "pr-7/r2/main.jsonl", mainLog(2));
    clock += 4_000;
    await v.refresh(7);
    expect(v.view(7)!.viewer).toMatchObject({ round: 2, stream: "main" });
    expect(v.view(7)!.viewer?.streams).toBeUndefined();
    v.stepStream(7, 1);
    expect(v.view(7)!.viewer?.stream).toBe("main");
  });

  it("the log cache stays bounded across visited rounds, main logs included", async () => {
    const root = ROOT("bounded");
    for (let r = 1; r <= 12; r++) put(root, `pr-7/r${r}/main.jsonl`, rows(1, 2));
    const { v } = viewerOver(root);
    await v.refresh(7);
    for (let i = 0; i < 11; i++) {
      v.stepRound(7, -1);
      await v.refresh(7);
    }
    const logs = (v as unknown as { prs: Map<number, { logs: Map<string, unknown> }> }).prs.get(
      7,
    )!.logs;
    expect(logs.size).toBeLessThanOrEqual(8);
    expect(text(v.view(7)!.lines).join("\n")).toContain("row 2");
  });
});

describe("TranscriptViewer — selfimprove b5-p12", () => {
  const rows = (from: number, to: number): string =>
    Array.from({ length: to - from + 1 }, (_, i) =>
      line(from + i, { type: "message_start", role: "user", text: `row ${from + i}` }),
    ).join("");
  const shown = (view: ReturnType<TranscriptViewer["view"]>, height = 6): string[] =>
    text(view!.lines)
      .slice(0, view!.lines.length - view!.offset)
      .slice(-height);
  type Inside = { prs: Map<number, { logs: Map<string, object> }> };

  // cfb99db5b661
  it("a long log read once keeps only the rows it can show, not the ones the cap dropped", async () => {
    const root = ROOT("evicted");
    put(root, "pr-7/r1/main.jsonl", rows(1, 4100));
    put(root, "pr-7/r2/main.jsonl", rows(1, 2));
    const { v } = viewerOver(root);
    await v.refresh(7);
    v.stepRound(7, -1);
    await v.refresh(7); // r1, read once and final: it is never ingested again
    expect(text(v.view(7)!.lines).at(-1)).toContain("row 4100");
    const log = (v as unknown as Inside).prs.get(7)!.logs.get("1/main.jsonl")!;
    // Every row the cached log holds, in any field: no more than its cap.
    // (MUTATION: keep the dropped rows on the log again — 4100, red)
    const held = Object.values(log)
      .filter((x): x is unknown[] => Array.isArray(x))
      .reduce((n, a) => n + a.length, 0);
    expect(held).toBeLessThanOrEqual(4000);
  });

  /** A round whose lens call names its two `pass-security` runs one line at a
   * time, in the order `named` gives (slot, id); L1 and L2 have logs. */
  function slotted(name: string, named: Array<[slot: number, id: string]>): string {
    const root = ROOT(name);
    const bodies: Array<Record<string, unknown>> = [
      { type: "session_start", stream: "main", key: "pr-7", round: 1, pr: 7, session: "s7" },
      { type: "agent_start" },
      {
        type: "tool_start",
        id: "t1",
        tool: "lens",
        executions: [{ agent: "pass-security--deep" }, { agent: "pass-security--deep" }],
      },
      ...named.map(([slot, id]) => ({
        type: "tool_update",
        id: "t1",
        tool: "lens",
        n: 2,
        results: [
          {
            slot,
            agent: "pass-security--deep",
            id,
            progress: { status: "running", tool_count: 1 },
          },
        ],
      })),
    ];
    put(root, "pr-7/r1/main.jsonl", bodies.map((b, i) => line(i + 1, b)).join(""));
    put(root, "pr-7/r1/lens-L1.jsonl", lensLog("L1", 1, "slot zero speaking"));
    put(root, "pr-7/r1/lens-L2.jsonl", lensLog("L2", 1, "slot one speaking"));
    return root;
  }

  /** The executions the board's progress panel numbers, in its order. */
  const panelOrder = (root: string): Array<string | undefined> =>
    projectRoundProgress(
      readLiveEvents(join(root, "state/live/pr-7/r1/main.jsonl")).events,
    )!.snapshot!.agents.map((a) => a.execution_id);

  // eb2d6b12ce23
  it("a progress row picks the run in its own slot, whichever run the log named first", async () => {
    const root = slotted("slot-order", [
      [1, "L2"],
      [0, "L1"],
    ]);
    // The panel's first pass-security row is slot 0's execution.
    expect(panelOrder(root)).toEqual(["t1:pass-security--deep", "t1:pass-security--deep#2"]);
    const { v } = viewerOver(root);
    await v.refresh(7);
    expect(v.selectLens(7, 1, "pass-security", 0)).toBe(true);
    await v.refresh(7);
    // (MUTATION: index the runs by first appearance again — slot one's, red)
    expect(text(v.view(7)!.lines).join("\n")).toContain("slot zero speaking");
    expect(v.selectLens(7, 1, "pass-security", 1)).toBe(true);
    await v.refresh(7);
    expect(text(v.view(7)!.lines).join("\n")).toContain("slot one speaking");
  });

  // 99a2d05f5a97
  it("a row whose run no line has named picks nothing — never a named sibling in its place", async () => {
    const root = slotted("unnamed-slot", [[1, "L2"]]);
    const { v } = viewerOver(root);
    await v.refresh(7);
    // slot 0 started (the panel paints it running) but its run is not named yet
    // (MUTATION: index among the named runs only — slot one's run, red)
    expect(v.selectLens(7, 1, "pass-security", 0)).toBe(false);
    expect(v.view(7)!.viewer?.stream).toBe("main");
    expect(v.selectLens(7, 1, "pass-security", 1)).toBe(true);
    await v.refresh(7);
    expect(text(v.view(7)!.lines).join("\n")).toContain("slot one speaking");
  });

  // cd2246396fa2
  it("a CR or CRLF in streamed or whole assistant text starts a row; no row holds a line break", async () => {
    const root = ROOT("crlf");
    put(
      root,
      "pr-7/r1/main.jsonl",
      [
        { type: "message_start", role: "assistant" },
        { type: "message_delta", text: "first\r\nsecond\r" },
        // the CRLF split across two deltas: its LF opens no empty row
        { type: "message_delta", text: "\nthird\rfourth" },
        { type: "message_end", role: "assistant", text: "first\r\nsecond\r\nthird\rfourth" },
        { type: "message_start", role: "assistant" },
        { type: "message_end", role: "assistant", text: "end one\r\nend two" },
      ]
        .map((b, i) => line(i + 1, b))
        .join(""),
    );
    const { v } = viewerOver(root);
    await v.refresh(7);
    const lines = text(v.view(7)!.lines);
    expect(lines.filter((l) => /[\r\n]/.test(l))).toEqual([]);
    expect(lines).toEqual([
      "    first",
      "    second",
      "    third",
      "    fourth",
      "    end one",
      "    end two",
    ]);
  });

  // 2f1bddc1336f
  it("a window parked at the top stays full when the cap drops the rows above it", async () => {
    const root = ROOT("top-cap");
    const path = put(root, "pr-7/r1/main.jsonl", rows(1, 4000));
    const { v } = viewerOver(root);
    await v.refresh(7);
    expect(v.setOffset(7, 10_000)).toBe(4000 - 6);
    appendFileSync(path, rows(4001, 4010));
    await v.refresh(7);
    // (MUTATION: clamp the view's offset to `lines.length - 1` again — one row, red)
    const window = shown(v.view(7));
    expect(window).toHaveLength(6);
    expect(window[0]).toContain("row 11");
    expect(v.offsetFor(7)).toBe(4000 - 6);
    // a scroll down from there moves at once: it starts from the painted offset
    expect(v.scroll(7, -1)).toBe(4000 - 6 - 3);
    // and a taller pane parked at the top is full as well
    v.setOffset(7, 10_000);
    v.setViewport({ cols: 60, rows: 10 });
    expect(shown(v.view(7), 10)).toHaveLength(10);
  });

  // b273bcb68f05
  it("a past round whose turn never settled is not labelled running", async () => {
    const root = ROOT("cut-off");
    put(root, "pr-7/r1/main.jsonl", mainLog(1, { settle: false }));
    const { v } = viewerOver(root, { now: () => clock });
    await v.refresh(7);
    expect(v.view(7)!.viewer?.live).toBe(true); // the newest round: its turn may still run
    put(root, "pr-7/r2/main.jsonl", mainLog(2));
    clock += 10_000;
    await v.refresh(7);
    v.stepRound(7, -1);
    await v.refresh(7); // the catch-up read: r1 is final now
    expect(v.view(7)!.viewer).toMatchObject({ round: 1, atLatest: false });
    // (MUTATION: report `running` of a final log again — true, red)
    expect(v.view(7)!.viewer?.live).toBeUndefined();
  });

  // bf981ac5ee04
  it("a stream key at either end, or a click on the shown lens, keeps the scroll position", async () => {
    const root = ROOT("edge-keys");
    put(root, "pr-7/r1/main.jsonl", mainLog(1) + rows(20, 49));
    put(root, "pr-7/r1/lens-L1.jsonl", lensLog("L1", 1, "first lens speaking"));
    put(root, "pr-7/r1/lens-L2.jsonl", lensLog("L2", 1, "second lens speaking") + rows(3, 32));
    const { v } = viewerOver(root);
    await v.refresh(7);
    expect(v.scroll(7, 1)).toBe(3);
    // (MUTATION: drop the shown-stream return from pickStream — 0, red)
    v.stepStream(7, -1); // `[` on main: there is no earlier stream
    expect(v.view(7)!.viewer?.stream).toBe("main");
    expect(v.offsetFor(7)).toBe(3);

    v.stepStream(7, 1);
    v.stepStream(7, 1);
    await v.refresh(7);
    expect(v.view(7)!.viewer?.streamIndex).toBe(3);
    expect(v.scroll(7, 1)).toBe(3);
    v.stepStream(7, 1); // `]` on the last lens
    expect(v.view(7)!.viewer?.streamIndex).toBe(3);
    expect(v.offsetFor(7)).toBe(3);
    // a click on the row of the lens already shown picks it again, in place
    expect(v.selectLens(7, 1, "pass-security", 1)).toBe(true);
    expect(v.offsetFor(7)).toBe(3);
    // a real change of stream still starts at its tail
    v.stepStream(7, -1);
    expect(v.offsetFor(7)).toBe(0);
  });
});
