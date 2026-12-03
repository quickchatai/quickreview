// The AACR-Bench what-if lever scorer (src/bench/whatif.ts, whatifrun.ts,
// `bench.sh whatif`). What is pinned here:
//
//   1. the RAW lens candidates come out of pi's event stream exactly as the
//      lenses wrote them — the validator excluded, junk lines skipped, the
//      findings-block grammar parsed tolerantly but never repaired;
//   2. every findings-record row is linked back to its lens candidate, so a
//      KILLED or MERGED row scores with the lens's own claim — never with the
//      record's `reason` (for those rows, WHY it was dropped);
//   3. the variants: `posted` is the run's own results/all comments, in order;
//      a posted+ variant keeps them first and appends; `all-candidates` is the
//      raw candidates alone; toOcrResult's rules hold (single line, RIGHT only,
//      no lineless comment — the harness would skip its line gate for one);
//   4. the report reads the harness's per-round metrics back and names every
//      reference whose match count moved, with the reference and OUR text;
//   5. bench.sh copies a source run into whatif/<id>/source without following
//      anything the review sandbox could have planted, and runs every
//      container hardened.
//
// Fixtures (tests/fixtures/bench-whatif/source): five cases cut from the real
// smoke10-2 run (gpt-5.6-sol) — every `subagent` tool_execution_end
// event with each pass reduced to its final findings text (task elided), plus
// one bash event and one non-JSON line; the case's findings record, comments,
// review body (its bot-name footer genericised for the publishability lint),
// summary and scored results/all file verbatim.

import { describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseCaseSet, selectCases } from "../src/bench/aacr.js";
import {
  allCandidateExtras,
  deltaVsControl,
  lineGate,
  linkRecord,
  lensOutputsFromEvents,
  normalizeLens,
  parseFindingsBlock,
  parseFindingsRecord,
  rawCandidatesFromEvents,
  recordExtras,
  refOutcomes,
  toOcrComments,
  whatifResult,
  WHATIF_VARIANTS,
  type MetricsRound,
  type RawCandidate,
} from "../src/bench/whatif.js";
import {
  buildWhatifCase,
  renderWhatifReport,
  roundMetrics,
  writeWhatifRun,
  type WhatifVariantScore,
} from "../src/bench/whatifrun.js";

const here = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(here, "..");
const FIX = join(here, "fixtures", "bench-whatif", "source");
const SET = parseCaseSet(
  JSON.parse(readFileSync(join(ROOT, "bench", "aacr", "sets", "smoke10.json"), "utf8")),
);
const IDS = readdirSync(join(FIX, "cases")).sort();
const CASES = selectCases(SET, IDS);

function events(id: string): string[] {
  return readFileSync(join(FIX, "cases", id, "pi-events.jsonl"), "utf8").split("\n");
}
function record(id: string): unknown {
  return JSON.parse(readFileSync(join(FIX, "cases", id, "findings-record.json"), "utf8"));
}
function postedFile(id: string): { review: { comments: Array<Record<string, unknown>> } } {
  return JSON.parse(readFileSync(join(FIX, "results", "all", `${id}.json`), "utf8"));
}
const COMFY = "comfyanonymous__ComfyUI@0bb6023";
const DBEAVER = "dbeaver__dbeaver@bc3ac7b";
const RAGFLOW = "infiniflow__ragflow@7051234";
const LVGL = "lvgl__lvgl@4a57db3";
const OLLAMA = "ollama__ollama@b6002f6";
const WHO = { lens: "pass-baseline", agent: "pass-baseline--light", call: 0 };

