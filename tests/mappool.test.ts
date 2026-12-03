import { describe, expect, it } from "vitest";
import { mapPool } from "../src/mappool.js";

describe("mapPool", () => {
  it("keeps input order and never runs more than `workers` at once", async () => {
    let live = 0;
    let peak = 0;
    const out = await mapPool([1, 2, 3, 4, 5], 2, async (n) => {
      live++;
      peak = Math.max(peak, live);
      await new Promise((r) => setTimeout(r, 5 - n));
      live--;
      return n * 10;
    });
    expect(out).toEqual([10, 20, 30, 40, 50]);
    expect(peak).toBe(2);
  });

  it("treats zero workers as one and an empty list as empty", async () => {
    expect(await mapPool([1, 2], 0, async (n) => n)).toEqual([1, 2]);
    expect(await mapPool([], 3, async (n) => n)).toEqual([]);
  });
});
