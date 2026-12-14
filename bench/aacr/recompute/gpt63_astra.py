#!/usr/bin/env python3
"""The dataset's GPT-6.3 Astra run: `gpt63_astra/`, built, checked and recomputed. No model call.

    uv run --no-project --with pyarrow python bench/aacr/recompute/gpt63_astra.py --data <hf-dataset> [--json OUT]
    uv run --no-project --with pyarrow python bench/aacr/recompute/gpt63_astra.py build --runs-dir <runs> \\
        --data <hf-dataset> --repo <checkout> --qodo-gt <qodo jsonl> --out <dir>/gpt63_astra

One run: QuickReview on GPT-6.3 Astra (`a63`), every tier on that model, with pi 1.10.0, on 50 of the 100 pull
requests of Qodo's PR-Review-Bench (every second one of the set `qodo-pr100`, in its order), scored by the
judge of the dataset's other Qodo rows (gpt-6.1-sol at reasoning effort low). The folder holds the run's
reviews and the judge's verdicts in the columns of the dataset's `qodo_reviews` and `qodo_verdicts`, its
setup (`arms`) and one row per review (`cases`). Two earlier setups are recounted beside it on the same 50
pull requests, from rows the dataset already holds and this folder does not repeat: QuickReview 1.6.0 on
GPT-6.2 Sol (`s62`, `gpt62_sol/`'s Qodo rows) and the build frozen on 2026-10-04 on GPT-6.1 Sol (`final1`,
tool `quickreview-frozen` in the tables).

checks() is what the export's validation.json and the claims verifier's release checks hold for it:

  - every file of `gpt63_astra/` is the committed manifest's (bench/aacr/hf/gpt63-astra.sha256);
  - every table has exactly its listed columns, the Qodo tables the dataset's columns;
  - the rows are whole (whole_problems): one review per pull request, each a pull request of the set that
    both earlier setups have, in the set's every-second order; one verdict per issue of a reviewed pull
    request; a match names a comment of the review, once, with the location flags qodo_judge.located gives;
    one case per review with its cost and minutes; the setup row names the run and its scoring;
  - README.md is readme() of numbers();
  - every number the README prints (RESULT), recomputed from the folder and the dataset's rows.

claim_metrics.Gpt63Astra gives numbers() by name to the claims verifier (`gpt63_astra` keys). Tables are
`.parquet` or `.jsonl` (the tests' fixtures).
"""
from __future__ import annotations

import argparse
import collections
import json
import os
import statistics
import sys
from typing import Dict, List, Optional

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
from tables import data_dir_of, load_table  # noqa: E402
import gpt62_sol as GS  # noqa: E402  (the manifest and table helpers, and where s62's and final1's rows are)

FOLDER = "gpt63_astra"
MANIFEST = os.path.join(os.path.dirname(HERE), "hf", "gpt63-astra.sha256")
ARM = "a63"
SET = "qodo-pr100"
RUN = f"{ARM}-{SET}"  # the review run
SCORING = f"{RUN}.qodo-first50"  # its scoring dir, and so the rows' work_dir (hf_export.work_dir_name)
STEP = 2  # the run's pull requests: every second one of the set, in the set's order, from its first
JUDGE, EFFORT = GS.MQ_JUDGE, GS.MQ_EFFORT
MODEL = "openai-codex/gpt-6.3-astra"
PI = "1.10.0"
# the three setups, newest first: the scoring's work dir and the tool its rows carry
SETUPS = (ARM, GS.NEW, GS.OLD)
WORK = {ARM: SCORING, GS.NEW: GS.QODO_WORK[GS.NEW], GS.OLD: GS.QODO_WORK[GS.OLD]}
TOOL = {ARM: ARM, GS.NEW: GS.MQ_TOOL[GS.NEW], GS.OLD: GS.MQ_TOOL[GS.OLD]}
QODO_RULES = GS.QODO_RULES
QODO_TABLES = ("qodo_reviews", "qodo_verdicts")

TABLES: Dict[str, tuple] = {
    "arms": ("arm_id", "display_name", "image", "image_id", "config", "profile", "qcr_commit",
             "qcr_commit_on_public_main", "qcr_commit_match", "qcr_commit_dirty", "pi", "engine", "reviewer_model",
             "tiers", "run", "set", "prs", "qodo_scoring", "judge", "started_at", "finished_at", "note"),
    "cases": ("arm_id", "instance_id", "set", "run", "pr_url", "status", "verdict", "usd", "minutes", "n_posted",
              "planned_passes", "executed_passes", "model_errors", "judged"),
    **{n: GS.TABLES[n] for n in QODO_TABLES},
}

