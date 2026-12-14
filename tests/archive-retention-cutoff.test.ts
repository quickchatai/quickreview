// One retention policy for the mover, the planner and the sealer.
import { describe, expect, it } from "vitest";
import { retentionCutoffMs } from "../src/archive/archivedb.js";

describe("retentionCutoffMs", () => {
  const day = 86_400_000;
  const days = { eventsAfterDays: 30, afterDays: 7 };
  it("takes events from eventsAfterDays and deliveries from afterDays", () => {
    expect(retentionCutoffMs(100 * day, "events", days)).toBe(70 * day);
    expect(retentionCutoffMs(100 * day, "deliveries", days)).toBe(93 * day);
  });
});