describe("raw lens candidates from pi's event stream", () => {
  it("reads every pass's final findings text, skips non-subagent events and junk lines", () => {
    const outs = lensOutputsFromEvents(events(RAGFLOW));
    expect(outs.map((o) => o.lens)).toEqual([
      "pass-intent",
      "pass-placement",
      "pass-backcompat",
      "pass-simplicity",
      "pass-baseline",
      "pass-security",
      "pass-validate",
    ]);
    expect(outs.every((o) => o.text.startsWith("FINDINGS "))).toBe(true);
    // Seven separate `single` calls in this case, one pass each.
    expect(outs.map((o) => o.call)).toEqual([0, 1, 2, 3, 4, 5, 6]);
  });

  it("the validator is not a lens: its survivors are rewrites, never raw candidates", () => {
    const raw = rawCandidatesFromEvents(events(RAGFLOW));
    expect(raw.candidates).toHaveLength(12);
    expect(raw.candidates.some((c) => c.lens === "pass-validate")).toBe(false);
    expect(raw.passes.map((p) => p.agent)).not.toContain("pass-validate--sol-high");
    expect(raw.dropped).toBe(0);
    // Two validator calls in ollama, neither contributes.
    const ol = rawCandidatesFromEvents(events(OLLAMA));
    expect(ol.candidates.map((c) => c.lens).sort()).toEqual([
      "pass-baseline",
      "pass-baseline",
      "pass-simplicity",
      "pass-simplicity",
    ]);
  });

  it("keeps the lens's own anchor, side and wording — a LEFT side and a missing line included", () => {
    const raw = rawCandidatesFromEvents(events(COMFY)).candidates;
    expect(raw).toHaveLength(5);
    const left = raw.find((c) => c.side === "LEFT")!;
    expect(left).toMatchObject({
      lens: "pass-backcompat",
      path: "notebooks/comfyui_colab.ipynb",
      line: 240,
    });
    const lineless = raw.find((c) => c.line === undefined)!;
    expect(lineless).toMatchObject({ lens: "pass-baseline", severity: "P1" });
    expect(lineless.claim).toMatch(/^The alternative Colab launch cells now reference modules/);
    const ruff = raw.find((c) => c.path === "ruff.toml" && c.lens === "pass-baseline")!;
    expect(ruff).toMatchObject({ line: 9, severity: "P1", confidence: 0.98 });
    expect(ruff.claim).toBe(
      "The configuration still ignores every Ruff rule, so selecting `F` does not enforce any Pyflakes checks.",
    );
  });

  it("parses the block grammar tolerantly and never repairs a finding", () => {
    const text = [
      "FINDINGS baseline PR#1 @abc",
      "```",
      "- title: A title the model added",
      "  path: `./src/a.py`",
      "  line: 848-857",
      "  side: RIGHT",
      "  severity: **P1**",
      "  confidence: 0.9",
      "  claim: The loop never terminates",
      "    when the log grows during pagination.",
      "  evidence: a.py:848 — note: see below",
      "    - a nested bullet: inside evidence, not a finding",
      "  required compatibility invariant: free-form keys are kept out of the claim",
      "- path: src/b.py:42",
      "  severity: nit",
      "  claim: Rename `x`.",
      "- path: src/c.py",
      "  line: 3",
      "  severity: P2",
      "- claim: no path here",
      "```",
      "NONE",
    ].join("\n");
    const { candidates, dropped } = parseFindingsBlock(text, WHO);
    expect(dropped).toBe(2); // no claim; no path
    expect(candidates).toHaveLength(2);
    expect(candidates[0]).toMatchObject({
      path: "src/a.py",
      line: 857, // a range anchors at its END, as GitHub's `line` does
      side: "RIGHT",
      severity: "P1",
      confidence: 0.9,
      title: "A title the model added",
      claim: "The loop never terminates when the log grows during pagination.",
    });
    expect(candidates[0]!.evidence).toContain("a nested bullet: inside evidence");
    expect(candidates[1]).toMatchObject({ path: "src/b.py", line: 42, severity: "nit" });
    expect(parseFindingsBlock("FINDINGS intent PR#1 @abc\nNONE", WHO).candidates).toEqual([]);
  });

  it("a range written into the path anchors at its END, as a `line:` range does", () => {
    const embedded = parseFindingsBlock(
      "- path: src/a.ts:10-30\n  claim: The cap is never read.",
      WHO,
    );
    const field = parseFindingsBlock(
      "- path: src/a.ts\n  line: 10-30\n  claim: The cap is never read.",
      WHO,
    );
    expect(embedded.candidates[0]).toMatchObject({ path: "src/a.ts", line: 30 });
    expect(field.candidates[0]).toMatchObject({ path: "src/a.ts", line: 30 });
  });

  it("normalises lens names from agents, records and headers alike", () => {
    expect(normalizeLens("pass-security--sol-high")).toBe("pass-security");
    expect(normalizeLens("baseline")).toBe("pass-baseline");
    expect(normalizeLens(" Pass-Intent ")).toBe("pass-intent");
  });
});

describe("the findings record, linked back onto the lens candidates", () => {
  it("preserves LEFT for unlinked record evidence and excludes it from head-side what-if scoring", () => {
    const records = parseFindingsRecord({
      findings: [
        {
          id: "f",
          path: "a.ts",
          line: 12,
          side: "LEFT",
          lens: "pass-baseline",
          disposition: "merged",
          severity: "P1",
          evidence: "Guard removed",
        },
      ],
    });
    const extras = recordExtras(linkRecord(records, []), [], ["merged"]);
    expect(extras[0]?.side).toBe("LEFT");
    expect(toOcrComments(extras).comments).toEqual([]);
    expect(toOcrComments(extras).excluded.left_side).toBe(1);
  });
  it("links every row it can by lens + file + nearest line, one-to-one", () => {
    const raw = rawCandidatesFromEvents(events(RAGFLOW)).candidates;
    const links = linkRecord(parseFindingsRecord(record(RAGFLOW)), raw);
    expect(links.every((l) => l.how === "lens+path+line")).toBe(true);
    const used = links.map((l) => l.candidate);
    expect(new Set(used).size).toBe(used.length);
    // f5: the validator re-anchored simplicity's :35 to :36.
    const f5 = links.find((l) => l.record.id === "f5")!;
    expect(f5.lineDelta).toBe(1);
    expect(raw[f5.candidate!]).toMatchObject({ lens: "pass-simplicity", line: 35 });
  });

  it("a row the session re-anchored onto another file is linked by the same lens's words", () => {
    // comfy f4: placement anchored the notebook breakage on ruff.toml:9; the
    // record files it under the notebook.
    const raw = rawCandidatesFromEvents(events(COMFY)).candidates;
    const f4 = linkRecord(parseFindingsRecord(record(COMFY)), raw).find(
      (l) => l.record.id === "f4",
    )!;
    expect(f4.how).toBe("lens+text");
    expect(raw[f4.candidate!]!.claim).toMatch(/Pyflakes rules to the notebook/);
  });

  it("a row no lens wrote (the validator's own finding) stays unlinked", () => {
    const raw = rawCandidatesFromEvents(events(OLLAMA)).candidates;
    const f5 = linkRecord(parseFindingsRecord(record(OLLAMA)), raw).find(
      (l) => l.record.id === "f5",
    )!;
    expect(f5).toMatchObject({ how: "unlinked", candidate: null });
  });

  it("killed rows score with the LENS'S claim — never the record's reason", () => {
    for (const id of [COMFY, DBEAVER, LVGL, OLLAMA]) {
      const raw = rawCandidatesFromEvents(events(id)).candidates;
      const rec = parseFindingsRecord(record(id));
      const extras = recordExtras(linkRecord(rec, raw), raw, ["killed"]);
      const killed = rec.filter((f) => f.disposition === "killed");
      expect(extras, id).toHaveLength(killed.length);
      for (const x of extras) {
        expect(x.prov.text_source, id).toBe("lens-claim");
        expect(
          raw.map((c) => c.claim),
          id,
        ).toContain(x.content);
        for (const f of killed) expect(x.content, id).not.toBe(f.reason);
      }
    }
  });

  it("an unlinkable merged row falls back to its EVIDENCE, flagged — its reason never", () => {
    const rec = parseFindingsRecord({
      findings: [
        {
          id: "m1",
          disposition: "merged",
          lens: "pass-baseline",
          path: "x.py",
          line: 7,
          severity: "P2",
          evidence: "x.py:7 reads a closed handle",
          reason: "same defect as f2",
        },
      ],
    });
    const [x] = recordExtras(linkRecord(rec, []), [], ["merged"]);
    expect(x).toMatchObject({
      path: "x.py",
      line: 7,
      content: "x.py:7 reads a closed handle",
      prov: { text_source: "record-evidence", link: "unlinked", origin: "merged" },
    });
  });

  // A killed or doubted row's evidence may be the validator's rebuttal (the
  // ComfyUI fixture's ruff.toml row says the opposite of its lens's claim).
  // MUTATION: let a killed row fall back to its evidence again — this fails.
  it("an unlinkable killed or doubted row adds nothing: its evidence may be the rebuttal", () => {
    const rec = parseFindingsRecord({
      findings: [
        {
          id: "k1",
          disposition: "killed",
          word: "duplicate",
          lens: "pass-baseline",
          path: "x.py",
          line: 7,
          severity: "P2",
          evidence: "the handle is reopened at x.py:5 before the read",
        },
        {
          id: "d1",
          disposition: "killed",
          word: "refuted",
          lens: "pass-baseline",
          path: "x.py",
          line: 9,
          severity: "P2",
          evidence: "the guard at x.py:8 already covers it",
        },
      ],
    });
    expect(rec.map((r) => r.disposition)).toEqual(["killed", "doubted"]);
    expect(recordExtras(linkRecord(rec, []), [], ["killed", "doubted"])).toEqual([]);
  });
});