# The numbers the README prints, each recomputed by numbers() (checks() compares, rounded as printed:
# percentages and comments per PR to one decimal, dollars to cents, minutes to one decimal).
RESULT: Dict[str, object] = {
    "prs": 50, "set_prs": 100, "issues": 292, "issues.functional": 150, "issues.rule": 142, "a63.n5.comments": 312,
    "a63.n5.per_pr": 6.2, "a63.n5.precision": 33.0, "a63.n5.recall": 35.3, "a63.n5.f1": 34.1,
    "a63.n5.recall_functional": 57.3, "a63.n5.recall_rule": 12.0, "a63.n5.hits": 103, "a63.n5.hits_functional": 86,
    "a63.n5.hits_rule": 17, "a63.same_file.precision": 33.3, "a63.same_file.recall": 35.6, "a63.same_file.f1": 34.4,
    "a63.semantic.precision": 35.6, "a63.semantic.recall": 38.0, "a63.semantic.f1": 36.8, "s62.n5.comments": 387,
    "s62.n5.per_pr": 7.7, "s62.n5.precision": 26.6, "s62.n5.recall": 35.3, "s62.n5.f1": 30.3,
    "s62.n5.recall_functional": 56.0, "s62.n5.recall_rule": 13.4, "s62.n5.hits": 103, "s62.n5.hits_functional": 84,
    "s62.n5.hits_rule": 19, "final1.n5.comments": 383, "final1.n5.per_pr": 7.7, "final1.n5.precision": 35.0,
    "final1.n5.recall": 45.9, "final1.n5.f1": 39.7, "final1.n5.recall_functional": 56.7,
    "final1.n5.recall_rule": 34.5, "final1.n5.hits": 134, "final1.n5.hits_functional": 85,
    "final1.n5.hits_rule": 49, "a63.usd_total": 409.39, "a63.usd_per_pr": 8.19, "a63.minutes_median": 6.8,
    "s62.usd_per_pr": 3.68, "s62.minutes_median": 13.4, "final1.usd_per_pr": 2.62, "final1.minutes_median": 17.5,
    "a63.tag.blocker": 227, "a63.tag.question": 85, "a63.prs_without": 0, "a63.ok": 50, "a63.rate_limited": 11,
    "a63.cases_rate_limited": 4, "a63.passes_planned": 738, "a63.passes_not_run": 2, "a63.cases_pass_not_run": 2,
    "paired.s62.functional.both": 80, "paired.s62.functional.a63_only": 6, "paired.s62.functional.other_only": 4,
    "paired.s62.rule.both": 17, "paired.s62.rule.a63_only": 0, "paired.s62.rule.other_only": 2,
    "paired.final1.functional.both": 83, "paired.final1.functional.a63_only": 3,
    "paired.final1.functional.other_only": 2, "paired.final1.rule.both": 17, "paired.final1.rule.a63_only": 0,
    "paired.final1.rule.other_only": 32,
}
DECIMALS = {"per_pr": 1, "precision": 1, "recall": 1, "f1": 1, "recall_functional": 1, "recall_rule": 1,
            "usd_total": 2, "usd_per_pr": 2, "minutes_median": 1}

COLUMNS_CHECK = "every table has exactly its listed columns, the Qodo tables the dataset's"
WHOLE_CHECK = ("the rows are whole: one review per pull request of the set's every-second half, which s62 and "
               "final1 also have; one verdict per issue; every match on a comment of its review, once, located as "
               "qodo_judge.located gives; one case per review with its cost and minutes; the setup row names the "
               "run and its scoring")
README_CHECK = "README.md is the one its tables and the dataset's rows give (readme())"
NUMBERS_CHECK = "every number the README prints, recomputed from the folder and the dataset's rows"


# ---------------------------------------------------------------------------------------------------- reading

def root_of(path: str) -> str:
    """The dataset root of a dataset dir, its data/ dir or the folder: the dir that holds data/ and gpt63_astra/."""
    p = os.path.abspath(path)
    if os.path.basename(p) == FOLDER:
        return os.path.dirname(p)
    d = os.path.abspath(data_dir_of(p))
    return os.path.dirname(d) if os.path.basename(d) == "data" else d


def folder_of(path: str) -> str:
    return os.path.join(root_of(path), FOLDER)


def read_manifest(path: str = MANIFEST) -> Dict[str, str]:
    return GS.read_manifest(path)


def _files(folder: str) -> Dict[str, str]:
    import hashlib
    have: Dict[str, str] = {}
    for d, _, files in os.walk(folder) if os.path.isdir(folder) else []:
        for f in files:
            p = os.path.join(d, f)
            with open(p, "rb") as fh:
                have[FOLDER + "/" + os.path.relpath(p, folder).replace(os.sep, "/")] = hashlib.sha256(fh.read()).hexdigest()
    return have


def manifest_problems(folder: str, manifest: Dict[str, str]) -> Dict[str, List[str]]:
    """The files of a `gpt63_astra` folder against the manifest: missing, extra and differing, each sorted."""
    have = _files(folder)
    return {"missing": sorted(set(manifest) - set(have)), "extra": sorted(set(have) - set(manifest)),
            "differs": sorted(p for p in set(have) & set(manifest) if have[p] != manifest[p])}


