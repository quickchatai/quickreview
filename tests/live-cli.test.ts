// `qcr live` (src/livecli.ts) and the live part of `qcr review status`
// (src/reviewdetach.ts): both read a run's LiveEvent logs from disk.
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  flushLiveRender,
  newRenderState,
  renderLiveEvent,
  runLive,
  type LiveCliDeps,
} from "../src/livecli.js";
import { HEARTBEAT_FILE } from "@quickchatai/pi-quickreview/src/heartbeat.js";
import { LIVE_MAIN_FILE, liveRoundDir } from "@quickchatai/pi-quickreview/src/live/events.js";
import { createLiveWriter } from "@quickchatai/pi-quickreview/src/live/writer.js";
import { CONTAINER_BEAT_STALE_MS } from "../src/containerbeat.js";
import { runDetachedVerb, type DetachDeps } from "../src/reviewdetach.js";

const tmp = mkdtempSync(join(tmpdir(), "live-cli-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

let n = 0;
const sha = "e".repeat(64);

/** A round's main log with its session start and one turn begun. */
function writeLog(roundDir: string, key: string): void {
  const sink = createLiveWriter({ dir: roundDir, env: {} }).main({
    key,
    round: 1,
    pr: 7,
    session: key,
  });
  sink.feed({ type: "agent_start" });
  sink.close();
}

/** A registry home with one run whose work dir holds a live round. */
function registry(
  opts: {
    settle?: boolean;
    exit?: boolean;
    container?: string;
    pidStart?: string;
    pidStartUtc?: string;
  } = {},
): {
  home: string;
  runId: string;
  runRoot: string;
  roundDir: string;
} {
  const home = join(tmp, `home${n++}`);
  const runId = "20261001100000-abc123";
  const dir = join(home, "runs", runId);
  const runRoot = join(dir, "work", "20261001100001-pr7");
  mkdirSync(runRoot, { recursive: true });
  writeFileSync(
    join(dir, "run.json"),
    JSON.stringify({
      run_id: runId,
      key: "pr:o/r#7",
      label: "PR o/r#7",
      argv: [],
      pid: opts.container !== undefined ? null : 4242,
      ...(opts.container !== undefined ? { container: opts.container } : {}),
      ...(opts.pidStart !== undefined ? { pid_start: opts.pidStart } : {}),
      ...(opts.pidStartUtc !== undefined ? { pid_start_utc: opts.pidStartUtc } : {}),
      started_at: 1,
    }),
  );
  const roundDir = liveRoundDir(runRoot, "review-x", 2);
  const sink = createLiveWriter({ dir: roundDir, env: {} }).main({
    key: "review-x",
    round: 2,
    pr: 7,
    session: "review-x",
  });
  sink.feed({ type: "agent_start" });
  sink.feed({
    type: "message_start",
    message: {
      role: "user",
      content: [{ type: "text", text: `order <!-- qcr-command:c1:${sha} -->` }],
    },
  });
  sink.feed({
    type: "tool_execution_start",
    toolCallId: "t",
    toolName: "lens",
    args: { agent: "pass-security", task: "x" },
  });
  sink.feed({
    type: "tool_execution_update",
    toolCallId: "t",
    toolName: "lens",
    partialResult: {
      details: {
        results: [
          {
            agent: "pass-security",
            id: "L1",
            exitCode: -1,
            progress: { status: "running", toolCount: 3, lastMessage: "tracing the bearer" },
          },
        ],
      },
    },
  });
  sink.flush();
  sink.feed({
    type: "message_update",
    assistantMessageEvent: { type: "text_delta", delta: "thinking about it" },
  });
  if (opts.settle) {
    sink.feed({
      type: "tool_execution_end",
      toolCallId: "t",
      toolName: "lens",
      result: {
        details: {
          results: [
            {
              agent: "pass-security",
              id: "L1",
              exitCode: 0,
              progress: { status: "completed", toolCount: 5 },
            },
          ],
        },
      },
      isError: false,
    });
    sink.feed({ type: "agent_settled", aborted: false });
  }
  sink.close();
  createLiveWriter({ dir: roundDir })
    .lens("L1", { key: "review-x", round: 2, pr: 7, session: "review-x", agent: "pass-security" })
    .close();
  if (opts.exit) writeFileSync(join(dir, "exit.json"), JSON.stringify({ code: 0 }));
  return { home, runId, runRoot, roundDir };
}

function cliDeps(
  home: string,
  over: Partial<LiveCliDeps> = {},
): { deps: LiveCliDeps; lines: string[] } {
  const lines: string[] = [];
  return {
    lines,
    deps: { home, out: (l) => lines.push(l), sleep: async () => {}, alive: () => true, ...over },
  };
}

describe("qcr live", () => {
  it("reads the newest run's main log as a transcript, naming the lens logs", async () => {
    const { home } = registry({ settle: true });
    const { deps, lines } = cliDeps(home);
    expect(await runLive([], false, deps)).toBe(0);
    const text = lines.join("\n");
    expect(text).toMatch(/session review-x \(review-x, round 2\)/);
    expect(text).toMatch(/> order/);
    expect(text).toMatch(/tool lens pass-security/);
    expect(text).toMatch(/pass-security running \(3 tools\) tracing the bearer/);
    expect(text).toMatch(/agent settled/);
    expect(text).toMatch(/lens logs: L1/);
  });

  it("reads one lens's log with --lens, and says which exist when the id is wrong", async () => {
    const { home, runId } = registry();
    const a = cliDeps(home);
    expect(await runLive([runId, "--lens", "L1"], false, a.deps)).toBe(0);
    expect(a.lines.join("\n")).toMatch(/lens pass-security L1/);
    const b = cliDeps(home);
    expect(await runLive([runId, "--lens", "nope"], false, b.deps)).toBe(1);
    expect(b.lines[0]).toMatch(/no lens log nope; this round has: L1/);
  });

  it("emits the raw events with --json, one per line", async () => {
    const { home, runId } = registry({ settle: true });
    const { deps, lines } = cliDeps(home);
    expect(await runLive([runId, "--json"], false, deps)).toBe(0);
    const events = lines.map((l) => JSON.parse(l));
    expect(events[0]).toMatchObject({ v: 1, seq: 1, type: "session_start" });
    expect(events.map((e) => e.seq)).toEqual(events.map((_, i) => i + 1));
  });

  it("takes a run root or a round directory as well as a run id", async () => {
    const { runRoot, roundDir } = registry({ settle: true });
    for (const arg of [runRoot, roundDir]) {
      const { deps, lines } = cliDeps(join(tmp, "elsewhere"));
      expect(await runLive([arg], false, deps)).toBe(0);
      expect(lines.join("\n")).toMatch(/session review-x/);
    }
    const { deps } = cliDeps(join(tmp, "elsewhere"));
    expect(await runLive([runRoot, "--round", "9"], false, deps)).toBe(1);
  });

  it("follows what is appended until the session settles", async () => {
    const { home, runId, roundDir } = registry();
    let polls = 0;
    const { deps, lines } = cliDeps(home, {
      sleep: async () => {
        polls++;
        if (polls === 2) {
          const more = createLiveWriter({ dir: roundDir, env: {} }).main({
            key: "review-x",
            round: 2,
            pr: 7,
            session: "review-x",
          });
          more.feed({ type: "agent_settled", aborted: false });
          more.close();
        }
      },
    });
    expect(await runLive([runId, "--follow"], false, deps)).toBe(0);
    expect(polls).toBe(2);
    expect(lines.filter((l) => /agent settled/.test(l))).toHaveLength(1);
  });

  it("stops following a run that is over", async () => {
    const { home, runId } = registry({ exit: true });
    const { deps } = cliDeps(home);
    expect(await runLive([runId, "--follow"], false, deps)).toBe(0);
  });

  it("stops following a run whose driver died", async () => {
    const { home, runId } = registry();
    const { deps } = cliDeps(home, { alive: () => false });
    expect(await runLive([runId, "--follow"], false, deps)).toBe(0);
  });

  it("with no run id, reads the run started last, whatever its id sorts as", async () => {
    // Two runs of one second: the ids sort by their random tail, not by start.
    const home = join(tmp, `home${n++}`);
    const run = (id: string, startedAt: number, key: string): void => {
      const dir = join(home, "runs", id);
      const roundDir = liveRoundDir(join(dir, "work", "w"), key, 1);
      writeLog(roundDir, key);
      writeFileSync(
        join(dir, "run.json"),
        JSON.stringify({ run_id: id, key, label: key, argv: [], pid: 1, started_at: startedAt }),
      );
    };
    run("20261001100000-ffffff", 1_000, "review-older");
    run("20261001100000-000000", 2_000, "review-newer");
    const { deps, lines } = cliDeps(home);
    expect(await runLive([], false, deps)).toBe(0);
    expect(lines.join("\n")).toMatch(/session review-newer/);
    expect(lines.join("\n")).not.toMatch(/review-older/);
  });

  it("of a run with two work roots, reads the round written last", async () => {
    const { home, runId } = registry({ settle: true });
    const work = join(home, "runs", runId, "work");
    // a root that sorts after the run's own, holding an older log
    const older = liveRoundDir(join(work, "zz-older"), "review-old", 1);
    writeLog(older, "review-old");
    const past = new Date(Date.now() - 3_600_000);
    utimesSync(join(older, LIVE_MAIN_FILE), past, past);
    const { deps, lines } = cliDeps(home);
    expect(await runLive([runId], false, deps)).toBe(0);
    expect(lines.join("\n")).toMatch(/session review-x/);
  });

  it("--follow keeps on past a turn that settled when a later turn has started", async () => {
    const { home, runId, roundDir } = registry({ settle: true });
    // The session took a follow-up: a second turn is running.
    const again = createLiveWriter({ dir: roundDir, env: {} }).main({
      key: "review-x",
      round: 2,
      pr: 7,
      session: "review-x",
    });
    again.feed({ type: "agent_start" });
    again.close();
    let polls = 0;
    const { deps, lines } = cliDeps(home, {
      sleep: async () => {
        polls++;
        if (polls > 5) throw new Error("still following");
        if (polls === 1) {
          const end = createLiveWriter({ dir: roundDir, env: {} }).main({
            key: "review-x",
            round: 2,
            pr: 7,
            session: "review-x",
          });
          end.feed({ type: "agent_settled", aborted: false });
          end.close();
        }
      },
    });
    expect(await runLive([runId, "--follow"], false, deps)).toBe(0);
    expect(polls).toBe(1);
    expect(lines.filter((l) => /agent settled/.test(l))).toHaveLength(2);
  });

  // MUTATION: drop the heartbeat check from runLive's follow loop — the
  // follow polls the stale listing for ever and this fails.
  it("stops following a container run whose driver's heartbeat has stopped", async () => {
    // The wrapper's container list is what it saw when this call started:
    // it still names a container that has since died.
    const { home, runId } = registry({ container: "qcr-review-1" });
    const dir = join(home, "runs", runId);
    const beat = (at: number): void =>
      writeFileSync(
        join(dir, HEARTBEAT_FILE),
        JSON.stringify({ seq: 1, at, pid: 9, deadline_at: null, pgids: [] }),
      );
    beat(100_000);
    let now = 101_000;
    let polls = 0;
    const { deps, lines } = cliDeps(home, {
      alive: () => {
        throw new Error("a container run has no pid");
      },
      liveContainers: () => new Set(["qcr-review-1"]),
      now: () => now,
      sleep: async () => {
        polls++;
        if (polls > 5) throw new Error("still following a dead container");
        // the beat advanced once, then the container died
        if (polls === 1) beat(102_000);
        now += (CONTAINER_BEAT_STALE_MS * 2) / 3;
      },
    });
    expect(await runLive([runId, "--follow"], false, deps)).toBe(0);
    // One poll saw the beat advance within the bound; the next found it stale.
    expect(polls).toBe(2);
    expect(lines.at(-1)).toMatch(/stopped following: .*no heartbeat/);
  });

  // A container run's listing (QCR_LIVE_REVIEWS) is as old as the call: a
  // follow that keeps reading it never sees the container go. Once the
  // driver's heartbeat stops, the follow stops and says why.
  // MUTATION: drop the heartbeat check from runLive's follow loop — the
  // follow polls the stale listing for ever and this fails.
  it("stops following a container run whose driver stopped beating, though the call's listing still has it", async () => {
    const { home, runId } = registry({ container: "qcr-review-x" });
    const clock = { t: 5_000_000 };
    let polls = 0;
    const { deps, lines } = cliDeps(home, {
      alive: () => {
        throw new Error("a container run has no pid");
      },
      liveContainers: () => new Set(["qcr-review-x"]),
      now: () => clock.t,
      sleep: async (ms) => {
        clock.t += ms;
        if (++polls > 10_000) throw new Error("still following a run nobody can see");
      },
    });
    expect(await runLive([runId, "--follow"], false, deps)).toBe(0);
    expect(clock.t - 5_000_000).toBeGreaterThan(CONTAINER_BEAT_STALE_MS);
    expect(lines.at(-1)).toMatch(/stopped following: .*no heartbeat/);
  });

  it("keeps following a container run whose driver beats", async () => {
    const { home, runId, roundDir } = registry({ container: "qcr-review-x" });
    const dir = join(home, "runs", runId);
    const clock = { t: 5_000_000 };
    let polls = 0;
    const { deps, lines } = cliDeps(home, {
      liveContainers: () => new Set(["qcr-review-x"]),
      now: () => clock.t,
      sleep: async (ms) => {
        clock.t += ms;
        writeFileSync(
          join(dir, HEARTBEAT_FILE),
          JSON.stringify({ seq: ++polls, at: clock.t, pid: 1, deadline_at: null, pgids: [] }),
        );
        if (clock.t - 5_000_000 > 3 * CONTAINER_BEAT_STALE_MS) {
          const more = createLiveWriter({ dir: roundDir, env: {} }).main({
            key: "review-x",
            round: 2,
            pr: 7,
            session: "review-x",
          });
          more.feed({ type: "agent_settled", aborted: false });
          more.close();
        }
      },
    });
    expect(await runLive([runId, "--follow"], false, deps)).toBe(0);
    expect(lines.filter((l) => /agent settled/.test(l))).toHaveLength(1);
    expect(lines.join("\n")).not.toMatch(/stopped following/);
  });

  // MUTATION: drop `run.pidStart` from livecli.ts `ended`'s alive call — the
  // process now holding the dead driver's pid reads as the driver, the follow
  // never ends, and this fails.
  it("stops following a run whose driver died, though its pid is now another process's", async () => {
    const { home, runId } = registry({ pidStart: "started-then" });
    let polls = 0;
    const { deps } = cliDeps(home, {
      // pid 4242 is alive, but it is a process that started later
      alive: (_pid, start) => start === undefined || start === "started-later",
      sleep: async () => {
        if (++polls > 50) throw new Error("still following a run whose driver is gone");
      },
    });
    expect(await runLive([runId, "--follow"], false, deps)).toBe(0);
  });

  // MUTATION: ask with `pid_start` alone in resolveTarget: the text for older releases is
  // in the language of whoever started the run.
  it("asks for the driver by the start this release records, where there are two", async () => {
    const { home, runId } = registry({ pidStart: "theirs", pidStartUtc: "ours" });
    const asked = new Set<string | undefined>();
    const { deps } = cliDeps(home, {
      alive: (_pid, start) => (asked.add(start), false),
    });
    expect(await runLive([runId, "--follow"], false, deps)).toBe(0);
    expect([...asked]).toEqual(["ours"]);
  });

  it("refuses clearly: no run, no log yet, bad arguments", async () => {
    const empty = cliDeps(join(tmp, "empty"));
    expect(await runLive([], false, empty.deps)).toBe(1);
    expect(empty.lines[0]).toMatch(/no review run to read/);
    const home = join(tmp, "nolog");
    mkdirSync(join(home, "runs", "r1"), { recursive: true });
    writeFileSync(join(home, "runs", "r1", "run.json"), JSON.stringify({ pid: null }));
    const nolog = cliDeps(home);
    expect(await runLive(["r1"], false, nolog.deps)).toBe(1);
    expect(nolog.lines[0]).toMatch(/no live log yet/);
    const bad = cliDeps(home);
    expect(await runLive(["--round", "x"], false, bad.deps)).toBe(2);
    expect(await runLive(["--wat"], false, bad.deps)).toBe(2);
    expect(await runLive(["--lens", "../x"], false, bad.deps)).toBe(2);
  });

  it("rejects a trailing --lens, and a round selector that names another round than the directory", async () => {
    const { home, runId, roundDir } = registry({ settle: true });
    const a = cliDeps(home);
    expect(await runLive([runId, "--lens"], false, a.deps)).toBe(2);
    const b = cliDeps(join(tmp, "elsewhere"));
    expect(await runLive([roundDir, "--round", "9"], false, b.deps)).toBe(1);
    expect(b.lines[0]).toMatch(/not round 9/);
  });

  it("reports a usage error as a JSON envelope under --json", async () => {
    const { deps, lines } = cliDeps(join(tmp, "elsewhere"));
    expect(await runLive(["--round", "x", "--json"], false, deps)).toBe(2);
    expect(JSON.parse(lines[0]!)).toMatchObject({
      ok: false,
      errors: ["--round needs a round number"],
    });
  });
});

describe("renderLiveEvent", () => {
  it("shows a native child's tool count and last text when it carries no progress", () => {
    const out = renderLiveEvent(
      {
        v: 1,
        seq: 1,
        at: "2026-01-01T00:00:00.000Z",
        type: "tool_update",
        id: "t1",
        tool: "subagent",
        n: 1,
        results: [{ slot: 0, agent: "explore", native: { tool_count: 4, last_text: "reading x" } }],
      } as never,
      newRenderState(),
    );
    expect(out.join("\n")).toMatch(/explore .*\(4 tools\) reading x/);
  });

  const at = "2026-10-01T10:00:00.000Z";
  it("prints streamed text once, not again at the message's end", () => {
    const state = newRenderState();
    const at1 = (e: object) => ({ v: 1 as const, seq: 1, at, ...e }) as never;
    renderLiveEvent(at1({ type: "message_start", role: "assistant" }), state);
    // A line is printed once it ends: "there" may go on in the next delta.
    expect(renderLiveEvent(at1({ type: "message_delta", text: "hello\nthere" }), state)).toEqual([
      "    hello",
    ]);
    expect(
      renderLiveEvent(
        at1({
          type: "message_end",
          role: "assistant",
          text: "hello\nthere",
          stop_reason: "stop",
          usage: { input: 1, output: 1, cache_read: 0, cost_usd: 0.25 },
        }),
        state,
      ),
    ).toEqual(["    there", "10:00:00  assistant stop · $0.2500"]);
    // a message that never streamed (a process runtime) prints its text at the end
    renderLiveEvent(at1({ type: "message_start", role: "assistant" }), state);
    expect(
      renderLiveEvent(at1({ type: "message_end", role: "assistant", text: "whole" }), state),
    ).toEqual(["    whole"]);
  });
});

describe("renderLiveEvent — the transcript reads as the assistant wrote it", () => {
  const at = "2026-10-01T10:00:00.000Z";
  const ev = (seq: number, e: object) => ({ v: 1 as const, seq, at, ...e }) as never;

  // The writer coalesces deltas on a ~250 ms timer, so a delta can end
  // mid-word. MUTATION: print every delta's last piece as a line of its own
  // in renderLiveEvent — this fails.
  it("a line split across streamed deltas prints whole, and is flushed before the next event", () => {
    const state = newRenderState();
    const out = [
      ev(1, { type: "message_start", role: "assistant" }),
      ev(2, { type: "message_delta", text: "reading src/li" }),
      ev(3, { type: "message_delta", text: "vecli.ts now\nthen the te" }),
      ev(4, { type: "message_delta", text: "sts" }),
      ev(5, { type: "tool_start", id: "t", tool: "read", preview: "tests/x.ts" }),
      ev(6, { type: "message_end", role: "assistant", stop_reason: "toolUse" }),
    ].flatMap((e) => renderLiveEvent(e, state));
    expect(out).toEqual([
      "    reading src/livecli.ts now",
      "    then the tests",
      "10:00:00  tool read tests/x.ts",
      "10:00:00  assistant toolUse",
    ]);
    // What a log ends on mid-line is still shown.
    const tail = newRenderState();
    renderLiveEvent(ev(1, { type: "message_delta", text: "cut off" }), tail);
    expect(flushLiveRender(tail)).toEqual(["    cut off"]);
    expect(flushLiveRender(tail)).toEqual([]);
  });

  // pi stamps a cost of 0 on a call of a model it has no price for (src/usage.ts
  // addLineUsage): tokens at $0 are unknown spend, never free.
  // MUTATION: print `$${cost.toFixed(4)}` for every usage in renderLiveEvent — this fails.
  it("an unpriced assistant call reads as unknown spend, never $0.0000", () => {
    const end = (usage: object) =>
      renderLiveEvent(
        ev(1, { type: "message_end", role: "assistant", stop_reason: "stop", usage }),
        newRenderState(),
      );
    expect(end({ input: 900, output: 40, cache_read: 0, cost_usd: 0 })).toEqual([
      "10:00:00  assistant stop · cost unknown (unpriced)",
    ]);
    expect(end({ input: 900, output: 40, cache_read: 0, cost_usd: 0.0123 })).toEqual([
      "10:00:00  assistant stop · $0.0123",
    ]);
    // Nobody knows what it cost, with tokens told or without; or it did not say.
    // MUTATION: decide by the tokens alone in `spend`: the first reads $0.0000.
    expect(end({ input: 0, output: 0, cache_read: 0, cost_usd: null })).toEqual([
      "10:00:00  assistant stop · cost unknown",
    ]);
    expect(end({ input: 900, output: 40, cache_read: 0 })).toEqual(["10:00:00  assistant stop"]);
    // No tokens, no spend: a zero that is a real zero.
    expect(end({ input: 0, output: 0, cache_read: 0, cost_usd: 0 })).toEqual([
      "10:00:00  assistant stop · $0.0000",
    ]);
  });

  // isEvent checks only the envelope (v, seq, at, type): a body may still be
  // malformed. MUTATION: drop the try/catch around renderEvent in
  // renderLiveEvent — this fails.
  it("a malformed event body is named and skipped; the rest of the log still reads", async () => {
    const home = join(tmp, `malformed${n++}`);
    const dir = liveRoundDir(home, "review-m", 1);
    mkdirSync(dir, { recursive: true });
    const events = [
      { seq: 1, type: "agent_start" },
      { seq: 2, type: "tool_update", id: "t", tool: "lens", n: 1 },
      { seq: 3, type: "queue_update" },
      { seq: 4, type: "message_end", role: "assistant", usage: { cost_usd: "x" } },
      { seq: 5, type: "agent_settled", aborted: false },
    ];
    writeFileSync(
      join(dir, "main.jsonl"),
      events.map((e) => `${JSON.stringify({ v: 1, at, ...e })}\n`).join(""),
    );
    const { deps, lines } = cliDeps(home);
    expect(await runLive([dir], false, deps)).toBe(0);
    expect(lines).toEqual([
      "10:00:00  agent started",
      "10:00:00  (unreadable tool_update event #2 skipped)",
      "10:00:00  (unreadable queue_update event #3 skipped)",
      "10:00:00  (unreadable message_end event #4 skipped)",
      "10:00:00  agent settled",
    ]);
  });
});

describe("qcr review status, live", () => {
  function deps(home: string): { deps: DetachDeps; lines: string[] } {
    const lines: string[] = [];
    return {
      lines,
      deps: {
        home,
        out: (l) => lines.push(l),
        now: () => 2_000_000,
        sleep: async () => {},
        newId: () => "x",
        alive: () => true,
        kill: () => {},
        identify: () => ({ ok: true, key: "k", label: "l" }),
        launch: () => ({ ok: true, pid: 1 }),
      },
    };
  }

  it("reports what a running review is doing from its live log, before any stage record exists", async () => {
    const { home, runId } = registry();
    const h = deps(home);
    expect(await runDetachedVerb("status", [runId], true, h.deps)).toBe(0);
    const out = JSON.parse(h.lines.at(-1)!);
    expect(out.state).toBe("running");
    expect(out.progress.lenses_started).toEqual(["pass-security"]);
    expect(out.progress.live).toMatchObject({
      round: 2,
      parent_status: "active",
      agents: [{ agent: "pass-security", status: "running", tool_count: 3 }],
    });
  });

  it("prints the running and finished lenses in the human report", async () => {
    const { home, runId } = registry();
    const h = deps(home);
    await runDetachedVerb("status", [runId], false, h.deps);
    expect(h.lines.at(-1)).toMatch(/running: pass-security/);
    expect(h.lines.at(-1)).toMatch(/now: /);
  });

  it("still answers for a run with no live log", async () => {
    const home = join(tmp, `home${n++}`);
    mkdirSync(join(home, "runs", "r1", "work", "w"), { recursive: true });
    writeFileSync(
      join(home, "runs", "r1", "run.json"),
      JSON.stringify({ run_id: "r1", key: "k", label: "l", argv: [], pid: 5, started_at: 1 }),
    );
    const h = deps(home);
    await runDetachedVerb("status", ["r1"], true, h.deps);
    expect(JSON.parse(h.lines.at(-1)!).progress).toBeNull();
  });
});
