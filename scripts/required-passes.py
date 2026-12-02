#!/usr/bin/env python3
"""required-passes.py — the posting route's required-pass check.

    required-passes.py <state.db> <round-progress-dir> <pr> <round_no>

Prints one line and exits:
  0  "complete" or "unknown: <why>"  — posting may go on
  3  "missing: <lens> (...)"         — a required pass failed and never
                                       completed; post NOTHING
The shell mirror of src/requiredpasses.ts (`requiredPassGap`): the required
rows are the round's recorded plan rows marked `required` by the plan builder
(pass-baseline, the risk passes outside the security family and the exploit
chain's delta row), the evidence is the session's live
round-progress snapshot. Only positive evidence blocks: an unreadable plan supplies
no required rows, so the result is complete; with required rows, an unreadable
snapshot, or a snapshot of another round, is unknown and never blocks.
A row that runs one strategy of its lens (the exploit chain's `delta`, ...)
is its own obligation, `<lens>:<strategy>`, answered only by executions
launched for that strategy; a row with no strategy counts every execution of
its lens. When the lens also ran executions with no recorded strategy, which
row each ran cannot be told, so such a row, unless its own executions
completed it, is judged over the lens as a whole (every execution against
every row the phase plans for it), failing toward blocking.
tests/required-passes.test.ts runs this against the TypeScript rule.
"""
import json
import os
import re
import sqlite3
import sys

# The tier ladder in both of its spellings, PASS_TIER_ORDER and
# LEGACY_TIER_NAMES in packages/pi-plugin/src/types.ts (the TypeScript side
# strips either in round-progress.ts lensForAgent). This script cannot import
# them, so it reads scripts/tier-ladder.json, which tests/required-passes.test.ts
# pins against the two. A missing or malformed file fails loudly.
with open(os.path.join(os.path.dirname(os.path.abspath(__file__)), "tier-ladder.json"), encoding="utf-8") as _fh:
    _ladder = json.load(_fh)
TIER_SUFFIX = re.compile("--(?:" + "|".join(re.escape(t) for t in _ladder["tiers"] + _ladder["legacy"]) + ")$")


def lens_for_agent(agent):
    return TIER_SUFFIX.sub("", agent)


def load_plans(db, pr, round_no):
    try:
        con = sqlite3.connect(f"file:{db}?mode=ro", uri=True, timeout=5)
        try:
            try:
                row = con.execute(
                    "SELECT pass_plan, sweep_plan FROM rounds WHERE pr = ? AND round_no = ? ORDER BY id DESC LIMIT 1",
                    (pr, round_no),
                ).fetchone()
            except sqlite3.OperationalError:
                # Older databases predate the optional pre-approval sweep.
                row = con.execute(
                    "SELECT pass_plan, NULL FROM rounds WHERE pr = ? AND round_no = ? ORDER BY id DESC LIMIT 1",
                    (pr, round_no),
                ).fetchone()
        finally:
            con.close()
    except Exception:
        return (None, None)
    if not row:
        return (None, None)
    def parse(raw):
        try:
            plan = json.loads(raw)
            return plan if isinstance(plan, list) else None
        except Exception:
            return None
    return (parse(row[0]), parse(row[1]))


def load_progress(progress_dir, pr):
    try:
        with open(os.path.join(progress_dir, f"pr-{pr}.json")) as fh:
            value = json.load(fh)
    except Exception:
        return None
    if not isinstance(value, dict) or value.get("pr") != pr or not isinstance(value.get("agents"), list):
        return None
    # The structural checks of parseRoundProgress (round-progress.ts) that the
    # admission decision rests on: a snapshot the daemon would call unavailable
    # is unknown here too, never evidence.
    if value.get("version") not in (1, 2) or isinstance(value.get("version"), bool):
        return None
    if not isinstance(value.get("session"), str) or value.get("parent_status") not in ("active", "settled"):
        return None
    round_no = value.get("round_no")
    if round_no is not None and (isinstance(round_no, bool) or not isinstance(round_no, int) or round_no < 1):
        return None
    if any(not isinstance(a, dict) or not isinstance(a.get("agent"), str) for a in value["agents"]):
        return None
    return value


def gap(plan, progress, round_no, sweep_plan=None):
    required = {}
    lens_rows = {}
    for phase, rows in (("plan", plan), ("sweep", sweep_plan)):
        for row in rows or []:
            if isinstance(row, dict) and isinstance(row.get("lens"), str):
                lens_rows[(phase, row["lens"])] = lens_rows.get((phase, row["lens"]), 0) + 1
            if isinstance(row, dict) and row.get("required") is True and isinstance(row.get("lens"), str):
                strategy = row.get("strategy") if isinstance(row.get("strategy"), str) else None
                key = (phase, row["lens"], strategy)
                required[key] = required.get(key, 0) + 1
    if not required:
        return ("complete", None)
    if progress is None:
        return ("unknown", "no readable round-progress snapshot")
    if progress.get("round_no") != round_no:
        return ("unknown", f"round-progress snapshot is for round {progress.get('round_no', '?')}, not {round_no}")
    missing = []
    for (phase, lens, strategy), rows in required.items():
        lens_runs = [
            a for a in progress["agents"]
            if isinstance(a, dict) and isinstance(a.get("agent"), str) and lens_for_agent(a["agent"]) == lens
            and (a.get("phase") == "sweep" if phase == "sweep" else a.get("phase") in (None, "plan"))
        ]
        own = [a for a in lens_runs if strategy is None or a.get("strategy") == strategy]
        # The row's own executions completed it: an untagged execution of its
        # lens, which could have run any row, cannot undo that.
        if sum(1 for a in own if a.get("status") == "completed") >= rows:
            continue
        if strategy is not None and any(a.get("strategy") is None for a in lens_runs):
            runs = lens_runs
            rows = max(rows, lens_rows.get((phase, lens), 0))
        else:
            runs = own
        completed = sum(1 for a in runs if a.get("status") == "completed")
        failed = [a for a in runs if a.get("status") == "failed"]
        if failed and completed < rows:
            errors = "; ".join(a.get("error") or "failed" for a in failed)
            name = lens if strategy is None else f"{lens}:{strategy}"
            missing.append(f"{'sweep ' if phase == 'sweep' else ''}{name} ({completed}/{rows} completed, {len(failed)} failed: {errors})")
    return ("missing", ", ".join(missing)) if missing else ("complete", None)


def main(argv):
    if len(argv) != 5 or not argv[3].isdigit() or not argv[4].isdigit():
        print("unknown: usage: required-passes.py <state.db> <round-progress-dir> <pr> <round_no>")
        return 0
    db, progress_dir, pr, round_no = argv[1], argv[2], int(argv[3]), int(argv[4])
    plan, sweep_plan = load_plans(db, pr, round_no)
    state, detail = gap(plan, load_progress(progress_dir, pr), round_no, sweep_plan)
    print(state if detail is None else f"{state}: {detail}")
    return 3 if state == "missing" else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
