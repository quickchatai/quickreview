// Bench readers agree with the shared record readers: a comment's side is read
// as recordSide reads it (trimmed, any case); a withheld entry synthesized for
// a comment the record never stated keeps that comment's diff side.
import { describe, expect, it } from "vitest";
import { parseSessionComments } from "../src/bench/aacr.js";
import { policeBenchOutput } from "../src/bench/benchposting.js";
import { DEFAULT_POSTING_POLICY } from "@quickchatai/pi-quickreview/src/postingpolicy.js";

describe("bench comment side", () => {
  it("reads a padded LEFT as LEFT, as the record reader does", () => {
    const { comments } = parseSessionComments([
      { path: "a.ts", line: 3, side: " left ", body: "[nit] x" },
    ]);
    expect(comments[0]?.side).toBe("LEFT");
  });
});

describe("withheld entries synthesized for an unrecorded comment", () => {
  it("keep the comment's side", () => {
    const body = "[nit] Small\n\nx.\n\n_nit · confidence 0.60 · lens pass-baseline_";
    const out = policeBenchOutput({
      comments: [{ path: "src/o.ts", line: 20, side: "LEFT", body }],
      reviewMd: "",
      record: { findings: [] },
      outcome: { verdict: "COMMENT", summary: "s" },
      policy: { ...DEFAULT_POSTING_POLICY },
      quiet: true,
    });
    const rec = out.record as { findings: Array<Record<string, unknown>> };
    const w = rec.findings.find((f) => f["disposition"] === "withheld");
    expect(w?.["side"]).toBe("LEFT");
  });
});
