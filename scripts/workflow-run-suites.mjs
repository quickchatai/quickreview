// workflow-run-suites.mjs — the one reader of the workflow-run rules for
// scripts/pr-checks.sh: it applies packages/pi-plugin/src/cigate.ts
// (workflowRunsFromRows, supersededSuites, settledSuites) so each rule has one
// implementation.
//
//   node workflow-run-suites.mjs <check-runs.json> <workflow-runs.json> <head-sha>
//
// Prints one JSON object:
//   {"superseded": {"<check suite id>": <id of the run that superseded it>},
//    "settled":    {"<check suite id>": <id of its completed run>}}
// Any failure is a line on stderr and exit 1: the caller then counts every
// check-run by its own status (stricter, never greener).
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const [, , runsFile, workflowsFile, head] = process.argv;
if (!runsFile || !workflowsFile || !head) {
  console.error("usage: workflow-run-suites.mjs <check-runs.json> <workflow-runs.json> <head-sha>");
  process.exit(1);
}
const here = dirname(fileURLToPath(import.meta.url));
const candidates = [
  join(here, "..", "packages", "pi-plugin", "dist", "src", "cigate.js"),
  join(here, "..", "node_modules", "@quickchatai", "pi-quickreview", "dist", "src", "cigate.js"),
];
let gate;
for (const c of candidates) {
  try {
    gate = await import(pathToFileURL(c).href);
    break;
  } catch {
    /* try the next */
  }
}
if (!gate) {
  console.error("workflow-run-suites: the built core (cigate.js) was not found");
  process.exit(1);
}
const read = (f) => JSON.parse(readFileSync(f, "utf8"));
const checkRuns = read(runsFile).check_runs ?? [];
const workflowRuns = read(workflowsFile).workflow_runs ?? [];
const present = new Set();
for (const c of checkRuns)
  if (typeof c?.check_suite?.id === "number") present.add(c.check_suite.id);
const runs = gate.workflowRunsFromRows(workflowRuns, head);
console.log(
  JSON.stringify({
    superseded: Object.fromEntries(gate.supersededSuites(runs, present)),
    settled: Object.fromEntries(gate.settledSuites(runs)),
  }),
);