def write_manifest(root: str, path: str) -> None:
    """A `sha256sum` manifest of a dataset root's gpt63_astra/ (paths relative to the root), sorted."""
    with open(path, "w") as f:
        f.write("".join(f"{sha}  {rel}\n" for rel, sha in sorted(_files(os.path.join(root, FOLDER)).items())))


def file_rows(root: str) -> List[tuple]:
    """(path under the dataset root, rows) of every table of the folder present."""
    folder = folder_of(root)
    out = []
    for t in TABLES:
        if os.path.exists(os.path.join(folder, f"{t}.parquet")):
            import pyarrow.parquet as pq
            out.append((f"{FOLDER}/{t}.parquet", pq.ParquetFile(os.path.join(folder, f"{t}.parquet")).metadata.num_rows))
        elif os.path.exists(os.path.join(folder, f"{t}.jsonl")):
            out.append((f"{FOLDER}/{t}.jsonl", len(load_table(folder, t))))
    return out


def tables_of(path: str) -> Dict[str, List[dict]]:
    """Every table of the folder (`path`: the dataset root, its data/ dir or the folder itself)."""
    d = path if os.path.basename(os.path.abspath(path)) == FOLDER else folder_of(path)
    return {n: load_table(d, n) for n in TABLES}


def dataset_of(root: str) -> Dict[str, List[dict]]:
    """What the run is read beside: Qodo's issues and pull requests in the dataset's tables, final1's Qodo rows
    there (its scoring's work dir) and s62's in `gpt62_sol/`."""
    root = root_of(root)
    gs = GS.folder_of(root)
    out = {"qodo_issues": GS._data(root, "qodo_issues", ("pr_url", "issue_index", "file_path", "start_line",
                                                         "end_line", "rule_name", "functional")),
           "qodo_prs": GS._data(root, "qodo_prs", ("pr_url",))}
    for n in QODO_TABLES:
        out[f"{GS.OLD}_{n}"] = GS._data(root, n, None, WORK[GS.OLD], key="work_dir")
        out[f"{GS.NEW}_{n}"] = [r for r in load_table(gs, n) if r["work_dir"] == WORK[GS.NEW]]
    return out


def rows_of(t: Dict[str, List[dict]], data: Dict[str, List[dict]], name: str, s: str) -> List[dict]:
    """One setup's rows of a Qodo table, of its tool: a63's from the folder, the others' from the dataset."""
    src = t[name] if s == ARM else data[f"{s}_{name}"]
    return [r for r in src if r["work_dir"] == WORK[s] and r["tool"] == TOOL[s]]


# ---------------------------------------------------------------------------------------------------- numbers

def numbers(path: str) -> Dict[str, object]:
    """Every number of the run, by name, from a dataset root (the folder, `gpt62_sol/` and the tables)."""
    return numbers_of(tables_of(path), dataset_of(path))


