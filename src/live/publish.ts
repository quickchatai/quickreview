// Publishing round-progress v2 from a LiveEvent log, while the round runs.
//
// The tmux bot's extension (extensions/round-progress.ts) writes
// `state/round-progress/pr-<n>.json` and the transition log beside it from
// inside the pi. An SDK session has no such extension: its events go to the
// LiveEvent writer (writer.ts), and this publisher tails that log, applies the
// new lines to a RoundProgressProjection (projection.ts) and writes the same
// two files the supervisor, the board and the TUI read. The golden test holds
// the projection byte-equal to the extension, so nothing downstream changes.
//
// It only reads the log and only writes under `<root>/state/round-progress/`.
// A write that fails is a warning, never the round's failure.
//
// A replacement worker resumes the round's log and re-projects it from its
// start, so the publisher skips every transition line the transition log held
// when it first wrote to it — the lines an earlier worker appended — and
// appends only the rest.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  appendProgressLog,
  progressLogPath,
} from "@quickchatai/pi-quickreview/src/round-progress.js";
import { readLiveEvents } from "@quickchatai/pi-quickreview/src/live/events.js";
import {
  RoundProgressProjection,
  type ProjectionIdentity,
} from "@quickchatai/pi-quickreview/src/live/projection.js";

/** `<root>/state/round-progress/pr-<n>.json`, where the supervisor reads it. */
export function roundProgressPath(root: string, pr: number): string {
  return join(root, "state", "round-progress", `pr-${pr}.json`);
}

/** Each line of the transition log at `path` (its rotated generation too),
 * with how many times it is there; empty when neither file can be read. */
function loggedLines(path: string): Map<string, number> {
  const counts = new Map<string, number>();
  for (const file of [`${path}.1`, path]) {
    let text: string;
    try {
      text = readFileSync(file, "utf8");
    } catch {
      continue;
    }
    for (const line of text.split("\n"))
      if (line !== "") counts.set(line, (counts.get(line) ?? 0) + 1);
  }
  return counts;
}

export interface RoundProgressPublisherOptions {
  /** The main log of the round (`state/live/<key>/r<k>/main.jsonl`). */
  logPath: string;
  /** The snapshot file; its transition log is the `.jsonl` beside it. */
  snapshotPath: string;
  who: ProjectionIdentity;
  warn?: (message: string) => void;
}

export class RoundProgressPublisher {
  private readonly projection: RoundProgressProjection;
  private offset = 0;
  private sequence = 0;
  private writtenSnapshot: string | undefined;
  private writtenTransitions = 0;
  /** The transition log's lines as this publisher first found them, counted:
   * a projected line still counted there is skipped, not appended again. */
  private logged: Map<string, number> | undefined;
  private readonly warn: (message: string) => void;

  constructor(private readonly o: RoundProgressPublisherOptions) {
    this.projection = new RoundProgressProjection(o.who);
    this.warn = o.warn ?? ((m) => console.error(`[round-progress] ${m}`));
  }

  /** Read what the log gained since the last call and publish the result,
   * retrying any write an earlier call could not make. Never throws. */
  catchUp(): void {
    try {
      const read = readLiveEvents(this.o.logPath, this.offset);
      this.offset = read.nextOffset;
      for (const event of read.events) {
        // One malformed body (the reader checks the envelope only) costs that
        // line, not the lines after it: the offset has already moved past them.
        try {
          this.projection.apply(event);
        } catch (err) {
          this.warn(`live event #${event.seq} not applied: ${String(err)}`);
        }
      }
    } catch (err) {
      this.warn(`live log not read: ${String(err)}`);
      return;
    }
    this.publishTransitions();
    this.publishSnapshot();
  }

  private publishSnapshot(): void {
    const json = this.projection.snapshotJson;
    if (json === undefined || json === this.writtenSnapshot) return;
    try {
      mkdirSync(dirname(this.o.snapshotPath), { recursive: true });
      const tmp = `${this.o.snapshotPath}.tmp-${process.pid}-${this.sequence++}`;
      writeFileSync(tmp, json);
      renameSync(tmp, this.o.snapshotPath);
      this.writtenSnapshot = json;
    } catch (err) {
      this.warn(`snapshot write failed: ${String(err)}`);
    }
  }

  private publishTransitions(): void {
    const lines = this.projection.transitions;
    if (lines.length === this.writtenTransitions) return;
    const path = progressLogPath(this.o.snapshotPath);
    try {
      mkdirSync(dirname(path), { recursive: true });
      this.logged ??= loggedLines(path);
      for (const line of lines.slice(this.writtenTransitions)) {
        const json = JSON.stringify(line);
        const held = this.logged.get(json) ?? 0;
        if (held > 0) this.logged.set(json, held - 1);
        else appendProgressLog(path, line);
        this.writtenTransitions += 1;
      }
    } catch (err) {
      this.warn(`transition log append failed: ${String(err)}`);
    }
  }
}