describe("the variants", () => {
  it("posted is the run's own results/all, comment for comment, in order", () => {
    for (const id of IDS) {
      const built = buildWhatifCase(
        FIX,
        CASES.find((c) => c.instance_id === id)!,
      );
      const own = postedFile(id).review.comments;
      const got = (built.results.posted["review"] as { comments: Array<Record<string, unknown>> })
        .comments;
      expect(
        got.map(({ qcr_whatif: _q, ...c }) => c),
        id,
      ).toEqual(own);
      expect(built.summary.posted_rebuilds, id).toBe(true);
    }
  });

  it("a posted+ variant keeps every posted comment first, then appends; all-candidates drops them", () => {
    const built = buildWhatifCase(
      FIX,
      CASES.find((c) => c.instance_id === DBEAVER)!,
    );
    const own = postedFile(DBEAVER).review.comments;
    type C = { content: string; qcr_whatif: { origin: string } };
    const killed = (built.results["posted+killed"]["review"] as { comments: C[] }).comments;
    expect(killed.slice(0, own.length).map((c) => c.content)).toEqual(own.map((c) => c.content));
    expect(killed.slice(own.length).map((c) => c.qcr_whatif.origin)).toEqual(["killed", "killed"]);
    const all = (built.results["all-candidates"]["review"] as { comments: C[] }).comments;
    expect(all.every((c) => c.qcr_whatif.origin === "candidate")).toBe(true);
    expect(all).toHaveLength(4);
    // The run's cost fields ride along untouched.
    expect(built.results["all-candidates"]["review"]).toMatchObject({
      summary: (postedFile(DBEAVER).review as unknown as { summary: unknown }).summary,
    });
  });

  it("converts by toOcrResult's rules: single line, RIGHT only, no lineless comment", () => {
    const c = (over: Partial<RawCandidate>): RawCandidate => ({
      ...WHO,
      index: 0,
      path: "a.ts",
      side: "RIGHT",
      severity: "P2",
      claim: "claim",
      ...over,
    });
    const extras = allCandidateExtras([
      c({ line: 10 }),
      c({ line: 11, side: "LEFT" }),
      c({ claim: "no anchor" }),
    ]);
    const { comments, excluded } = toOcrComments(extras);
    expect(comments).toEqual([
      expect.objectContaining({ path: "a.ts", start_line: 10, end_line: 10, content: "claim" }),
    ]);
    // A lineless comment would pass the harness's line gate for EVERY
    // reference in its file (judge.py skips stage 3 on a None line).
    expect(excluded).toEqual({ left_side: 1, no_line: 1 });
  });

  it("all-candidates dedupes only identical path + line + claim", () => {
    const base = { ...WHO, index: 0, path: "a.ts", side: "RIGHT" as const, severity: "P2" };
    const extras = allCandidateExtras([
      { ...base, line: 5, claim: "same" },
      { ...base, line: 5, claim: "same", lens: "pass-intent" },
      { ...base, line: 5, claim: "different wording, same defect" },
      { ...base, line: 6, claim: "same" },
    ]);
    expect(extras.map((x) => `${x.line}:${x.content}`)).toEqual([
      "5:same",
      "5:different wording, same defect",
      "6:same",
    ]);
  });

  it("dedupe keeps the head-side copy when the first one sits on the old side", () => {
    const base = { ...WHO, index: 0, path: "a.ts", line: 5, severity: "P2", claim: "same" };
    const extras = allCandidateExtras([
      { ...base, side: "LEFT" as const },
      { ...base, side: "RIGHT" as const, lens: "pass-intent" },
    ]);
    expect(extras.map((x) => x.side)).toEqual(["RIGHT"]);
    expect(toOcrComments(extras).comments).toHaveLength(1);
  });

  it("dedupe never drops the one duplicate the record anchors", () => {
    // Two lenses, the same lineless claim; the record links only the second.
    const base = { ...WHO, index: 0, path: "a.ts", side: "RIGHT" as const, severity: "P2" };
    const extras = allCandidateExtras(
      [
        { ...base, claim: "same" },
        { ...base, claim: "same", lens: "pass-intent" },
      ],
      [
        {
          record: {
            id: "F1",
            disposition: "posted",
            lenses: ["pass-intent"],
            path: "a.ts",
            line: 7,
            severity: "P2",
          },
          candidate: 1,
          how: "lens+text",
        },
      ],
    );
    expect(extras.map((x) => `${x.line}:${x.prov.anchor}:${x.content}`)).toEqual(["7:record:same"]);
    expect(toOcrComments(extras).excluded.no_line).toBe(0);
  });

  it("a lineless lens candidate takes the line the session gave its record row", () => {
    const built = buildWhatifCase(
      FIX,
      CASES.find((c) => c.instance_id === COMFY)!,
    );
    type C = { path: string; end_line: number; qcr_whatif: { anchor: string; lens: string } };
    const all = (built.results["all-candidates"]["review"] as { comments: C[] }).comments;
    const fromRecord = all.filter((c) => c.qcr_whatif.anchor === "record");
    expect(fromRecord).toEqual([
      expect.objectContaining({ path: "notebooks/comfyui_colab.ipynb", end_line: 240 }),
    ]);
    // …and the LEFT-side backcompat candidate is excluded, and counted.
    expect(built.summary.variants["all-candidates"].excluded).toEqual({ left_side: 1, no_line: 0 });
  });

  it("whatifResult on a failed case (no comments) still yields a file", () => {
    const r = whatifResult({ review: { comments: [] } }, "posted+killed", []);
    expect(r.result["review"]).toMatchObject({ comments: [] });
  });
});