def numbers_of(t: Dict[str, List[dict]], data: Dict[str, List[dict]]) -> Dict[str, object]:
    """The run's pull requests and their issues; per setup and location rule, on those pull requests alone, the
    judged comments, precision, recall, F1 and the recall on functional issues and on rule violations
    (claim_metrics.Qodo over the verdicts); each setup's cost and time; a63's comment tags, its reviews that
    finished, the rate-limit errors and the passes that did not run; and the issues a63 and each earlier setup
    found that the other did not."""
    import claim_metrics as CM
    out: Dict[str, object] = {}
    prs = {r["pr_url"] for r in rows_of(t, data, "qodo_reviews", ARM)}
    issues = [i for i in data["qodo_issues"] if i["pr_url"] in prs]
    kind = {(i["pr_url"], i["issue_index"]): ("functional" if i["functional"] else "rule") for i in issues}
    out["prs"] = len(prs)
    out["set_prs"] = len(data["qodo_prs"])
    out["issues"] = len(kind)
    for x in ("functional", "rule"):
        out[f"issues.{x}"] = sum(1 for v in kind.values() if v == x)
    hits: Dict[str, set] = {}
    for s in SETUPS:
        rs = [r for r in rows_of(t, data, "qodo_reviews", s) if r["pr_url"] in prs]
        vs = [v for v in rows_of(t, data, "qodo_verdicts", s) if v["pr_url"] in prs and v["judge"] == JUDGE]
        view = CM.Tables(None)
        view._t = {"qodo_issues": issues, "qodo_reviews": rs, "qodo_verdicts": vs}
        q = CM.Qodo(view)
        out[f"{s}.prs"] = len(rs)
        for rule, loc, suffix in QODO_RULES:
            k = f"{WORK[s]}|{TOOL[s]}@{JUDGE}:"
            for m in ("comments", "per_pr", "precision", "recall", "f1", "recall_functional", "recall_rule"):
                out[f"{s}.{rule}.{m}"] = q.value(k + m + (suffix if m not in ("comments", "per_pr") else "")) if rs and vs else None
            h = {(v["pr_url"], v["issue_index"]) for v in vs if v["matched"] and (loc is None or v[loc])}
            if rule == "n5":
                hits[s] = h
            out[f"{s}.{rule}.hits"] = len(h)
            for x in ("functional", "rule"):
                out[f"{s}.{rule}.hits_{x}"] = sum(1 for i in h if kind.get(i) == x)
        usd, mins = [r["cost_usd"] for r in rs], [r["minutes"] for r in rs]
        out[f"{s}.usd_total"] = sum(usd) if rs and None not in usd else None
        out[f"{s}.usd_per_pr"] = out[f"{s}.usd_total"] / len(rs) if out[f"{s}.usd_total"] is not None else None
        out[f"{s}.minutes_median"] = statistics.median(mins) if rs and None not in mins else None
    mine = rows_of(t, data, "qodo_reviews", ARM)
    for x, n in collections.Counter(GS._tag(c["body"]) for r in mine for c in r["comments"] or []).items():
        out[f"{ARM}.tag.{x}"] = n
    out[f"{ARM}.prs_without"] = sum(1 for r in mine if not r["n_comments"])
    cases = [c for c in t["cases"] if c["arm_id"] == ARM]
    limited = [(c["model_errors"] or {}).get("rate_limited") or 0 for c in cases]
    lost = [(c["planned_passes"] or 0) - (c["executed_passes"] or 0) for c in cases]
    out[f"{ARM}.ok"] = sum(1 for c in cases if c["status"] == "ok")
    out[f"{ARM}.rate_limited"] = sum(limited)
    out[f"{ARM}.cases_rate_limited"] = sum(1 for x in limited if x)
    out[f"{ARM}.passes_planned"] = sum(c["planned_passes"] or 0 for c in cases)
    out[f"{ARM}.passes_not_run"] = sum(max(x, 0) for x in lost)
    out[f"{ARM}.cases_pass_not_run"] = sum(1 for x in lost if x > 0)
    for s in SETUPS[1:]:
        for x in ("functional", "rule"):
            items = [i for i, k in kind.items() if k == x]
            a, b = hits[ARM], hits[s]
            out[f"paired.{s}.{x}.both"] = sum(1 for i in items if i in a and i in b)
            out[f"paired.{s}.{x}.{ARM}_only"] = sum(1 for i in items if i in a and i not in b)
            out[f"paired.{s}.{x}.other_only"] = sum(1 for i in items if i not in a and i in b)
    return out


def result_values(n: Dict[str, object], result: Optional[Dict[str, object]] = None) -> Dict[str, object]:
    """numbers() at RESULT's names, rounded as the README prints them; a number numbers() does not give is None."""
    out = {}
    for k in (RESULT if result is None else result):
        v, d = n.get(k), DECIMALS.get(k.rsplit(".", 1)[-1])
        out[k] = round(v, d) if isinstance(v, float) and d is not None else v
    return out


# ---------------------------------------------------------------------------------------------------- checks

