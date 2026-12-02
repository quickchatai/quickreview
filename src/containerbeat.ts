// A container run's heartbeat, as a call that outlives the wrapper's listing
// sees it: the one rule `qcr review status --wait` (src/reviewdetach.ts) and
// `qcr live --follow` (src/livecli.ts) both stop on.
//
// A leaf (the core's heartbeat reader alone), so `qcr live` — and the TUI
// viewer that renders through it — reads the rule without loading the
// detached-run registry and the review engine behind it.
import { join } from "node:path";
import { HEARTBEAT_FILE, readBeat } from "@quickchatai/pi-quickreview/src/heartbeat.js";

/** The wrapper lists the review containers that are up once, when it starts a
 * call (QCR_LIVE_REVIEWS): a call that keeps polling (`status --wait`,
 * `qcr live --follow`) cannot see a container go after that. The driver's
 * heartbeat, on the run's own volume, is what it can see: a container run
 * whose beat has not advanced for this long since the poll began is no
 * longer known to be going. The beat is written every 2 s; the margin is for
 * a driver busy in a synchronous step. */
export const CONTAINER_BEAT_STALE_MS = 60_000;

/** Whether a poll begun at `since` has lost sight of a container run: its
 * driver has written no heartbeat for `CONTAINER_BEAT_STALE_MS` (counted from
 * no earlier than `since`, when the call's listing was fresh). */
export function containerBeatStale(runDir: string, since: number, now: number): boolean {
  const beat = readBeat(join(runDir, HEARTBEAT_FILE));
  return now - Math.max(since, beat?.at ?? 0) > CONTAINER_BEAT_STALE_MS;
}