function metrics(
  rows: Array<{ id: string; refs: Array<[boolean, string]> }>,
  matched: number,
): MetricsRound {
  return {
    summary: {
      evaluated_instances: rows.length,
      expected_notes: rows.reduce((a, r) => a + r.refs.length, 0),
      generated_notes: 10,
      matched_semantic_notes: matched,
      matched_line_notes: matched,
      semantic_match_rate: matched / 10,
      semantic_recall_rate: 0.1,
      semantic_f1: 0.1,
    },
    eval_res: rows.map((r) => ({
      instance_id: r.id,
      comments: r.refs.map(([m, note], i) => ({
        note: `reference ${i} of ${r.id}`,
        path: "p.py",
        from_line: 1,
        to_line: 2,
        line_match: m,
        semantic_match: m,
        matched_note: m ? note : "",
      })),
    })),
  };
}

/** The rows of a harness eval over every case of CASES, as its files list
 * each case it scored: `row` for its own case, no references for the rest. */
function everyCase(row: {
  id: string;
  refs: Array<[boolean, string]>;
}): Array<{ id: string; refs: Array<[boolean, string]> }> {
  return [row, ...IDS.filter((id) => id !== row.id).map((id) => ({ id, refs: [] }))];
}

describe("reading the scored metrics back", () => {
  it("counts per reference the rounds each variant matched it, and diffs against the control", () => {
    const rounds = {
      posted: [
        metrics(
          [
            {
              id: "a",
              refs: [
                [true, "P"],
                [false, ""],
              ],
            },
          ],
          1,
        ),
        metrics(
          [
            {
              id: "a",
              refs: [
                [false, ""],
                [false, ""],
              ],
            },
          ],
          0,
        ),
      ],
      "posted+killed": [
        metrics(
          [
            {
              id: "a",
              refs: [
                [true, "P"],
                [true, "K"],
              ],
            },
          ],
          2,
        ),
        metrics(
          [
            {
              id: "a",
              refs: [
                [true, "P"],
                [true, "K"],
              ],
            },
          ],
          2,
        ),
      ],
      "all-candidates": [
        metrics(
          [
            {
              id: "a",
              refs: [
                [false, ""],
                [false, ""],
              ],
            },
          ],
          0,
        ),
        metrics(
          [
            {
              id: "a",
              refs: [
                [false, ""],
                [false, ""],
              ],
            },
          ],
          0,
        ),
      ],
    } as const;
    const rows = refOutcomes(rounds);
    expect(rows).toHaveLength(2);
    expect(rows[1]!.matched["posted+killed"]).toEqual({
      rounds: 2,
      of: 2,
      notes: ["K"],
      note_rounds: new Map([["K", 2]]),
    });
    const k = deltaVsControl(rows, "posted+killed");
    expect(k.gained.map((r) => r.ref)).toEqual([0, 1]); // ref 0: 2/2 vs the control's 1/2
    expect(k.lost).toEqual([]);
    const all = deltaVsControl(rows, "all-candidates");
    expect(all.gained).toEqual([]);
    expect(all.lost.map((r) => r.ref)).toEqual([0]);
  });

  it("mirrors the harness's line gate (overlap, or within k lines)", () => {
    expect(lineGate(10, 12, 12, 12)).toBe(true); // overlap at the edge
    expect(lineGate(10, 12, 13, 13)).toBe(true); // 1 line away, k = 1
    expect(lineGate(10, 12, 14, 14)).toBe(false);
    expect(lineGate(10, 12, 8, 8)).toBe(false);
    expect(lineGate(10, 12, 9, 9)).toBe(true);
    expect(lineGate(10, 10, 5, 20)).toBe(true); // a span around the reference
  });

  it("reads rounds in round order, never the average; a single-round eval's unlabelled file is round 1", () => {
    const dir = mkdtempSync(join(tmpdir(), "whatif-m-"));
    const m = (n: number): string => JSON.stringify(metrics([{ id: "a", refs: [] }], n));
    writeFileSync(join(dir, "metrics_ocr_20260925_2_round_10.json"), m(10));
    writeFileSync(join(dir, "metrics_ocr_20260925_1_round_2.json"), m(2));
    writeFileSync(join(dir, "metrics_ocr_average.json"), m(99));
    expect(roundMetrics(dir).map((r) => r.summary["matched_semantic_notes"])).toEqual([2, 10]);
    const one = mkdtempSync(join(tmpdir(), "whatif-m1-"));
    writeFileSync(join(one, "metrics_ocr_20260925_212957.json"), m(4));
    expect(roundMetrics(one).map((r) => r.summary["matched_semantic_notes"])).toEqual([4]);
  });

  it("writes every variant for a copied run, and a report naming OUR text for each new match", () => {
    const out = mkdtempSync(join(tmpdir(), "whatif-"));
    cpSync(FIX, join(out, "source"), { recursive: true });
    writeFileSync(join(out, "source", "ORIGIN"), "/runs/smoke10-2\n");
    const summaries = writeWhatifRun(out, CASES);
    expect(summaries.map((s) => s.instance_id)).toEqual(IDS);
    for (const v of WHATIF_VARIANTS)
      expect(readdirSync(join(out, "results", v)).sort()).toEqual(IDS.map((i) => `${i}.json`));
    // Fake the harness's output: the killed ruff claim matches a reference in
    // every posted+killed round, and never in the control.
    const ruff =
      "The configuration still ignores every Ruff rule, so selecting `F` does not enforce any Pyflakes checks.";
    const resultPath = join(out, "results", "posted+killed", `${COMFY}.json`);
    const result = JSON.parse(readFileSync(resultPath, "utf8"));
    const correct = result.review.comments.find((c: { content: string }) => c.content === ruff);
    Object.assign(correct, { path: "p.py", start_line: 1, end_line: 2 });
    result.review.comments.unshift({
      ...correct,
      path: "other.py",
      qcr_whatif: { origin: "wrong source" },
    });
    writeFileSync(resultPath, JSON.stringify(result));
    const refs = (m: boolean): Array<[boolean, string]> => [[m, m ? ruff : ""]];
    for (const [v, m] of [
      ["posted", false],
      ["posted+killed", true],
      ["posted+merged", false],
      ["all-candidates", true],
    ] as const) {
      for (const r of [1, 2, 3]) {
        writeFileSync(
          join(out, "results", v, `metrics_ocr_2026_round_${r}.json`),
          JSON.stringify(metrics(everyCase({ id: COMFY, refs: refs(m) }), m ? 1 : 0)),
        );
      }
    }
    const r = renderWhatifReport(SET, out, CASES);
    expect(r.markdown).toContain("source run `/runs/smoke10-2`");
    expect(r.markdown).toMatch(
      /## posted\+killed: references matched more often than by the control \(1\)/,
    );
    expect(r.markdown).toContain(`**Reference:** reference 0 of ${COMFY}`);
    expect(r.markdown).toContain(`**Ours** (killed · pass-baseline · P1): ${ruff}`);
    expect(r.markdown).toContain("3/3 rounds vs posted 0/3");
    // The ruff reference sits at p.py:1-2 in the fake metrics, where the
    // control posted nothing: the report says the extra was alone there.
    expect(r.markdown).toContain("The control posted NOTHING within this reference's line gate.");
    expect(r.markdown).toMatch(
      /## posted\+merged: references matched more often than by the control \(0\)/,
    );
  });

  it("never calls a control comment rejected when the judge accepted it in some control rounds", () => {
    const out = mkdtempSync(join(tmpdir(), "whatif-acc-"));
    cpSync(FIX, join(out, "source"), { recursive: true });
    writeWhatifRun(out, CASES);
    // The control posted at the reference's spot, and the judge matched that
    // very comment in 2 of 3 rounds; the variant matched in 3 of 3.
    const ctl = "The control's own comment at the reference.";
    const posted = join(out, "results", "posted", `${COMFY}.json`);
    const file = JSON.parse(readFileSync(posted, "utf8")) as {
      review: { comments: Array<Record<string, unknown>> };
    };
    file.review.comments.push({ path: "p.py", start_line: 1, end_line: 2, content: ctl });
    writeFileSync(posted, JSON.stringify(file));
    for (const v of WHATIF_VARIANTS)
      for (const r of [1, 2, 3]) {
        const m = v === "posted" ? r !== 3 : true;
        writeFileSync(
          join(out, "results", v, `metrics_ocr_2026_round_${r}.json`),
          JSON.stringify(metrics(everyCase({ id: COMFY, refs: [[m, m ? ctl : ""]] }), m ? 1 : 0)),
        );
      }
    const md = renderWhatifReport(SET, out, CASES).markdown;
    expect(md).toContain("3/3 rounds vs posted 2/3");
    expect(md).not.toContain(`(the judge did not accept it): ${ctl}`);
    expect(md).toContain(`the judge accepted it in 2/3 control rounds): ${ctl}`);
  });
});