def whole_problems(t: Dict[str, List[dict]], data: Dict[str, List[dict]]) -> Dict[str, object]:
    """The folder's rows against each other and the dataset's: {problem: examples}."""
    sys.path.insert(0, os.path.join(os.path.dirname(HERE), "ext"))
    from qodo_judge import located
    bad: Dict[str, object] = {}
    for name in QODO_TABLES:
        stray = sorted({f"{r['work_dir']}|{r['tool']}@{r['judge']}" for r in t[name]
                        if (r["work_dir"], r["tool"], r["judge"]) != (SCORING, ARM, JUDGE)})
        if stray:
            bad[f"{name}: a row of another scoring, tool or judge than a63's (work dir {SCORING}, judge {JUDGE})"] = stray[:5]
    mine = [r["pr_url"] for r in t["qodo_reviews"]]
    half = [p["pr_url"] for p in data["qodo_prs"]][::STEP]
    if not mine or len(set(mine)) != len(mine) or sorted(mine) != sorted(half):
        bad[f"qodo_reviews: not one review of every pull request {STEP} apart in the set's order, from its first"] = {
            "reviews": len(mine), "want": len(half)}
    for s in SETUPS[1:]:
        have = {r["pr_url"] for r in rows_of(t, data, "qodo_reviews", s)}
        if set(mine) - have:
            bad[f"qodo_reviews: a pull request {s} has no review of (tool {TOOL[s]}, work dir {WORK[s]})"] = sorted(set(mine) - have)[:5]
    want = collections.defaultdict(set)
    for i in data["qodo_issues"]:
        want[i["pr_url"]].add(i["issue_index"])
    got = collections.defaultdict(list)
    for v in t["qodo_verdicts"]:
        got[v["pr_url"]].append(v["issue_index"])
    off = sorted(u for u in set(mine) | set(got) if u not in mine or sorted(got.get(u, [])) != sorted(want.get(u, ())))
    if off:
        bad["qodo_verdicts: not one verdict on each issue of a reviewed PR"] = off[:5]
    issues = {(i["pr_url"], i["issue_index"]): i for i in data["qodo_issues"]}
    comments = {r["pr_url"]: {c["index"]: c for c in r["comments"] or []} for r in t["qodo_reviews"]}
    off, used = [], set()
    for v in t["qodo_verdicts"]:
        c = comments.get(v["pr_url"], {}).get(v["comment_index"]) if v["matched"] else None
        if v["matched"] and (c is None or (v["pr_url"], v["comment_index"]) in used):
            off.append(f"{v['pr_url']}#{v['issue_index']}: comment {v['comment_index']}")
            continue
        if c is not None:
            used.add((v["pr_url"], v["comment_index"]))
        x = issues.get((v["pr_url"], v["issue_index"]))
        flags = (bool(c) and x is not None and located(c, x, 5), bool(c) and x is not None and located(c, x, float("inf")))
        if flags != (bool(v["located_n5"]), bool(v["located_same_file"])):
            off.append(f"{v['pr_url']}#{v['issue_index']}: located")
    if off:
        bad["qodo_verdicts: a match on no comment of the review, or twice, or location flags qodo_judge.located does "
            "not give"] = off[:5]
    revs = {r["pr_url"]: r for r in t["qodo_reviews"]}
    cs = [c for c in t["cases"] if c["arm_id"] == ARM]
    off = sorted(str(c["pr_url"]) for c in cs
                 if c["pr_url"] not in revs or not c["judged"] or c["set"] != SET or c["run"] != RUN
                 or (c["usd"], c["minutes"]) != (revs[c["pr_url"]]["cost_usd"], revs[c["pr_url"]]["minutes"]))
    if off or len(cs) != len(t["cases"]) or sorted(c["pr_url"] for c in cs) != sorted(revs):
        bad["cases: not one case per reviewed PR, of the run, with its review's cost and minutes"] = off[:5]
    arm = t["arms"][0] if len(t["arms"]) == 1 else {}
    want_arm = {"arm_id": ARM, "run": RUN, "set": SET, "qodo_scoring": SCORING, "prs": len(mine), "pi": PI,
                "reviewer_model": MODEL, "judge": f"{JUDGE} at reasoning effort {EFFORT}"}
    off = sorted(k for k, v in want_arm.items() if arm.get(k) != v)
    if off:
        bad["arms: not the one row of a63 with its run, set, scoring, pull requests, pi, model and judge"] = off
    return bad


def checks(root: str, manifest_path: str = MANIFEST, result: Optional[Dict[str, object]] = None) -> List[dict]:
    """The run's checks of validation.json (the module docstring), on a dataset root."""
    result = RESULT if result is None else result
    root = root_of(root)
    folder = os.path.join(root, FOLDER)
    out: List[dict] = []

    def check(what, got, want):
        out.append({"check": f"{FOLDER}: {what}", "got": got, "want": want, "ok": GS._same(got, want)})

    try:
        man = manifest_problems(folder, read_manifest(manifest_path))
    except OSError as e:
        man = {"error": str(e)}
    check("every file is the committed manifest's (bench/aacr/hf/gpt63-astra.sha256), none missing, extra or "
          "differing", man, {"missing": [], "extra": [], "differs": []})
    if not os.path.isdir(folder):
        why = f"no {FOLDER}/ beside the tables"
        for what, want in ((COLUMNS_CHECK, {}), (WHOLE_CHECK, {}), (README_CHECK, True), (NUMBERS_CHECK, result)):
            check(what, why, want)
        return out
    errs = (SystemExit, OSError, ValueError, KeyError, TypeError, IndexError)
    try:
        cols = {t: c for t, want in TABLES.items() if sorted(c := GS.columns_of(folder, t)) != sorted(want)}
        cols.update({f"the dataset's {t}": c for t in QODO_TABLES
                     if sorted(c := GS.dataset_columns(root, t)) != sorted(TABLES[t])})
    except errs as e:
        cols = {"error": str(e)}
    check(COLUMNS_CHECK, cols, {})
    try:
        t, data = tables_of(folder), dataset_of(root)
    except errs as e:
        t, data = None, {"error": str(e)}
    try:
        whole = whole_problems(t, data) if t is not None else data
    except errs as e:
        whole = {"error": str(e)}
    check(WHOLE_CHECK, whole, {})
    try:
        n = numbers_of(t, data) if t is not None else data
    except errs as e:
        n = {"error": str(e)}
    try:
        with open(os.path.join(folder, "README.md"), encoding="utf-8") as f:
            same = f.read() == readme(n)
    except errs as e:
        same = {"error": str(e)}
    check(README_CHECK, same, True)
    try:
        got = result_values(n, result) if "error" not in n else n
    except errs as e:
        got = {"error": str(e)}
    check(NUMBERS_CHECK, got, result)
    return out


# ---------------------------------------------------------------------------------------------------- build

