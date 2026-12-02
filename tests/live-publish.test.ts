// The round-progress publisher (src/live/publish.ts): the files the tmux bot's
// extension writes, written from the LiveEvent log of an SDK session. The golden
// test (live-projection-golden.test.ts) holds the projection byte-equal to the
// extension; this holds the publisher, which tails a growing log, to the same bytes.
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { RoundProgressPublisher, roundProgressPath } from "../src/live/publish.js";
import { progressLogPath } from "@quickchatai/pi-quickreview/src/round-progress.js";
import { eventsFromSession, mkReplayRoot, replay, type Replayed } from "./helpers/live-replay.js";

const PR = 5409;
const SESSION = readFileSync(
  join(import.meta.dirname, "fixtures", "live-events", "pr-session.jsonl"),
  "utf8",
);

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const c of cleanups.splice(0)) c();
});

function recorded(): Replayed {
  const root = mkReplayRoot(PR);
  const r = replay({ root, pr: PR, events: eventsFromSession(SESSION, root), golden: "session" });
  cleanups.push(r.cleanup);
  return r;
}

function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), "live-publish-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

describe("RoundProgressPublisher", () => {
  it("leaves the extension's snapshot and transition log, from a log that grows in pieces", () => {
    const r = recorded();
    const lines = readFileSync(r.logPath, "utf8").split("\n").filter(Boolean);
    expect(lines.length).toBeGreaterThan(10);
    const dir = scratch();
    const log = join(dir, "main.jsonl");
    const snapshotPath = roundProgressPath(dir, PR);
    const publisher = new RoundProgressPublisher({
      logPath: log,
      snapshotPath,
      who: { pr: PR, session: `pr-${PR}` },
    });
    // Nothing written yet: a missing log publishes nothing.
    publisher.catchUp();
    expect(() => readFileSync(snapshotPath)).toThrow();
    writeFileSync(log, "");
    const cut = Math.floor(lines.length / 3);
    for (const piece of [lines.slice(0, cut), lines.slice(cut, 2 * cut), lines.slice(2 * cut)]) {
      for (const line of piece) appendFileSync(log, `${line}\n`);
      publisher.catchUp();
    }
    expect(readFileSync(snapshotPath, "utf8")).toBe(r.goldenSnapshot);
    expect(readFileSync(progressLogPath(snapshotPath), "utf8")).toBe(r.goldenTransitions);
  });

  it("publishes a round's transitions once, however often it catches up", () => {
    const r = recorded();
    const dir = scratch();
    const snapshotPath = roundProgressPath(dir, PR);
    const publisher = new RoundProgressPublisher({
      logPath: r.logPath,
      snapshotPath,
      who: { pr: PR, session: `pr-${PR}` },
    });
    for (let i = 0; i < 3; i++) publisher.catchUp();
    expect(readFileSync(progressLogPath(snapshotPath), "utf8")).toBe(r.goldenTransitions);
  });

  it("a replacement worker appends only the transitions the log does not hold yet", () => {
    const r = recorded();
    const lines = readFileSync(r.logPath, "utf8").split("\n").filter(Boolean);
    const dir = scratch();
    const log = join(dir, "main.jsonl");
    const snapshotPath = roundProgressPath(dir, PR);
    const who = { pr: PR, session: `pr-${PR}` };
    const cut = Math.floor(lines.length / 3);
    // The first worker publishes the first third, then dies before it
    // publishes the second third it wrote.
    writeFileSync(log, "");
    for (const line of lines.slice(0, cut)) appendFileSync(log, `${line}\n`);
    new RoundProgressPublisher({ logPath: log, snapshotPath, who }).catchUp();
    for (const line of lines.slice(cut, 2 * cut)) appendFileSync(log, `${line}\n`);
    // The replacement resumes the same log and re-projects it from its start.
    for (const line of lines.slice(2 * cut)) appendFileSync(log, `${line}\n`);
    new RoundProgressPublisher({ logPath: log, snapshotPath, who }).catchUp();
    expect(readFileSync(progressLogPath(snapshotPath), "utf8")).toBe(r.goldenTransitions);
    expect(readFileSync(snapshotPath, "utf8")).toBe(r.goldenSnapshot);
  });

  it("leaves a torn last line for the next catch-up", () => {
    const r = recorded();
    const text = readFileSync(r.logPath, "utf8");
    const dir = scratch();
    const log = join(dir, "main.jsonl");
    const snapshotPath = roundProgressPath(dir, PR);
    const publisher = new RoundProgressPublisher({
      logPath: log,
      snapshotPath,
      who: { pr: PR, session: `pr-${PR}` },
    });
    writeFileSync(log, text.slice(0, text.length - 7));
    publisher.catchUp();
    appendFileSync(log, text.slice(text.length - 7));
    publisher.catchUp();
    expect(readFileSync(snapshotPath, "utf8")).toBe(r.goldenSnapshot);
  });

  it("retries a failed write on the next catch-up even when the log gained nothing", () => {
    const r = recorded();
    const dir = scratch();
    const blocked = join(dir, "state");
    writeFileSync(blocked, "x");
    const snapshotPath = join(blocked, "round-progress", `pr-${PR}.json`);
    const publisher = new RoundProgressPublisher({
      logPath: r.logPath,
      snapshotPath,
      who: { pr: PR, session: `pr-${PR}` },
      warn: () => {},
    });
    publisher.catchUp();
    expect(() => readFileSync(snapshotPath)).toThrow();
    rmSync(blocked);
    publisher.catchUp();
    expect(readFileSync(snapshotPath, "utf8")).toBe(r.goldenSnapshot);
    expect(readFileSync(progressLogPath(snapshotPath), "utf8")).toBe(r.goldenTransitions);
  });

  it("skips a malformed event body and still projects the lines after it", () => {
    const r = recorded();
    const lines = readFileSync(r.logPath, "utf8").split("\n").filter(Boolean);
    const dir = scratch();
    const log = join(dir, "main.jsonl");
    const snapshotPath = roundProgressPath(dir, PR);
    const warnings: string[] = [];
    const publisher = new RoundProgressPublisher({
      logPath: log,
      snapshotPath,
      who: { pr: PR, session: `pr-${PR}` },
      warn: (m) => warnings.push(m),
    });
    // Right after the session_start and agent_start lines: a tool_end with no results.
    const bad = JSON.stringify({
      v: 1,
      seq: 9999,
      at: "2026-10-01T10:00:00.000Z",
      type: "tool_end",
      id: "x",
      tool: "t",
      is_error: false,
      n: 1,
    });
    writeFileSync(log, [...lines.slice(0, 2), bad, ...lines.slice(2)].join("\n") + "\n");
    publisher.catchUp();
    expect(warnings.some((w) => /#9999 not applied/.test(w))).toBe(true);
    expect(readFileSync(snapshotPath, "utf8")).toBe(r.goldenSnapshot);
  });

  it("warns, and never throws, when it cannot write", () => {
    const r = recorded();
    const dir = scratch();
    // The snapshot's directory is a file.
    const blocked = join(dir, "state");
    writeFileSync(blocked, "x");
    const warnings: string[] = [];
    const publisher = new RoundProgressPublisher({
      logPath: r.logPath,
      snapshotPath: join(blocked, "round-progress", `pr-${PR}.json`),
      who: { pr: PR, session: `pr-${PR}` },
      warn: (m) => warnings.push(m),
    });
    expect(() => publisher.catchUp()).not.toThrow();
    expect(warnings.some((w) => /snapshot write failed/.test(w))).toBe(true);
    expect(warnings.some((w) => /transition log append failed/.test(w))).toBe(true);
  });
});