describe("bench.sh whatif: the copy follows nothing, and every container is hardened", () => {
  const sh = readFileSync(join(ROOT, "bench", "aacr", "bench.sh"), "utf8");

  it("runs the what-if steps in the same hardened sandbox, the login read-only", () => {
    const block = sh.slice(sh.indexOf("  whatif|whatif-eval)"), sh.indexOf("  shell)"));
    expect(block).toContain(
      '"${HARDEN[@]}" --network none --mount "type=bind,src=$d,dst=/bench-out"',
    );
    expect(block).toContain("judge_args");
    expect(block).not.toMatch(/src=\$HOME|src=~|\$REPO/);
    expect(sh).toContain(
      "type=volume,src=$AUTH_VOLUME,dst=/pi-agent-src,volume-subpath=agent,readonly",
    );
    expect(sh).toContain('>> "$HERE/whatif/$RUN.sandbox-commands.log"');
  });

  it("copies only regular files from the source run, and mounts only whatif/<id>", () => {
    // Run the real script against a stub `docker` in a scratch tree: the copy
    // is real, every docker call is logged instead of executed.
    const tmp = mkdtempSync(join(tmpdir(), "whatif-sh-"));
    const here = join(tmp, "repo", "bench", "aacr");
    mkdirSync(here, { recursive: true });
    cpSync(join(ROOT, "bench", "aacr", "bench.sh"), join(here, "bench.sh"));
    const bin = join(tmp, "bin");
    mkdirSync(bin);
    const log = join(tmp, "docker.log");
    writeFileSync(join(bin, "docker"), `#!/usr/bin/env bash\nprintf '%s\\n' "$*" >> "${log}"\n`);
    chmodSync(join(bin, "docker"), 0o755);
    // A source run with a planted symlink where a case file should be.
    const src = join(tmp, "src-run");
    const secret = join(tmp, "secret.txt");
    writeFileSync(secret, "do not copy me");
    cpSync(FIX, src, { recursive: true });
    symlinkSync(secret, join(src, "cases", COMFY, "outcome.json"));
    symlinkSync(secret, join(src, "results", "all", "planted@0000000.json"));
    mkdirSync(join(src, "cases", "not-an-instance"));
    // The head patches the control's reader re-anchors deleted-line comments by.
    writeFileSync(join(src, "cases", COMFY, "head-patches.json"), "{}\n");
    const r = spawnSync(
      "bash",
      [join(here, "bench.sh"), "whatif", "--run", "t1", "--from", src, "--judge", "mock"],
      { env: { ...process.env, PATH: `${bin}:${process.env.PATH}` }, encoding: "utf8" },
    );
    // The stub never writes results/posted, so the script stops right after
    // the generation container — which is all this test needs.
    expect(r.stderr).toContain("no what-if variants");
    const dst = join(here, "whatif", "t1", "source");
    expect(existsSync(join(dst, "cases", COMFY, "pi-events.jsonl"))).toBe(true);
    expect(existsSync(join(dst, "cases", COMFY, "head-patches.json"))).toBe(true);
    expect(existsSync(join(dst, "cases", COMFY, "outcome.json"))).toBe(false);
    expect(existsSync(join(dst, "results", "all", "planted@0000000.json"))).toBe(false);
    expect(existsSync(join(dst, "cases", "not-an-instance"))).toBe(false);
    expect(readFileSync(join(dst, "ORIGIN"), "utf8").trim()).toBe(src);
    const calls = readFileSync(log, "utf8").trim().split("\n");
    const run = calls.find((l) => l.startsWith("run "))!;
    for (const flag of ["--read-only", "--cap-drop ALL", "no-new-privileges", "--network none"])
      expect(run).toContain(flag);
    expect(run).toContain(`type=bind,src=${join(here, "whatif", "t1")},dst=/bench-out`);
    expect(run.match(/type=bind/g)).toHaveLength(1);
    // A second prepare into the same id is refused without --force.
    const again = spawnSync(
      "bash",
      [join(here, "bench.sh"), "whatif", "--run", "t1", "--from", src],
      { env: { ...process.env, PATH: `${bin}:${process.env.PATH}` }, encoding: "utf8" },
    );
    expect(again.status).not.toBe(0);
    expect(again.stderr).toContain("exists");
  });
});

