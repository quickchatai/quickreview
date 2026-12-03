// The decoding and rendering the two rehearsal report generators share (worker-rehearsal/report.mjs and
// cutover-rehearsal/report.mjs): the results.tsv and facts.tsv formats the drivers write, and one check-table row.
// A format change is made here once.
import { readFileSync } from "node:fs";

const tsvLines = (path) =>
  readFileSync(path, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => l.split("\t"));

/** results.tsv: one `id<TAB>pass|fail<TAB>title<TAB>detail` row per check. */
export const readResults = (path) => tsvLines(path);

/** facts.tsv: `key<TAB>value`, the value keeping any further tabs. */
export const readFacts = (path) => new Map(tsvLines(path).map(([k, ...v]) => [k, v.join("\t")]));

export const cell = (s) =>
  String(s ?? "")
    .replace(/\|/g, "\\|")
    .replace(/\n/g, " ");

export const checkRow = ([id, status, title, detail]) =>
  `| ${id} | ${cell(title)} | ${status === "pass" ? "pass" : "**FAIL**"} | ${cell(detail)} |`;
