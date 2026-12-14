// The dataset's GPT-6.3 Astra run (`gpt63_astra/`): the export copies the folder only when it is the
// committed manifest's and keeps the run's scorings out of the dataset's own Qodo tables, validation.json
// checks it (its rows against each other and Qodo's issues, its README, every number the README prints,
// recounted on the run's pull requests alone for the run and for the two earlier setups the dataset
// already holds), the claims verifier reads those numbers by name, and the card links the folder. Runs for
// real under python3, standard library only, on a small run of .jsonl tables: a set of four pull requests,
// of which the run reviewed every second one.

import { afterAll, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const AACR = join(ROOT, "bench", "aacr");
const RECOMPUTE = join(AACR, "recompute");
const tmp = mkdtempSync(join(tmpdir(), "hf-gpt63-astra-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

const SCRUB_ENV = {
  QCR_SCRUB_HOME: "/home/alice",
  QCR_SCRUB_RUNS_DIR: "/home/alice/projects/qcr-bench-runs",
  QCR_SCRUB_OWNER: "Jordan",
  QCR_SCRUB_BOT: "acme-review,acme-review-2",
  QCR_SCRUB_OLD_NAME: "acme-reviewd",
  QCR_SCRUB_PRIVATE_REPO: "widgetco-app",
};

function py(code: string, ...args: string[]): unknown {
  const p = spawnSync(
    "python3",
    [
      "-c",
      `import sys, json, types, collections; sys.path.insert(0, ${JSON.stringify(RECOMPUTE)}); sys.path.insert(0, ${JSON.stringify(AACR)})\n${code}`,
      ...args,
    ],
    { encoding: "utf8", env: { ...process.env, ...SCRUB_ENV } },
  );
  if (p.status !== 0) throw new Error(p.stderr);
  return JSON.parse(p.stdout);
}

type Row = Record<string, unknown>;
type Tables = Record<string, Row[]>;

function jsonl(dir: string, name: string, rows: Row[]): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${name}.jsonl`), rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
}

const JUDGE = "gpt-6.1-sol";
const RUN = "a63-qodo-pr100";
const SCORING = `${RUN}.qodo-first50`;
const WORK = { a63: SCORING, s62: "s62-qodo-pr100", final1: "final1-qodo-pr100" } as const;
const TOOL = { a63: "a63", s62: "s62", final1: "quickreview-frozen" } as const;
type Setup = keyof typeof WORK;
const url = (n: number) => `https://github.com/acme/widgets/pull/${n}`;

// Qodo's set: four pull requests; the run reviewed the first and the third
const ISSUES: [number, string, number, number, boolean][] = [
  [1, "a.py", 10, 12, true],
  [1, "a.py", 50, 50, false],
  [2, "b.py", 1, 1, true],
  [3, "c.py", 5, 5, true],
  [3, "c.py", 100, 100, true],
  [3, "d.py", 7, 7, false],
  [4, "e.py", 1, 1, false],
];

type Comment = [path: string, line: number, body: string];
/** A review: its comments, its cost and minutes, and per issue of the PR the matched comment (or null). */
type Review = {
  pr: number;
  comments: Comment[];
  usd: number;
  min: number;
  match: (number | null)[];
};

const REVIEWS: Record<Setup, Review[]> = {
  a63: [
    {
      pr: 1,
      comments: [
        ["a.py", 11, "[blocker] off by one"],
        ["a.py", 200, "[question] is this used?"],
      ],
      usd: 4,
      min: 5,
      match: [0, null],
    },
    {
      pr: 3,
      comments: [
        ["c.py", 5, "[blocker] null deref"],
        ["d.py", 90, "[blocker] wrong rule"], // the issue's file, far from its line
        ["c.py", 300, "[question] why?"],
      ],
      usd: 6,
      min: 7,
      match: [0, null, 1],
    },
  ],
  // the earlier setups reviewed the whole set: their rows on the other two PRs must not count
  s62: [
    { pr: 1, comments: [["a.py", 50, "[blocker] rule"]], usd: 2, min: 10, match: [null, 0] },
    { pr: 2, comments: [["b.py", 1, "[blocker] x"]], usd: 100, min: 100, match: [0] },
    {
      pr: 3,
      comments: [
        ["c.py", 5, "[blocker] y"],
        ["c.py", 100, "[blocker] z"],
      ],
      usd: 4,
      min: 20,
      match: [0, 1, null],
    },
    { pr: 4, comments: [], usd: 100, min: 100, match: [null] },
  ],
  final1: [
    { pr: 1, comments: [["a.py", 10, "[nit] a"]], usd: 1, min: 30, match: [0, null] },
    { pr: 2, comments: [], usd: 50, min: 50, match: [null] },
    { pr: 3, comments: [["d.py", 7, "[nit] b"]], usd: 3, min: 40, match: [null, null, 0] },
    { pr: 4, comments: [], usd: 50, min: 50, match: [null] },
  ],
};

function qodoRows(s: Setup): { reviews: Row[]; verdicts: Row[] } {
  const reviews: Row[] = [];
  const verdicts: Row[] = [];
  for (const r of REVIEWS[s]) {
    const key = { tool: TOOL[s], pr_url: url(r.pr), work_dir: WORK[s], judge: JUDGE };
    reviews.push({
      ...key,
      vendor_link_only: false,
      source_url: null,
      comments: r.comments.map(([path, line, body], index) => ({
        index,
        path,
        start: line,
        end: line,
        body,
      })),
      n_comments: r.comments.length,
      cost_usd: r.usd,
      minutes: r.min,
      run_family: null,
    });
    const issues = ISSUES.filter(([pr]) => pr === r.pr);
    r.match.forEach((c, i) => {
      const [, file, start, end] = issues[i]!;
      const cm = c === null ? null : r.comments[c]!;
      const same = cm !== null && cm[0] === file;
      verdicts.push({
        ...key,
        issue_index: i,
        matched: c !== null,
        comment_index: c,
        located_n5: same && cm[1] >= start - 5 && cm[1] <= end + 5,
        located_same_file: same,
        why: c === null ? null : "same defect",
        run_family: null,
      });
    });
  }
  return { reviews, verdicts };
}

function base(): Tables {
  const a = qodoRows("a63");
  const s = qodoRows("s62");
  const f = qodoRows("final1");
  const nulls = (keys: string[]) => Object.fromEntries(keys.map((k) => [k, null]));
  return {
    "data/qodo_prs": [1, 2, 3, 4].map((n) => ({ pr_url: url(n) })),
    "data/qodo_issues": ISSUES.map(([pr, file_path, start_line, end_line, functional], k) => ({
      pr_url: url(pr),
      issue_index: ISSUES.slice(0, k).filter(([p]) => p === pr).length,
      file_path,
      start_line,
      end_line,
      rule_name: functional ? null : "R1",
      functional,
    })),
    "data/qodo_reviews": f.reviews,
    "data/qodo_verdicts": f.verdicts,
    "gpt62_sol/qodo_reviews": s.reviews,
    "gpt62_sol/qodo_verdicts": s.verdicts,
    "gpt63_astra/qodo_reviews": a.reviews,
    "gpt63_astra/qodo_verdicts": a.verdicts,
    "gpt63_astra/arms": [
      {
        arm_id: "a63",
        run: RUN,
        set: "qodo-pr100",
        qodo_scoring: SCORING,
        prs: 2,
        pi: "1.10.0",
        reviewer_model: "openai-codex/gpt-6.3-astra",
        judge: `${JUDGE} at reasoning effort low`,
        ...nulls([
          "display_name",
          "image",
          "image_id",
          "config",
          "profile",
          "qcr_commit",
          "qcr_commit_on_public_main",
          "qcr_commit_match",
          "qcr_commit_dirty",
          "engine",
          "tiers",
          "started_at",
          "finished_at",
          "note",
        ]),
      },
    ],
    "gpt63_astra/cases": REVIEWS.a63.map((r, k) => ({
      arm_id: "a63",
      instance_id: `acme__widgets@${r.pr}`,
      set: "qodo-pr100",
      run: RUN,
      pr_url: url(r.pr),
      status: "ok",
      verdict: "REQUEST_CHANGES",
      usd: r.usd,
      minutes: r.min,
      n_posted: r.comments.length,
      planned_passes: 10 + 2 * k,
      executed_passes: 10 + k, // the second review lost one pass
      model_errors: { rate_limited: 3 * k, overloaded: 0, usage_limit: 0, other: 0 },
      judged: true,
    })),
  };
}

// what the fixture's numbers are, as the README prints them (the run's two PRs: five issues, three functional)
const WANT = {
  prs: 2,
  set_prs: 4,
  issues: 5,
  "issues.functional": 3,
  "issues.rule": 2,
  "a63.n5.comments": 5,
  "a63.n5.per_pr": 2.5,
  "a63.n5.precision": 40.0,
  "a63.n5.recall": 40.0,
  "a63.n5.f1": 40.0,
  "a63.n5.recall_functional": 66.7,
  "a63.n5.recall_rule": 0.0,
  "a63.n5.hits": 2,
  "a63.same_file.recall": 60.0,
  "a63.semantic.f1": 60.0,
  "s62.n5.comments": 3,
  "s62.n5.precision": 100.0,
  "s62.n5.recall": 60.0,
  "s62.n5.f1": 75.0,
  "s62.n5.recall_rule": 50.0,
  "final1.n5.comments": 2,
  "final1.n5.recall": 40.0,
  "final1.n5.f1": 57.1,
  "final1.n5.recall_functional": 33.3,
  "a63.usd_total": 10.0,
  "a63.usd_per_pr": 5.0,
  "a63.minutes_median": 6.0,
  "s62.usd_per_pr": 3.0,
  "s62.minutes_median": 15.0,
  "final1.usd_per_pr": 2.0,
  "final1.minutes_median": 35.0,
  "a63.tag.blocker": 3,
  "a63.tag.question": 2,
  "a63.prs_without": 0,
  "a63.ok": 2,
  "a63.rate_limited": 3,
  "a63.cases_rate_limited": 1,
  "a63.passes_planned": 22,
  "a63.passes_not_run": 1,
  "a63.cases_pass_not_run": 1,
  "paired.s62.functional.both": 1,
  "paired.s62.functional.a63_only": 1,
  "paired.s62.functional.other_only": 1,
  "paired.s62.rule.other_only": 1,
  "paired.final1.functional.a63_only": 1,
  "paired.final1.rule.other_only": 1,
};

let made = 0;
/** A dataset root of the tables, the folder's README as its tables give it, and its manifest beside it. */
function dataset(change?: (t: Tables) => void, after?: (folder: string) => void): string {
  const root = join(tmp, `ds-${made++}`);
  const t = base();
  change?.(t);
  for (const [name, rows] of Object.entries(t))
    jsonl(join(root, dirname(name)), name.split("/")[1]!, rows);
  const folder = join(root, "gpt63_astra");
  py(
    `import gpt63_astra as G\nopen(sys.argv[1] + "/gpt63_astra/README.md", "w").write(G.readme(G.numbers(sys.argv[1])))\nprint("null")`,
    root,
  );
  const lines = readdirSync(folder)
    .sort()
    .map((f) => {
      const p = join(folder, f);
      return `${createHash("sha256").update(readFileSync(p)).digest("hex")}  ${relative(root, p)}`;
    });
  writeFileSync(join(root, "manifest.sha256"), lines.join("\n") + "\n");
  after?.(folder);
  return root;
}

type Check = { check: string; ok: boolean; got: unknown };
const ORDER = ["manifest", "columns", "whole", "readme", "numbers"] as const;
/** The folder's five checks by what each guards, against the fixture's numbers. */
function checks(root: string, want: Row = WANT): Record<(typeof ORDER)[number], Check> {
  const cs = py(
    `import gpt63_astra as G\nprint(json.dumps(G.checks(sys.argv[1], sys.argv[1] + "/manifest.sha256", json.loads(sys.argv[2])), default=str))`,
    root,
    JSON.stringify(want),
  ) as Check[];
  expect(cs).toHaveLength(ORDER.length);
  return Object.fromEntries(ORDER.map((k, i) => [k, cs[i]!])) as Record<
    (typeof ORDER)[number],
    Check
  >;
}
const failed = (root: string) =>
  Object.entries(checks(root))
    .filter(([, c]) => !c.ok)
    .map(([k]) => k);

describe("gpt63_astra: validation.json's checks", () => {
  // MUTATION: in gpt63_astra.numbers_of, drop `if r["pr_url"] in prs` from the reviews (count the earlier
  // setups' whole set) — this fails
  it("passes all five on a whole folder, recounting every setup on the run's pull requests alone", () => {
    expect(failed(dataset())).toEqual([]);
  });

  // MUTATION: in gpt63_astra.checks, compare the numbers with themselves (want = got) — this fails
  it("fails a printed number the tables do not give", () => {
    const root = dataset();
    const cs = checks(root, { ...WANT, "a63.n5.f1": 41.0 });
    expect(cs.numbers.ok).toBe(false);
    expect((cs.numbers.got as Row)["a63.n5.f1"]).toBe(40.0);
    expect(cs.readme.ok).toBe(true);
  });

  // MUTATION: in gpt63_astra.checks, return after the manifest check when the folder is missing — this fails
  it("fails every check when the folder is not in the dataset (fails closed)", () => {
    const gone = dataset(undefined, (g) => rmSync(g, { recursive: true }));
    expect(failed(gone)).toEqual([...ORDER]);
  });

  // MUTATION: in gpt63_astra.manifest_problems, return no "differs" list — this fails
  it("fails a file that is not the manifest's, and a README its tables do not give", () => {
    const edited = dataset(undefined, (g) => appendFileSync(join(g, "README.md"), "more\n"));
    expect(failed(edited)).toEqual(["manifest", "readme"]);
    const extra = dataset(undefined, (g) => writeFileSync(join(g, "notes.md"), "x\n"));
    expect(failed(extra)).toEqual(["manifest"]);
  });

  it("fails a table carrying a column it does not list", () => {
    const root = dataset((t) => (t["gpt63_astra/cases"]![0]!.extra = 1));
    expect(failed(root)).toEqual(["columns"]);
  });

  // MUTATION: in gpt63_astra.whole_problems, drop any one of its seven tests — this fails
  it("fails rows that do not fit each other or the dataset's, each way they can", () => {
    const whole = (change: (t: Tables) => void): string[] => {
      const c = checks(dataset(change)).whole;
      expect(c.ok).toBe(false);
      return Object.keys(c.got as Row).map((k) => k.split(":")[0]!);
    };
    const A = "gpt63_astra/";
    // a row of another tool
    expect(whole((t) => (t[A + "qodo_verdicts"]![0]!.tool = "quickreview"))).toContain(
      "qodo_verdicts",
    );
    // not the set's every-second half: a review of the second pull request too
    expect(
      whole((t) => t[A + "qodo_reviews"]!.push({ ...t[A + "qodo_reviews"]![0]!, pr_url: url(2) })),
    ).toContain("qodo_reviews");
    // a pull request an earlier setup has no review of
    expect(
      whole((t) => (t["gpt62_sol/qodo_reviews"] = t["gpt62_sol/qodo_reviews"]!.slice(1))),
    ).toEqual(["qodo_reviews"]);
    // an issue without its verdict
    expect(whole((t) => t[A + "qodo_verdicts"]!.pop())).toEqual(["qodo_verdicts"]);
    // a match on a comment the review does not have, and a location flag the comment does not give
    expect(whole((t) => (t[A + "qodo_verdicts"]![0]!.comment_index = 9))).toEqual([
      "qodo_verdicts",
    ]);
    expect(whole((t) => (t[A + "qodo_verdicts"]![4]!.located_n5 = true))).toEqual([
      "qodo_verdicts",
    ]);
    // a case whose cost is not its review's, and a setup row of another pi
    expect(whole((t) => (t[A + "cases"]![0]!.usd = 99))).toEqual(["cases"]);
    expect(whole((t) => (t[A + "arms"]![0]!.pi = "1.7.0"))).toEqual(["arms"]);
  });

  it("RESULT holds the published run's numbers", () => {
    const r = py("import gpt63_astra as G\nprint(json.dumps(G.RESULT))") as Record<string, number>;
    expect([r.prs, r.set_prs, r.issues]).toEqual([50, 100, 292]);
    expect([r["a63.n5.precision"], r["a63.n5.recall"], r["a63.n5.f1"]]).toEqual([33.0, 35.3, 34.1]);
    expect([r["s62.n5.f1"], r["final1.n5.f1"]]).toEqual([30.3, 39.7]);
    expect([r["a63.usd_per_pr"], r["a63.minutes_median"]]).toEqual([8.19, 6.8]);
  });

  it("the committed manifest is the release folder's: its README and the four tables", () => {
    const got = py(
      "import gpt63_astra as G\nprint(json.dumps([sorted(G.read_manifest()), list(G.TABLES)]))",
    ) as [string[], string[]];
    expect(got[0]).toEqual(
      ["gpt63_astra/README.md", ...got[1].map((t) => `gpt63_astra/${t}.parquet`)].sort(),
    );
  });
});

describe("gpt63_astra: the claims verifier", () => {
  // MUTATION: in claim_metrics.Gpt63Astra, return None for a name numbers() does not give — this fails
  // MUTATION: in claim_metrics.Gpt63Astra, compute numbers() without the isdir tests — this fails
  it("gives the run's numbers by name, and refuses an unknown name or a missing folder", () => {
    const got = py(
      `import claim_metrics as M
out = []
for root in sys.argv[1:]:
    p = M.PROVIDERS["gpt63_astra"](M.Tables(root + "/data"))
    r = {}
    for k in ("a63.n5.hits", "s62.n5.hits", "nope"):
        try:
            r[k] = p.value(k)
        except M.KeyError_ as e:
            r[k] = "KeyError: " + str(e)
    out.append(r)
print(json.dumps(out))`,
      dataset(),
      dataset(undefined, (g) => rmSync(g, { recursive: true })),
      dataset(undefined, (g) => rmSync(join(dirname(g), "gpt62_sol"), { recursive: true })),
    ) as Row[];
    expect(got[0]).toEqual({
      "a63.n5.hits": 2,
      "s62.n5.hits": 3,
      nope: "KeyError: unknown gpt63_astra number 'nope'",
    });
    expect(got[1]!["a63.n5.hits"]).toBe("KeyError: no gpt63_astra/ beside the tables");
    expect(got[2]!["a63.n5.hits"]).toBe("KeyError: no gpt62_sol/ beside the tables");
  });

  // MUTATION: in verify_claims.discover, never set found["gpt63_astra"] — this fails
  it("finds the folder beside the tables, and lints a manifest whose check needs it", () => {
    const root = dataset();
    jsonl(join(root, "data"), "prs", [{ instance_id: "p1" }]); // what marks a dir as the dataset's tables
    expect(
      py(
        `import verify_claims as V\nprint(json.dumps(V.discover([sys.argv[1]])["gpt63_astra"]))`,
        root,
      ),
    ).toBe(join(root, "gpt63_astra"));
    const lint = spawnSync("python3", ["-I", join(AACR, "verify_claims.py"), "--lint"], {
      encoding: "utf8",
    });
    expect(lint.stderr).not.toMatch(/is not a part of the release/);
    expect(lint.stdout).toMatch(
      /bench\/aacr\/hf\/card.md: \d+ number tokens, \d+ claims, \d+ not-claims, 0 unaccounted/,
    );
    expect(lint.status).toBe(0);
  });
});

describe("gpt63_astra: the export and the card", () => {
  // MUTATION: in hf_export.refuse_gpt63_astra, return before the manifest check — this fails
  it("copies the folder only when every file is the manifest's", () => {
    const copy = (root: string, out: string) =>
      py(
        `import hf_export as h
try:
    h.copy_gpt63_astra(sys.argv[1], sys.argv[2], sys.argv[3]); print(json.dumps("copied"))
except SystemExit as e:
    print(json.dumps(str(e)))`,
        join(root, "gpt63_astra"),
        out,
        join(root, "manifest.sha256"),
      ) as string;
    const out = join(tmp, "copy-out");
    mkdirSync(out, { recursive: true });
    const extra = dataset(undefined, (g) => writeFileSync(join(g, "notes.md"), "x\n"));
    expect(copy(extra, out)).toMatch(
      /not the committed manifest's .*extra \['gpt63_astra\/notes.md'\]/,
    );
    expect(existsSync(join(out, "gpt63_astra"))).toBe(false);
    expect(copy(dataset(), out)).toBe("copied");
  });

  // MUTATION: in hf_export.build_qodo, drop the GA.RUN skip — this fails
  // MUTATION: in hf_export.astra_run_checks, count no row (got = 0) — this fails
  // MUTATION: in hf_export.validate_release, drop `checks += astra_run_checks(t)` — this fails
  it("keeps the run's scorings out of the dataset's own Qodo tables, and its checks fail them there", () => {
    const runs = join(tmp, "runs");
    mkdirSync(runs, { recursive: true });
    const got = py(
      `import hf_export as h, hashlib
runs = sys.argv[1]
qset = json.load(open(h.HERE + "/sets/qodo-pr100.json"))["cases"]
gt = runs + "/gt.jsonl"
open(gt, "w").write("".join(json.dumps({"pr_url_to_review": c["pr_url"], "issues": []}) + "\\n" for c in qset))
h.QODO_GT_SHA256 = hashlib.sha256(open(gt, "rb").read()).hexdigest()
open(runs + "/tools.json", "w").write("[]")
x = h.Exporter(types.SimpleNamespace(runs_dir=runs, qodo_gt=gt, qodo_tools=runs + "/tools.json"))
x.all_runs = lambda: ["${RUN}.qodo-first50", "${RUN}.qodo-interim32", "other-qodo-pr100.qodo"]
seen = []
x._qodo_dir = lambda qdir, wd, *a, **k: seen.append(wd)
x.build_qodo()
bad = {"qodo_reviews": [{"work_dir": "${SCORING}"}], "qodo_verdicts": [{"work_dir": "other-qodo-pr100"}]}
src = open(h.__file__).read()
body = src[src.index("def validate_release("):src.index("\\ndef ", src.index("def validate_release(") + 1)]
print(json.dumps([[w for w in seen if "a63" in w or "other" in w], [c["ok"] for c in h.astra_run_checks({})],
                  [c["got"] for c in h.astra_run_checks(bad)], "astra_run_checks(t)" in body]))`,
      runs,
    );
    expect(got).toEqual([["other-qodo-pr100"], [true, true], [1, 0], true]);
  });

  it("a gpt63_astra key links no arm and no run, whatever its name", () => {
    const got = py(
      `import hf_export as h
claims = [{"group": "g", "q": "gpt63_astra:prs"}]
print(json.dumps([{k: sorted(v) for k, v in d.items()} for d in h.claim_links(claims, [{"arm_id": "prs", "runs": ["prs"]}], [{"unit": "prs"}], set(), {})]))`,
    );
    expect(got).toEqual([{}, {}]);
  });

  // MUTATION: in hf_export.card_values, render GPT63_ASTRA_MD from nothing (gpt63_astra_link([], url)) — this fails
  it("links the folder where the card lists the dataset's parts and in its own section, and lists its tables", () => {
    const card = py(
      `import hf_export as h, gpt63_astra as G
a = types.SimpleNamespace(repo_id="acme/bench")
v = lambda ga: h.fill_card(open(sys.argv[2]).read(), h.card_values(a, {n: 1 for n in h.CONFIGS}, [{"ok": True}],
                                                                   collections.Counter(), [], None, None, None, None, ga))
print(json.dumps([v(G.file_rows(sys.argv[1])), v([])]))`,
      dataset(),
      join(AACR, "hf", "card.md"),
    ) as [string, string];
    const link =
      "[`gpt63_astra/`](https://huggingface.co/datasets/acme/bench/tree/main/gpt63_astra)";
    expect(card[0]).toContain(`("GPT-6.2 Sol comparison"), and ${link} holds a first run`);
    expect(card[0]).toContain(`## GPT-6.3 Astra on Qodo\n\n${link} holds one run of QuickReview`);
    expect(card[0]).toContain("| File | Rows |\n|---|---:|\n| `gpt63_astra/arms.jsonl` | 1 |");
    expect(card[0]).toContain("| `gpt63_astra/qodo_verdicts.jsonl` | 5 |");
    expect(card[1]).toContain("and `<gpt63_astra/ not in this build>` holds a first run");
    expect(card[1]).not.toContain("tree/main/gpt63_astra");
  });
});