describe("the record reader agrees with the production findings-record reader", () => {
  it("reads a `candidates` array, the key field and every disposition alias", () => {
    const rows = parseFindingsRecord({
      candidates: [
        { key: "K1", lens: "baseline", path: "a.py", line: 3, disposition: "vetoed" },
        { lens: "baseline", path: "a.py", line: 4, disposition: "Fold" },
        { id: "I3", lens: "baseline", path: "a.py", line: 5, disposition: "whatever" },
      ],
    });
    expect(rows.map((r) => r.id)).toEqual(["K1", "baseline@a.py:4#1", "I3"]);
    expect(rows.map((r) => r.disposition)).toEqual(["killed", "folded", "whatever"]);
  });

  it("reads `name` as the lens, as the production reader does", () => {
    const rows = parseFindingsRecord({
      findings: [{ name: "pass-security", path: "a.py", line: 3, disposition: "killed" }],
    });
    expect(rows[0]!.lenses).toEqual(["pass-security"]);
  });

  it("a vetoed row is added by posted+killed like a killed one", () => {
    const cand: RawCandidate = {
      ...WHO,
      index: 0,
      path: "a.py",
      line: 3,
      side: "RIGHT",
      severity: "P2",
      claim: "the lens's claim",
    } as RawCandidate;
    const rec = parseFindingsRecord({
      findings: [{ lens: "baseline", path: "a.py", line: 3, disposition: "vetoed" }],
    });
    const extras = recordExtras(linkRecord(rec, [cand]), [cand], ["killed", "doubted"]);
    expect(extras.map((x) => x.content)).toEqual(["the lens's claim"]);
  });

  it("reads a downgraded row with posted_as as posted and a killed validity veto as doubted, as the production reader does", () => {
    const rows = parseFindingsRecord({
      findings: [
        {
          id: "D1",
          lens: "baseline",
          path: "a.py",
          line: 3,
          disposition: "downgraded",
          posted_as: "nit",
        },
        { id: "D2", lens: "baseline", path: "a.py", line: 4, disposition: "downgraded" },
        {
          id: "V1",
          lens: "baseline",
          path: "a.py",
          line: 5,
          disposition: "killed",
          word: "refuted",
        },
        {
          id: "K1",
          lens: "baseline",
          path: "a.py",
          line: 6,
          disposition: "killed",
          word: "duplicate",
        },
      ],
    });
    expect(rows.map((r) => r.disposition)).toEqual(["posted", "downgraded", "doubted", "killed"]);
  });

  // Line numbers count on their own side of the diff, so a row and a
  // candidate on opposite sides are never an exact anchor match.
  // MUTATION: compare lines across sides in linkRecord — this fails.
  it("links a LEFT row to the LEFT candidate a line off, not the RIGHT one on the same number", () => {
    const cand = (index: number, line: number, side: "LEFT" | "RIGHT", claim: string) =>
      ({ ...WHO, index, path: "a.py", line, side, severity: "P2", claim }) as RawCandidate;
    const candidates = [
      cand(0, 40, "RIGHT", "an unrelated head-side claim"),
      cand(1, 41, "LEFT", "the removed guard"),
    ];
    const rec = parseFindingsRecord({
      findings: [{ lens: "baseline", path: "a.py", line: 40, side: "LEFT", disposition: "killed" }],
    });
    const [link] = linkRecord(rec, candidates);
    expect(link).toMatchObject({ candidate: 1, lineDelta: 1 });
    expect(recordExtras([link!], candidates, ["killed"]).map((x) => x.content)).toEqual([
      "the removed guard",
    ]);
  });

  it("does not hand a record's old-side line to a head-side candidate", () => {
    const cand: RawCandidate = {
      ...WHO,
      index: 0,
      path: "a.py",
      side: "RIGHT",
      severity: "P2",
      claim: "the lens's claim",
    } as RawCandidate;
    const rec = parseFindingsRecord({
      findings: [{ lens: "baseline", path: "a.py", line: 3, side: "LEFT", disposition: "killed" }],
    });
    const links = linkRecord(rec, [cand]);
    const killed = recordExtras(links, [cand], ["killed"]);
    expect(killed.every((x) => x.line === undefined || x.side === "LEFT")).toBe(true);
    const all = allCandidateExtras([cand], links);
    expect(all.every((x) => x.line === undefined || x.side === "LEFT")).toBe(true);
  });
});

