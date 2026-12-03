// Every third-party arm's report shows the saved AACR scores only as the
// scores of the cases it lists: an eval over another selection (a bigger set,
// or an `--only` subset that is not this one) leaves a dash row and the reason,
// never another selection's numbers under this one's case count. Temp dirs
// only; each report is rendered from an otherwise empty run dir.

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { BenchCase, CaseSet } from "../src/bench/aacr.js";
import { renderClaudeReport } from "../src/bench/claudecode.js";
import { renderCodexReport } from "../src/bench/codexreport.js";
import { renderOpencodeReport } from "../src/bench/opencode.js";
import { renderPireviewReport } from "../src/bench/pireview.js";
import { renderPragentReport } from "../src/bench/pragent.js";
import { renderOcrReport } from "../src/bench/report.js";

const CASE: BenchCase = {
  instance_id: "acme__widget@bbbbbbb",
  repo: "acme/widget",
  pr: 7,
  pr_url: "https://github.com/acme/widget/pull/7",
  base_commit: "a".repeat(40),
  head_commit: "b".repeat(40),
  language: "Python",
  pr_category: "Bug Fixes",
  change_line_count: 3,
  references: 2,
};
const OTHER = "acme__widget@ccccccc";
const SET: CaseSet = {
  name: "t",
  dataset: { source: "s", commit: "ab8af8d5c74e", file: "f", sha256: "x" },
  rule: "",
  references: 2,
  cases: [CASE],
  backups: [],
};

/** One judge round's metrics file as the harness writes it. */
const round = (ids: string[], missing: string[] = []): string =>
  JSON.stringify({
    ex_info: { missing_instance_ids: missing },
    summary: {
      evaluated_instances: ids.length,
      generated_notes: 9,
      matched_semantic_notes: 3,
      expected_notes: 12,
      semantic_match_rate: 0.333,
      semantic_recall_rate: 0.25,
      semantic_f1: 0.286,
      line_match_rate: 0.5,
      line_recall_rate: 0.4,
    },
    eval_res: ids.map((instance_id) => ({ instance_id, comments: [] })),
  });

let out: string;
beforeEach(() => {
  out = mkdtempSync(join(tmpdir(), "bench-arm-scores-"));
  mkdirSync(join(out, "results", "all"), { recursive: true });
});
afterEach(() => rmSync(out, { recursive: true, force: true }));

// MUTATION: render aacrScoreTable(roundMetrics(…)) instead of aacrScoreTableFor in any one of these reports — this fails
describe.each([
  ["open-code-review", renderOcrReport],
  ["Codex CLI", renderCodexReport],
  ["PR-Agent", renderPragentReport],
  ["OpenCode", renderOpencodeReport],
  ["Claude Code", renderClaudeReport],
  ["pi-review", renderPireviewReport],
] as const)("the %s report's scores", (_arm, render) => {
  const file = (): string =>
    join(out, "results", "all", "metrics_ocr_20261201_000000_round_1.json");
  const scored = "| 1 | 1/1 | 9 | 3/12 | 0.333 | 0.25 | 0.286 | 0.5 | 0.4 |";

  it("are another selection's when the eval scored a case this report does not list", () => {
    writeFileSync(file(), round([CASE.instance_id, OTHER]));
    const md = render(SET, out, [CASE]);
    expect(md).not.toContain("| 1 | 2/1 |");
    expect(md).toContain(
      "_Scores not shown: the saved evaluation scored 2 case(s), not the 1 selected here.",
    );
  });

  it("are another selection's when the eval found no result for a case it was given", () => {
    writeFileSync(file(), round([CASE.instance_id], [OTHER]));
    expect(render(SET, out, [CASE])).toContain("_Scores not shown:");
  });

  it("are this report's when the eval scored exactly its cases", () => {
    writeFileSync(file(), round([CASE.instance_id]));
    const md = render(SET, out, [CASE]);
    expect(md).toContain(scored);
    expect(md).not.toContain("_Scores not shown:");
  });
});