def collect(a) -> tuple:
    """The folder's tables from the run and its scoring dir, and the scrub's counts: (tables, counts)."""
    import hashlib
    sys.path.insert(0, os.path.dirname(HERE))
    import compare
    import hf_export as H
    import release_catalogue as RC

    counts = collections.Counter()
    runs_dir = os.path.abspath(a.runs_dir)
    run_dir = os.path.join(runs_dir, RUN)
    rj = json.load(open(os.path.join(run_dir, "run.json")))
    aj = json.load(open(os.path.join(runs_dir, f"{RUN}.arm.json")))
    if (rj.get("set"), rj.get("pi"), rj["models"]["conversation"]) != (SET, PI, MODEL):
        raise SystemExit(f"{RUN}: run.json is of set {rj.get('set')}, pi {rj.get('pi')}, model {rj['models']['conversation']}")
    tiers = rj["models"].get("tiers") or {}
    if {v.split(":")[0] for v in tiers.values()} != {MODEL}:
        raise SystemExit(f"{RUN}: a tier is not on {MODEL}: {tiers}")
    judge = GS._mq_judge(os.path.join(runs_dir, SCORING))
    commit = rj["qcr_commit"]
    on = GS._on_main(a.repo, commit.replace("-dirty", ""))
    f = RC.commit_fields(commit, {commit: commit if on else None}, {commit: {"match": "same"}} if on else {})
    with open(a.qodo_gt, "rb") as fh:
        raw = fh.read()
    if hashlib.sha256(raw).hexdigest() != H.QODO_GT_SHA256:
        raise SystemExit("--qodo-gt is not the pinned Qodo PR-Review-Bench file (sha256 mismatch)")
    gt = {r["pr_url_to_review"]: r for r in map(json.loads, raw.decode().splitlines()) if r}
    qset = json.load(open(os.path.join(os.path.dirname(HERE), "sets", f"{SET}.json")))["cases"]
    if rj["cases"] != [c["instance_id"] for c in qset][::STEP]:
        raise SystemExit(f"{RUN}: its cases are not every pull request {STEP} apart in {SET}'s order")
    x = H.Exporter(argparse.Namespace(runs_dir=runs_dir))
    qr, qv = [], []
    x._qodo_dir(x.rd(SCORING), SCORING, {"quickreview": ARM}, RUN, gt, {c["pr_url"]: c for c in qset}, {}, qr, qv, False)
    if x.notes:
        raise SystemExit(f"the export's notes on a63's scoring: {x.notes}")
    counts.update(x.counts)
    for name, rows in (("qodo_reviews", qr), ("qodo_verdicts", qv)):
        for r in rows:
            if sorted(r) != sorted(TABLES[name]):
                raise SystemExit(f"{name}: the export's row has columns {sorted(r)}, not {sorted(TABLES[name])}")
    scored = {r["pr_url"] for r in qr}
    url_of = {c["instance_id"]: c["pr_url"] for c in qset}
    cases = []
    for pr in rj["cases"]:
        case = os.path.join(run_dir, "cases", pr)
        summ = json.load(open(os.path.join(case, "case-summary.json")))
        usd, mins = compare.usd_and_minutes(case)
        res = json.load(open(os.path.join(run_dir, "results", "all", f"{pr}.json")))
        cases.append({"arm_id": ARM, "instance_id": pr, "set": SET, "run": RUN, "pr_url": url_of[pr],
                      "status": summ.get("status"), "verdict": (res.get("qcr") or {}).get("verdict"), "usd": usd,
                      "minutes": mins, "n_posted": len(json.load(open(os.path.join(case, "comments.json")))),
                      "planned_passes": len(summ.get("planned_lenses") or []),
                      # of the planned passes, those that ran (a pass name repeats once per sweep group)
                      "executed_passes": sum((collections.Counter(summ.get("planned_lenses") or [])
                                              & collections.Counter(summ.get("executed_passes") or [])).values()),
                      "model_errors": GS._model_errors(summ), "judged": url_of[pr] in scored})
    arms = [{"arm_id": ARM, "display_name": "QuickReview on GPT-6.3 Astra (pi 1.10.0)", "image": aj["image"],
             "image_id": aj["image_id"], "config": aj["config"], "profile": rj.get("profile") or None, **f,
             "pi": rj.get("pi"), "engine": GS._engine(rj.get("engine")), "reviewer_model": MODEL,
             "tiers": ", ".join(f"{k}={v}" for k, v in tiers.items()), "run": RUN, "set": SET, "prs": len(rj["cases"]),
             "qodo_scoring": SCORING, "judge": judge, "started_at": rj.get("started_at"),
             "finished_at": rj.get("finished_at"),
             "note": "QuickReview main after its 1.7.1 release with the pi 1.10.0 dependency update on top (the "
                     "first pi release that lists GPT-6.3 Astra), review.quiet=true, on the SDK engine; every tier "
                     "on GPT-6.3 Astra (light and standard at medium effort, deep at high); a lens pass may run 20 "
                     "minutes (engine.lens_pass_deadline_min=20). Run on a ChatGPT login, so cost is pi's list-price "
                     "estimate, not a bill"}]
    S = lambda r: H.scrub_obj(r, counts)  # noqa: E731
    tables = {"arms": arms, "cases": cases, "qodo_reviews": qr, "qodo_verdicts": qv}
    return {n: [S(r) for r in rows] for n, rows in tables.items()}, counts


