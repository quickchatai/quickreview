// The round-progress projection when a lens call names its children differently
// at start than its results do: a wave rejoined by a later call, and a lens
// asked for under a legacy tier alias. Pure: events in, snapshot out.
import { describe, expect, it } from "vitest";
import type { LiveEvent } from "@quickchatai/pi-quickreview/src/live/events.js";
import { RoundProgressProjection } from "@quickchatai/pi-quickreview/src/live/projection.js";

let tick = 0;
const at = (): string => new Date(Date.UTC(2026, 0, 1, 0, 0, tick++)).toISOString();
const ev = (body: Record<string, unknown>): LiveEvent =>
  ({ v: 1, at: at(), seq: tick, ...body }) as unknown as LiveEvent;

function begin(): RoundProgressProjection {
  const p = new RoundProgressProjection({ pr: 7, session: "pr-7" });
  p.apply(ev({ type: "agent_start" }));
  return p;
}

const done = (id: string, agent: string, slot = 0) => ({
  slot,
  id,
  agent,
  exit_code: 0,
  progress: { status: "completed", duration_ms: 5, tool_count: 1 },
});

describe("execution identity across the calls that report a run", () => {
  // MUTATION: drop the shadow clean-up in toolEnd (projection.ts) - the second
  // call's start keys stay "running" forever and this fails.
  it("a wave a later call rejoins leaves no phantom running execution", () => {
    const p = begin();
    const first = { type: "tool_start", id: "c1", tool: "lens_wave" };
    p.apply(ev({ ...first, executions: [{ agent: "pass-a--deep", phase: "plan" }] }));
    p.apply(
      ev({
        type: "tool_end",
        id: "c1",
        tool: "lens_wave",
        is_error: false,
        n: 1,
        results: [done("run-1", "pass-a--deep")],
      }),
    );
    // The session joins the same wave again with explicit task directories.
    p.apply(
      ev({
        type: "tool_start",
        id: "c2",
        tool: "lens_wave",
        executions: [{ agent: "pass-a--deep", phase: "plan" }],
      }),
    );
    p.apply(
      ev({
        type: "tool_end",
        id: "c2",
        tool: "lens_wave",
        is_error: false,
        n: 1,
        results: [done("run-1", "pass-a--deep")],
      }),
    );
    const agents = p.snapshot!.agents;
    expect(agents.filter((a) => a.status === "running")).toEqual([]);
    expect(agents).toHaveLength(1);
    // every pass_start the log carries has its pass_end
    const starts = p.transitions.filter((t) => t.event === "pass_start").length;
    const ends = p.transitions.filter((t) => t.event === "pass_end").length;
    expect(ends).toBe(starts);
  });

  // MUTATION: key the update/end executions by the result's agent name instead
  // of the name the call started under - the alias run is completed under a
  // second key, the first stays running, and this fails.
  it("a lens asked for under a legacy alias completes the execution it started", () => {
    const p = begin();
    p.apply(
      ev({
        type: "tool_start",
        id: "c1",
        tool: "lens_wave",
        executions: [{ agent: "pass-a--sol-high", phase: "plan" }],
      }),
    );
    p.apply(
      ev({
        type: "tool_end",
        id: "c1",
        tool: "lens_wave",
        is_error: false,
        n: 1,
        results: [done("run-1", "pass-a--deep")],
      }),
    );
    const agents = p.snapshot!.agents;
    expect(agents).toHaveLength(1);
    expect(agents[0]).toMatchObject({ agent: "pass-a--deep", status: "completed" });
  });
});
