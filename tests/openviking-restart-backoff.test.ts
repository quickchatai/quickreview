import { describe, expect, it } from "vitest";
import { RestartBackoff } from "../src/openviking/supervisor.js";

describe("RestartBackoff (the restart accounting both supervisors share)", () => {
  it("walks the ladder, repeats the last rung and counts every restart", () => {
    const b = new RestartBackoff([100, 200], 60_000);
    expect(b.next()).toEqual({ delay: 100, attempt: 1 });
    expect(b.next()).toEqual({ delay: 200, attempt: 2 });
    expect(b.next()).toEqual({ delay: 200, attempt: 3 });
    expect(b.restarts).toBe(3);
  });

  it("starts the ladder over only for a child that outlived the reset window", () => {
    const b = new RestartBackoff([100, 200], 60_000);
    b.next();
    b.next();
    b.exited(59_999);
    expect(b.next().delay).toBe(200);
    b.exited(60_000);
    expect(b.next()).toEqual({ delay: 100, attempt: 1 });
    expect(b.restarts).toBe(4);
  });
});