def build(a) -> None:
    """Write the folder from the run and its scoring dir (`gpt63_astra.py build --help`)."""
    sys.path.insert(0, os.path.dirname(HERE))
    import hf_export as H

    out = os.path.abspath(a.out)
    if os.path.basename(out) != FOLDER:
        raise SystemExit(f"--out: the `{FOLDER}` folder itself, not {out}")
    if os.path.exists(out):
        raise SystemExit(f"--out {out} exists: give a new folder (nothing is overwritten)")
    tmp = out + ".partial"
    if os.path.exists(tmp):
        raise SystemExit(f"{tmp} exists: move it away first")
    tables, counts = collect(a)
    os.makedirs(tmp)
    write_tables(tables, tmp)
    text = readme(numbers_of({n: load_table(tmp, n) for n in TABLES}, dataset_of(a.data)))
    # checks() compares README.md with readme() of the tables, so the scrub may not change it
    if H.scrub_obj(text, collections.Counter()) != text:
        raise SystemExit(f"README.md: the scrub would rewrite it; {tmp} is left for a look")
    with open(os.path.join(tmp, "README.md"), "w", encoding="utf-8") as fh:
        fh.write(text)
    os.rename(tmp, out)
    print(json.dumps({"rows": {k: len(v) for k, v in tables.items()}, "scrub_counts": dict(counts)}, indent=1))


def write_tables(tables: Dict[str, List[dict]], out: str) -> None:
    import pyarrow as pa
    import pyarrow.parquet as pq
    for name, cols in TABLES.items():
        rows = tables[name]
        t = pa.table({k: pa.array([r.get(k) for r in rows]) for k in cols})
        for i, f in enumerate(t.schema):  # a column every row leaves null has no type: a string column
            if pa.types.is_null(f.type):
                t = t.set_column(i, f.name, pa.array([None] * len(t), pa.string()))
        pq.write_table(t, os.path.join(out, f"{name}.parquet"), compression="zstd")


# ---------------------------------------------------------------------------------------------------- README

def _f(x, d: int = 1) -> str:
    return "n/a" if x is None else f"{x:,.{d}f}"