describe("the report on control comments and missing inputs", () => {
  it("says how often the judge took EACH control comment, not the reference's total", () => {
    const out = mkdtempSync(join(tmpdir(), "whatif-per-note-"));
    cpSync(FIX, join(out, "source"), { recursive: true });
    writeWhatifRun(out, CASES);
    const a = "Control comment A at the reference.";
    const b = "Control comment B at the reference.";
    const posted = join(out, "results", "posted", `${COMFY}.json`);
    const file = JSON.parse(readFileSync(posted, "utf8")) as {
      review: { comments: Array<Record<string, unknown>> };
    };
    file.review.comments.push(
      { path: "p.py", start_line: 1, end_line: 2, content: a },
      { path: "p.py", start_line: 1, end_line: 2, content: b },
    );
    writeFileSync(posted, JSON.stringify(file));
    // The control matched A in round 1 and B in round 2; the variant in all three.
    for (const v of WHATIF_VARIANTS)
      for (const r of [1, 2, 3]) {
        const note = v === "posted" ? (r === 1 ? a : r === 2 ? b : "") : a;
        writeFileSync(
          join(out, "results", v, `metrics_ocr_2026_round_${r}.json`),
          JSON.stringify(
            metrics(everyCase({ id: COMFY, refs: [[note !== "", note]] }), note ? 1 : 0),
          ),
        );
      }
    const md = renderWhatifReport(SET, out, CASES).markdown;
    expect(md).toContain(`the judge accepted it in 1/3 control rounds): ${a}`);
    expect(md).toContain(`the judge accepted it in 1/3 control rounds): ${b}`);
    expect(md).not.toContain("accepted it in 2/3");
  });

  it("counts record evidence only among the comments a variant adds — never an excluded one", () => {
    const out = mkdtempSync(join(tmpdir(), "whatif-evidence-"));
    cpSync(FIX, join(out, "source"), { recursive: true });
    const recPath = join(out, "source", "cases", COMFY, "findings-record.json");
    const before = buildWhatifCase(
      join(out, "source"),
      CASES.find((c) => c.instance_id === COMFY)!,
    );
    const rec = JSON.parse(readFileSync(recPath, "utf8")) as { findings: unknown[] };
    // A merged row no lens candidate fits, with evidence but no line: its
    // extra is excluded (no anchor), so it adds nothing.
    rec.findings.push({
      lens: "pass-nowhere",
      path: "nowhere/at/all.py",
      disposition: "merged",
      evidence: "an unanchored claim",
    });
    writeFileSync(recPath, JSON.stringify(rec));
    const after = buildWhatifCase(
      join(out, "source"),
      CASES.find((c) => c.instance_id === COMFY)!,
    );
    const k = (b: typeof before) => b.summary.variants["posted+merged"];
    expect(k(after).excluded.no_line).toBe(k(before).excluded.no_line + 1);
    expect(k(after).from_record_evidence).toBe(k(before).from_record_evidence);
  });

  it("a rebuild that changes a variant's result drops that variant's metrics, and only its", () => {
    const out = mkdtempSync(join(tmpdir(), "whatif-metrics-"));
    cpSync(FIX, join(out, "source"), { recursive: true });
    writeWhatifRun(out, CASES);
    for (const v of WHATIF_VARIANTS)
      writeFileSync(join(out, "results", v, "metrics_ocr_2026_round_1.json"), "{}\n");
    // The same inputs again: every score stands.
    writeWhatifRun(out, CASES);
    for (const v of WHATIF_VARIANTS)
      expect(existsSync(join(out, "results", v, "metrics_ocr_2026_round_1.json"))).toBe(true);
    // A merged row the record gains changes posted+merged alone.
    const recPath = join(out, "source", "cases", COMFY, "findings-record.json");
    const rec = JSON.parse(readFileSync(recPath, "utf8")) as { findings: unknown[] };
    rec.findings.push({
      lens: "pass-nowhere",
      path: "nowhere/at/all.py",
      line: 4,
      disposition: "merged",
      evidence: "a new merged claim",
    });
    writeFileSync(recPath, JSON.stringify(rec));
    writeWhatifRun(out, CASES);
    expect(existsSync(join(out, "results", "posted+merged", "metrics_ocr_2026_round_1.json"))).toBe(
      false,
    );
    expect(existsSync(join(out, "results", "posted", "metrics_ocr_2026_round_1.json"))).toBe(true);
  });

  it("names a case whose zero counts come from a missing event stream or record", () => {
    const out = mkdtempSync(join(tmpdir(), "whatif-inputs-"));
    cpSync(FIX, join(out, "source"), { recursive: true });
    rmSync(join(out, "source", "cases", COMFY, "pi-events.jsonl"));
    writeFileSync(join(out, "source", "cases", COMFY, "findings-record.json"), "{not json");
    const summaries = writeWhatifRun(out, CASES);
    expect(summaries.find((x) => x.instance_id === COMFY)!.inputs).toEqual({
      events: false,
      record: "unreadable",
    });
    const md = renderWhatifReport(SET, out, CASES).markdown;
    expect(md).toContain(
      `- \`${COMFY}\`: no pi-events.jsonl — no raw candidates; findings-record.json unreadable — no record rows`,
    );
  });
});

