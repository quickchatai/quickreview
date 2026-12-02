// `[review] dedup_merge` wiring (docs/duplicate-merge.md): the knob, the
// round-order note, the validator rule, and the `cluster_findings` tool on
// the argv of BOTH routes. With the knob off nothing changes.
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseConfig, REVIEW_DEFAULTS } from "../src/config.js";
import { configAddenda } from "@quickchatai/pi-quickreview/src/include.js";
import { renderDedupNote } from "@quickchatai/pi-quickreview/src/templates.js";
import {
  CLUSTER_TOOL,
  readCandidates,
} from "@quickchatai/pi-quickreview/extensions/finding-clusters.js";

const root = resolve(process.cwd());

describe("the knob", () => {
  it("defaults on and parses", () => {
    expect(REVIEW_DEFAULTS.dedup_merge).toBe(true);
    const fixture = readFileSync(join(root, "tests/fixtures/config.toml"), "utf8");
    expect(parseConfig(fixture).review.dedup_merge).toBe(true);
    expect(
      parseConfig(fixture.replace("[review]", "[review]\ndedup_merge = false")).review.dedup_merge,
    ).toBe(false);
    expect(() => parseConfig(fixture.replace("[review]", '[review]\ndedup_merge = "yes"'))).toThrow(
      /dedup_merge must be true or false/,
    );
  });
});

describe("the round order note", () => {
  it("renders only when the order carries the flag", () => {
    expect(renderDedupNote({})).toBe("");
    expect(renderDedupNote({ dedup_merge: false })).toBe("");
    const note = renderDedupNote({ dedup_merge: true });
    expect(note).toContain("`cluster_findings` tool ONCE");
    expect(note).toContain("`CANDIDATE GROUPS`");
    expect(note).toContain("supersedes step 3's one-row-per-site rule");
    expect(note).toContain("`merged_into`");
  });
  it("every round template carries the placeholder on the validator line", () => {
    for (const t of ["round-first.md", "round-re-review.md", "round-staleness.md"])
      expect(readFileSync(join(root, "prompts", t), "utf8")).toContain(
        "{{validator_note}}{{validator_shard_note}}{{dedup_note}}",
      );
  });
});

describe("the validator rule", () => {
  it("is composed only when the knob is on, onto pass-validate, PR builds only", () => {
    expect(configAddenda({}).some((a) => a.id === "dedup-group-validate")).toBe(false);
    expect(configAddenda({ dedup_merge: false }).some((a) => a.id === "dedup-group-validate")).toBe(
      false,
    );
    const a = configAddenda({ dedup_merge: true }).find((x) => x.id === "dedup-group-validate")!;
    expect(a.scope).toEqual(["pass-validate"]);
    expect(a.mode).toBe("pr");
    expect(a.text).toMatch(/One root cause → ONE surviving finding/);
    expect(a.text).toMatch(/every lens that raised it/);
    expect(a.text).toMatch(
      /never merge two findings because they share a file, a line range or a word/,
    );
  });
});

describe("cluster_findings on both routes", () => {
  it("the daemon's PR sessions load it (sessions.ts extensionPaths)", () => {
    // From the core package (src/coreext.ts), never under the app's root.
    expect(readFileSync(join(root, "src/sessions.ts"), "utf8")).toMatch(
      /coreExtensionPath\("finding-clusters"\)/,
    );
  });
  it("the bench session loads it (round.ts session spec)", () => {
    // The core's own extension modules, by name (engine/extfiles.ts).
    const round = readFileSync(join(root, "packages/pi-plugin/src/engine/round.ts"), "utf8");
    expect(round).toMatch(/ROUND_EXTENSIONS[^=]*=\s*\[[^\]]*"finding-clusters"/);
    expect(round).toMatch(
      /extensions: ROUND_EXTENSIONS\.map\(\(name\) => coreExtensionFile\(name\)\)/,
    );
  });
  it("answers groups for the validator, and reports malformed input instead of throwing", async () => {
    const res = await CLUSTER_TOOL.execute("t1", {
      candidates: [
        {
          id: "A",
          path: "a.ts",
          line: 1,
          title: "`foo` breaks",
          lens: "pass-baseline",
          severity: "P1",
        },
        {
          id: "B",
          path: "a.ts",
          line: 4,
          title: "`foo` again",
          lens: "pass-sweep",
          severity: "P3",
        },
        { id: "C", path: "b.ts", line: 90, title: "unrelated" },
      ],
    });
    const t = res.content[0]!.text;
    expect(t).toContain("3 candidate(s) → 1 group(s), 1 alone.");
    expect(t).toContain("CANDIDATE GROUPS");
    expect(t).toContain("**G1**");
    // the side rides the tool's input: a LEFT and a RIGHT line are not close
    const sides = await CLUSTER_TOOL.execute("t2", {
      candidates: [
        { id: "L", path: "a.ts", line: 3, side: "LEFT", title: "removed guard" },
        { id: "R", path: "a.ts", line: 4, side: "RIGHT", title: "new loop" },
      ],
    });
    expect(sides.content[0]!.text).toContain("2 candidate(s) → 0 group(s), 2 alone.");
    expect(
      readCandidates([
        { id: "L", side: "LEFT" },
        { id: "N", side: 7 },
      ]).candidates,
    ).toEqual([
      expect.objectContaining({ id: "L", side: "LEFT" }),
      expect.objectContaining({ id: "N", side: null }),
    ]);
    const dup = readCandidates([
      { id: "F1", path: "a.ts", line: 10, title: "first" },
      { id: "F1", path: "a.ts", line: 12, title: "second" },
    ]);
    expect(new Set(dup.candidates.map((c) => c.id)).size).toBe(2);
    expect(dup.candidates.map((c) => c.title)).toEqual(["first", "second"]);
    expect(dup.problems.join(";")).toMatch(/duplicate id/);
    // The repaired id must not collide with a candidate literally named so.
    const clash = readCandidates([
      { id: "F1", title: "first" },
      { id: "F1#3", title: "named" },
      { id: "F1", title: "second" },
    ]);
    expect(new Set(clash.candidates.map((c) => c.id)).size).toBe(3);
    expect(clash.candidates.map((c) => c.title)).toEqual(["first", "named", "second"]);
    expect(readCandidates("not json").problems[0]).toMatch(/not valid JSON/);
    expect(readCandidates({}).problems).toContain("candidates must be an array");
  });
});