def readme(n: Dict[str, object]) -> str:
    """The folder's README, every number from numbers()."""
    g = n.get
    name = {ARM: "`a63`: GPT-6.3 Astra, pi 1.10.0, quiet default", GS.NEW: "`s62`: GPT-6.2 Sol, QuickReview 1.6.0, quiet default",
            GS.OLD: "`final1`: GPT-6.1 Sol, the build frozen on 2026-10-04"}
    rows = "\n".join(
        f"| {name[s]} | {_f(g(f'{s}.n5.per_pr'))} | {_f(g(f'{s}.n5.precision'))} | {_f(g(f'{s}.n5.recall'))} | "
        f"{_f(g(f'{s}.n5.f1'))} | {_f(g(f'{s}.n5.recall_functional'))} | {_f(g(f'{s}.n5.recall_rule'))} | "
        f"{g(f'{s}.n5.hits')} | ${_f(g(f'{s}.usd_per_pr'), 2)} | {_f(g(f'{s}.minutes_median'))} |" for s in SETUPS)
    other = "\n".join(
        f"| {rule} | {_f(g(f'{ARM}.{key}.precision'))} | {_f(g(f'{ARM}.{key}.recall'))} | {_f(g(f'{ARM}.{key}.f1'))} |"
        for rule, key in (("the comment's file and lines within 5 of the issue's (N=5, primary)", "n5"),
                          ("the comment's file", "same_file"), ("the judge's match alone", "semantic")))
    paired = "\n".join(
        f"| `{s}` | {x} | {g(f'paired.{s}.{x}.both')} | {g(f'paired.{s}.{x}.{ARM}_only')} | {g(f'paired.{s}.{x}.other_only')} |"
        for s in SETUPS[1:] for x in ("functional", "rule"))
    return f"""# GPT-6.3 Astra on Qodo's PR-Review-Bench (50 pull requests)

One run of QuickReview with GPT-6.3 Astra as the reviewer on every tier (`a63`), on {g('prs')} of the
{g('set_prs')} pull requests of Qodo's PR-Review-Bench: every second pull request of the set `qodo-pr100`, in
the set's order, which covers all eight repositories and {g('issues')} of its issues ({g('issues.functional')}
functional, {g('issues.rule')} rule violations). The judge is the one of this dataset's other Qodo rows,
GPT-6.1 Sol at reasoning effort low, one pass. It is a first look at the model, not a full benchmark run.

## What it found

On the same {g('prs')} pull requests, under Qodo's primary location rule, with two earlier setups whose rows
this dataset already holds (`s62` in `gpt62_sol/`, `final1` as tool `quickreview-frozen` in `qodo_reviews`
and `qodo_verdicts`):

| Setup | Comments / PR | Precision | Recall | F1 | Recall, functional | Recall, rule violations | Issues found | $ / PR (list price) | Median minutes |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
{rows}

`a63` found {g(f'{ARM}.n5.hits')} of the {g('issues')} issues ({g(f'{ARM}.n5.hits_functional')} functional,
{g(f'{ARM}.n5.hits_rule')} rule violations) with {g(f'{ARM}.n5.comments')} judged comments
({g(f'{ARM}.tag.blocker', 0)} tagged blocker, {g(f'{ARM}.tag.question', 0)} question); `s62` found
{g(f'{GS.NEW}.n5.hits')} with {g(f'{GS.NEW}.n5.comments')} comments and `final1` {g(f'{GS.OLD}.n5.hits')} with
{g(f'{GS.OLD}.n5.comments')}. The three setups are within two points of each other on functional issues; the
gap to `final1` is in rule violations, which both setups with the quiet default (no nits, nothing below P2)
find far fewer of.

`a63` under each location rule:

| Location rule | Precision | Recall | F1 |
|---|---:|---:|---:|
{other}

Issues found under the primary rule by `a63` and by an earlier setup:

| Earlier setup | Issues | Both | `a63` only | Earlier setup only |
|---|---|---:|---:|---:|
{paired}

## The run

All {g(f'{ARM}.ok')} reviews finished. The run cost ${_f(g(f'{ARM}.usd_total'), 2)} at list prices
(${_f(g(f'{ARM}.usd_per_pr'), 2)} a pull request) and a review took a median
{_f(g(f'{ARM}.minutes_median'))} minutes. It ran on a ChatGPT login, so the dollars are pi's list-price
estimate of the tokens, not a bill. {g(f'{ARM}.cases_rate_limited')} reviews recorded
{g(f'{ARM}.rate_limited')} rate-limit errors between them, and {g(f'{ARM}.passes_not_run')} of the
{g(f'{ARM}.passes_planned')} planned lens passes did not run (in {g(f'{ARM}.cases_pass_not_run')} of the reviews).

## Limits

- {g('prs')} of {g('set_prs')} pull requests, one run of each setup, one judge pass: a difference of a few
  points is within what a second run or a second judge pass could move.
- Four things differ between `a63` and `s62` (the model, the QuickReview build, the pi release and the time
  a lens pass may take, 20 minutes for `a63`), and the quiet default and the runtime as well between `a63`
  and `final1`, so no number here is of the model alone.
- The judge, GPT-6.1 Sol, is of the reviewers' model family.
- `a63` ran from a build that is not a release: QuickReview's main after 1.7.1 with the pi 1.10.0 dependency
  update on top (`arms` names the commit and whether public main holds it).

## Files

| File | What a row is |
|---|---|
| `arms.parquet` | the setup: image, config, build commit, pi, engine, model and tiers, the run and its scoring |
| `cases.parquet` | one review: status, verdict, list-price cost, minutes, comments posted, lens passes planned and run, model errors |
| `qodo_reviews.parquet` | one review as the judge read it, in the columns of the dataset's `qodo_reviews` (tool `a63`, work dir `{SCORING}`) |
| `qodo_verdicts.parquet` | the judge's verdict on one issue, in the columns of the dataset's `qodo_verdicts` |

`bench/aacr/recompute/gpt63_astra.py --data <this dataset>` recomputes every number above from these tables,
`gpt62_sol/`'s and the dataset's, and checks that this README is the one they give.
"""


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = ap.add_subparsers(dest="cmd")
    b = sub.add_parser("build", help="write the folder from the run and its scoring dir")
    b.add_argument("--runs-dir", required=True)
    b.add_argument("--data", required=True, help="a built dataset: its qodo tables and gpt62_sol/ give the README's other rows")
    b.add_argument("--repo", required=True, help="a QuickReview checkout with origin/main fetched (is the build commit on it)")
    b.add_argument("--qodo-gt", required=True)
    b.add_argument("--out", required=True)
    b.add_argument("--manifest", help="also write the folder's sha256 manifest here")
    ap.add_argument("--data")
    ap.add_argument("--json")
    a = ap.parse_args()
    if a.cmd == "build":
        build(a)
        if a.manifest:
            write_manifest(os.path.dirname(os.path.abspath(a.out)), a.manifest)
        return
    if not a.data:
        ap.error("--data <hf-dataset>, or `build`")
    cs = checks(a.data)
    for c in cs:
        print(("ok   " if c["ok"] else "FAIL ") + c["check"] + ("" if c["ok"] else f"\n     got {c['got']}\n     want {c['want']}"))
    if a.json:
        with open(a.json, "w") as f:
            json.dump({"checks": cs, "numbers": numbers(a.data)}, f, indent=1, default=str)
    sys.exit(0 if all(c["ok"] for c in cs) else 1)


if __name__ == "__main__":
    main()