describe("the report over exactly the cases it names, under the judge it names", () => {
  const GPT =
    "`gpt-x` through the local pi shim (NOT the paper's Qwen3-235B judge — same prompt, different model), 3 round(s) averaged";
  const MOCK =
    "MOCK — the harness's local string similarity. Plumbing check only; these numbers mean nothing.";

  /** A what-if run over CASES whose variants an eval over `scored.variants`
   * scored (COMFY's one reference matched in every posted+killed round only),
   * and whose source run's own `all` an eval over `scored.source` scored. */
  function scoredRun(
    prefix: string,
    scored: { variants: readonly string[]; source: readonly string[] },
    judges: { ours: string; source: string },
  ): string {
    const out = mkdtempSync(join(tmpdir(), prefix));
    cpSync(FIX, join(out, "source"), { recursive: true });
    writeWhatifRun(out, CASES);
    const rows = (ids: readonly string[], hit: boolean) =>
      ids.map((id) => ({
        id,
        refs: [[hit && id === COMFY, hit && id === COMFY ? "K" : ""]] as Array<[boolean, string]>,
      }));
    for (const v of WHATIF_VARIANTS)
      for (const r of [1, 2, 3])
        writeFileSync(
          join(out, "results", v, `metrics_ocr_2026_round_${r}.json`),
          JSON.stringify(
            metrics(rows(scored.variants, v === "posted+killed"), v === "posted+killed" ? 1 : 0),
          ),
        );
    writeFileSync(
      join(out, "source", "results", "all", "metrics_ocr_2026_round_1.json"),
      JSON.stringify(metrics(rows(scored.source, false), 2)),
    );
    writeFileSync(join(out, "judge.txt"), `${judges.ours}\n`);
    writeFileSync(join(out, "source", "judge.txt"), `${judges.source}\n`);
    return out;
  }
  const ALL = { variants: IDS, source: IDS };
  const ONE = CASES.filter((c) => c.instance_id === COMFY);

  // MUTATION: drop the scoredOtherCases checks in renderWhatifReport — this fails
  it("an --only report shows no score, case row or reference of a case it does not name", () => {
    const r = renderWhatifReport(
      SET,
      scoredRun("whatif-only-", ALL, { ours: GPT, source: GPT }),
      ONE,
    );
    expect(r.markdown).toContain(`, 1 PRs, ${ONE[0]!.references} references`);
    // every eval scored the five cases, not the one named
    expect(r.markdown).toContain(
      `_Scores not shown: posted+killed — the saved evaluation scored ${IDS.length} case(s), not the 1 selected here.`,
    );
    expect(
      (r.summary["scores"] as WhatifVariantScore[]).map((s) => [s.variant, s.matched_avg]),
    ).toEqual(WHATIF_VARIANTS.map((v) => [v, null]));
    expect(r.summary["own"]).toBeNull();
    expect(r.markdown).not.toContain("_source run's own `all`_ |");
    expect(r.markdown).not.toContain("Control check");
    for (const id of IDS) expect(r.markdown.includes(`| ${id} |`), id).toBe(id === COMFY);
    expect(r.markdown).toMatch(
      /## posted\+killed: references matched more often than by the control \(0\)/,
    );
    // Over the cases the evals scored, the same files are its scores.
    const all = renderWhatifReport(
      SET,
      scoredRun("whatif-all-", ALL, { ours: GPT, source: GPT }),
      CASES,
    );
    expect(all.markdown).not.toContain("Scores not shown");
    expect(all.markdown).toContain("_source run's own `all`_ |");
    expect(all.markdown).toMatch(
      /## posted\+killed: references matched more often than by the control \(1\)/,
    );
  });

  // MUTATION: print the judge-noise line whatever cases and judges the two scorings had — this fails
  it("reads the control's difference as judge noise only for one judge over the same cases", () => {
    const check = (scored: typeof ALL, judges: { ours: string; source: string }, cases = CASES) =>
      renderWhatifReport(SET, scoredRun("whatif-noise-", scored, judges), cases)
        .markdown.split("\n")
        .find((l) => l.startsWith("Control check"));
    // The same judge (its round count is not the judge).
    expect(check(ALL, { ours: GPT, source: GPT.replace("3 round(s)", "1 round(s)") })).toMatch(
      /^Control check: `posted` re-scored 0 matched vs the source run's own 2 \(Δ -2\) — the scale of judge noise on this set/,
    );
    const judges = check(ALL, { ours: GPT, source: MOCK });
    expect(judges).toMatch(
      /^Control check: `posted` re-scored 0 matched vs the source run's own 2/,
    );
    expect(judges).toContain("not judge noise");
    expect(judges).toContain(MOCK);
    expect(check(ALL, { ours: GPT, source: "" })).toContain("not judge noise");
    // The source run's own eval scored more cases than the re-scoring did.
    expect(check({ variants: [COMFY], source: IDS }, { ours: GPT, source: GPT }, ONE)).toBe(
      undefined,
    );
  });

  // MUTATION: name a GPT judge in the reading note whatever judge.txt says — this fails
  it("names the judge its scoring recorded in the reading note: a mock judge is no model", () => {
    const mock = renderWhatifReport(
      SET,
      scoredRun("whatif-mock-", ALL, { ours: MOCK, source: MOCK }),
      CASES,
    ).markdown;
    expect(mock).not.toContain("GPT model");
    expect(mock).toContain("Reading this: the judge was MOCK");
    const gpt = renderWhatifReport(
      SET,
      scoredRun("whatif-gpt-", ALL, { ours: GPT, source: GPT }),
      CASES,
    ).markdown;
    expect(gpt).toContain("Reading this: the judge named above is a language model");
  });
});
