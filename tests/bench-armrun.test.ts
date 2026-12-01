// What the third-party arms' runs share (src/bench/armrun.ts): a run dir set
// up for a new configuration — its cases, their judge inputs and the run's
// metrics — the run record's lifecycle, and the report's warnings. Temp dirs
// only; the bench CLI's usage text, its flag checks and its defect scoring
// are read off the compiled entrypoint.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { safeId, type BenchCase } from "../src/bench/aacr.js";
import { caseWarningsSection, prepareArmCases, runLifecycle } from "../src/bench/armrun.js";
import { parseOnly, positiveIntFlag } from "../src/bench/cliflags.js";
import { parseDefectSet } from "../src/bench/defects.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const A = { instance_id: "o__r@aaaaaaa" } as BenchCase;
const B = { instance_id: "o__r@bbbbbbb" } as BenchCase;

let out: string;
beforeEach(() => {
  out = mkdtempSync(join(tmpdir(), "bench-armrun-"));
});
afterEach(() => rmSync(out, { recursive: true, force: true }));

/** A case reviewed under `model`, with its result and judge inputs, in an
 * evaluated run (a metrics file beside the results). */
function seed(c: BenchCase, model: string): void {
  const caseDir = join(out, "cases", c.instance_id);
  mkdirSync(caseDir, { recursive: true });
  mkdirSync(join(out, "results", "all"), { recursive: true });
  writeFileSync(join(caseDir, "case-summary.json"), JSON.stringify({ fingerprint: { model } }));
  writeFileSync(join(caseDir, "review.md"), "body\n");
  writeFileSync(join(caseDir, "comments.json"), "[]\n");
  writeFileSync(join(out, "results", "all", `${c.instance_id}.json`), "{}");
  writeFileSync(join(out, "results", "all", "metrics_ocr_round_1.json"), "{}");
}

const has = (...p: string[]): boolean => existsSync(join(out, ...p));
const readSummary = (dir: string, c: BenchCase): { fingerprint: unknown } | null => {
  const p = join(dir, "cases", c.instance_id, "case-summary.json");
  return existsSync(p) ? (JSON.parse(readFileSync(p, "utf8")) as { fingerprint: unknown }) : null;
};

function prep(resume: boolean, model: string, log: string[] = []) {
  return prepareArmCases({
    outDir: out,
    cases: [A, B],
    resume,
    fingerprint: { model },
    readSummary,
    log: (l) => log.push(l),
    arm: "x",
    differs: "another model",
  });
}

describe("a run dir set up for a new configuration", () => {
  it.each(["missing", "unparseable"])(
    "a matching summary cannot retain a %s result on resume",
    (state) => {
      seed(A, "m");
      seed(B, "m");
      const result = join(out, "results/all", `${A.instance_id}.json`);
      if (state === "missing") rmSync(result);
      else writeFileSync(result, "{");
      const prepared = prep(true, "m");
      expect(prepared.dropped).toContain(A.instance_id);
      expect(has("cases", A.instance_id, "case-summary.json")).toBe(false);
      expect(has("cases", B.instance_id, "case-summary.json")).toBe(true);
      expect(has("results", "all", "metrics_ocr_round_1.json")).toBe(false);
    },
  );
  it("a fresh run drops every case, its judge inputs and the run's metrics", () => {
    seed(A, "m");
    seed(B, "m");
    prep(false, "m");
    for (const c of [A, B]) {
      expect(has("cases", c.instance_id, "case-summary.json")).toBe(false);
      expect(has("cases", c.instance_id, "review.md")).toBe(false);
      expect(has("cases", c.instance_id, "comments.json")).toBe(false);
      expect(has("results", "all", `${c.instance_id}.json`)).toBe(false);
    }
    expect(has("results", "all", "metrics_ocr_round_1.json")).toBe(false);
  });

  it("a resume drops only the cases another configuration reviewed — and the metrics that scored them", () => {
    seed(A, "old");
    seed(B, "new");
    const log: string[] = [];
    const p = prep(true, "new", log);
    expect(p.dropped).toEqual([A.instance_id]);
    expect(has("cases", A.instance_id, "case-summary.json")).toBe(false);
    expect(has("cases", A.instance_id, "comments.json")).toBe(false);
    expect(has("results", "all", `${A.instance_id}.json`)).toBe(false);
    expect(has("cases", B.instance_id, "case-summary.json")).toBe(true);
    expect(has("results", "all", `${B.instance_id}.json`)).toBe(true);
    expect(has("results", "all", "metrics_ocr_round_1.json")).toBe(false);
    expect(log.join("\n")).toContain(`x: ${A.instance_id} was reviewed by another model`);
  });

  it("a resume drops what an interrupted review left without a summary — and the metrics", () => {
    // A died after writing its result, before its case summary.
    seed(A, "old");
    rmSync(join(out, "cases", A.instance_id, "case-summary.json"));
    seed(B, "new");
    const log: string[] = [];
    const p = prep(true, "new", log);
    expect(p.dropped).toEqual([]);
    expect(has("results", "all", `${A.instance_id}.json`)).toBe(false);
    expect(has("cases", A.instance_id, "review.md")).toBe(false);
    expect(has("cases", A.instance_id, "comments.json")).toBe(false);
    expect(has("results", "all", `${B.instance_id}.json`)).toBe(true);
    expect(has("results", "all", "metrics_ocr_round_1.json")).toBe(false);
    expect(log.join("\n")).toContain(`x: ${A.instance_id} left a result without a case summary`);
  });

  it("a resume with nothing left by a summary-less case keeps the metrics", () => {
    seed(B, "m");
    const p = prep(true, "m");
    expect(p.dropped).toEqual([]);
    expect(has("results", "all", "metrics_ocr_round_1.json")).toBe(true);
  });

  it("an unreadable summary is no proof of the fingerprint: its case is dropped, never a throw", () => {
    seed(A, "new");
    seed(B, "new");
    writeFileSync(join(out, "cases", B.instance_id, "case-summary.json"), "{");
    const p = prep(true, "new");
    expect(p.dropped).toEqual([B.instance_id]);
    expect(has("results", "all", `${B.instance_id}.json`)).toBe(false);
    expect(has("cases", B.instance_id, "case-summary.json")).toBe(false);
    expect(has("results", "all", `${A.instance_id}.json`)).toBe(true);
    expect(has("results", "all", "metrics_ocr_round_1.json")).toBe(false);
  });

  it("a resume that keeps every case keeps the metrics until a case is reviewed again", () => {
    seed(A, "m");
    seed(B, "m");
    const log: string[] = [];
    const p = prep(true, "m", log);
    expect(p.dropped).toEqual([]);
    expect(has("results", "all", "metrics_ocr_round_1.json")).toBe(true);
    // A case reviewed again rewrites its result: the scores go, once.
    p.beforeReview();
    expect(has("results", "all", "metrics_ocr_round_1.json")).toBe(false);
    writeFileSync(join(out, "results", "all", "metrics_ocr_round_2.json"), "{}");
    p.beforeReview();
    expect(has("results", "all", "metrics_ocr_round_2.json")).toBe(true);
    expect(log.filter((l) => l.includes("metrics file(s)"))).toHaveLength(1);
  });
});

describe("the run record's lifecycle", () => {
  it("a resume keeps the start and appends itself; a fresh run starts over", () => {
    const previous = { started_at: "2026-01-01T00:00:00.000Z", resumes: [{ at: "x" }] };
    const r = runLifecycle(true, previous, { model: "m" });
    expect(r.started_at).toBe("2026-01-01T00:00:00.000Z");
    expect(r.resumes).toHaveLength(2);
    expect(r.resumes[1]).toMatchObject({ fingerprint: { model: "m" } });
    const f = runLifecycle(false, previous, { model: "m" });
    expect(f.started_at).not.toBe("2026-01-01T00:00:00.000Z");
    expect(f.resumes).toEqual([]);
    expect(runLifecycle(true, null, {}).resumes).toEqual([]);
  });
});

describe("the report's warnings section", () => {
  it("lists errors, warnings and a failed merge-base check; nothing when all is well", () => {
    expect(
      caseWarningsSection([{ instance_id: "a", status: "ok", merge_base_ok: true, warnings: [] }]),
    ).toEqual([]);
    const L = caseWarningsSection([
      { instance_id: "a", status: "ok", merge_base_ok: false, warnings: ["w1"] },
      { instance_id: "b", status: "failed", merge_base_ok: false, error: "e\nx", warnings: [] },
    ]);
    expect(L).toContain("## Warnings (case errors)");
    expect(L).toContain("- `a`: merge-base check failed — see case-summary.json");
    expect(L).toContain("- `a`: w1");
    expect(L).toContain("- `b`: e x");
    expect(L.some((l) => l.startsWith("- `b`: merge-base"))).toBe(false);
  });
});

describe("the bench CLI on a harvested upstream run", () => {
  // MUTATION: call assertArm(outDir, "qcr") without { rewrites: true } in cli.ts `results` — this fails
  it("`results` refuses to rebuild its result files", () => {
    const cli = join(ROOT, "dist", "src", "bench", "cli.js");
    if (!existsSync(cli)) throw new Error("dist/src/bench/cli.js is missing — run `npm run build`");
    const id = "comfyanonymous__ComfyUI@0bb6023";
    writeFileSync(
      join(out, "run.json"),
      JSON.stringify({ reviewer: null, kind: "harvested-upstream-reviews" }),
    );
    mkdirSync(join(out, "results", "all"), { recursive: true });
    const harvested = JSON.stringify({ review: { comments: [{ path: "a.py", content: "x" }] } });
    writeFileSync(join(out, "results", "all", `${id}.json`), harvested);
    const r = spawnSync(
      process.execPath,
      [cli, "results", "--set", join(ROOT, "bench", "aacr", "sets", "smoke10.json"), "--out", out],
      { encoding: "utf8", env: { PATH: process.env.PATH ?? "/usr/bin:/bin" } },
    );
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain("harvested upstream-review run");
    expect(readFileSync(join(out, "results", "all", `${id}.json`), "utf8")).toBe(harvested);
  });
});

describe("the bench CLI's usage", () => {
  it("lists every command its header documents, not a fixed number of lines", () => {
    const cli = join(ROOT, "dist", "src", "bench", "cli.js");
    if (!existsSync(cli)) throw new Error("dist/src/bench/cli.js is missing — run `npm run build`");
    const r = spawnSync(process.execPath, [cli, "no-such-command"], {
      encoding: "utf8",
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
    });
    expect(r.status).toBe(2);
    for (const cmd of [
      "ocr-review",
      "codex-review",
      "claude-rebuild",
      "pireview-review",
      "pragent-review",
      "defect-judge",
      "defect-report",
    ])
      expect(r.stderr, cmd).toContain(cmd);
    expect(r.stderr).not.toContain("import ");
  });
});

describe("the bench CLI's flags", () => {
  it("--only names each id once, in order, and a flag that names none is refused", () => {
    expect(parseOnly(false, undefined)).toBeUndefined();
    expect(parseOnly(true, " a , b,a,, c ")).toEqual(["a", "b", "c"]);
    for (const raw of [undefined, "", ",", " , "])
      expect(() => parseOnly(true, raw), String(raw)).toThrow(/--only names no case/);
  });

  it("a count flag is its default when absent and refused unless a whole number of at least 1", () => {
    expect(positiveIntFlag("--concurrency", undefined, 3)).toBe(3);
    expect(positiveIntFlag("--concurrency", "4", 1)).toBe(4);
    for (const raw of ["abc", "", " ", "0", "-2", "1.5", "NaN"])
      expect(() => positiveIntFlag("--concurrency", raw, 1), raw).toThrow(
        /--concurrency must be a positive integer/,
      );
  });
});

describe("the bench CLI on a run dir", () => {
  const cli = join(ROOT, "dist", "src", "bench", "cli.js");
  const SET = join(ROOT, "bench", "aacr", "sets", "smoke10.json");
  const DEFECTS = join(ROOT, "bench", "aacr", "defects", "smoke10.json");
  const defectSet = parseDefectSet(JSON.parse(readFileSync(DEFECTS, "utf8")));
  const [X, Y, Z] = Object.keys(defectSet.cases) as [string, string, string];
  const runCli = (args: string[], env: NodeJS.ProcessEnv = {}): ReturnType<typeof spawnSync> => {
    if (!existsSync(cli)) throw new Error("dist/src/bench/cli.js is missing — run `npm run build`");
    return spawnSync(process.execPath, [cli, ...args], {
      encoding: "utf8",
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: out, ...env },
    });
  };
  const summary = (id: string, s: Record<string, unknown>): void => {
    mkdirSync(join(out, "cases", safeId(id)), { recursive: true });
    writeFileSync(join(out, "cases", safeId(id), "case-summary.json"), JSON.stringify(s));
  };

  it("a fresh review refuses an --only that names no case or a count that is no number, before it clears anything", () => {
    const c = { instance_id: X } as BenchCase;
    seed(c, "m");
    for (const [flags, error] of [
      [["--only", ","], /--only names no case/],
      [["--only", ""], /--only names no case/],
      [["--only", X, "--concurrency", "abc"], /--concurrency must be a positive integer/],
    ] as const) {
      const r = runCli(["review", "--set", SET, "--out", out, ...flags]);
      expect(r.status, String(r.stderr)).toBe(2);
      expect(String(r.stderr)).toMatch(error);
      expect(has("results", "all", `${X}.json`)).toBe(true);
      expect(has("cases", X, "comments.json")).toBe(true);
    }
  });

  it("a label-only defect report names the judge its rounds name, counts a repeated id once, and times only the cases that recorded a duration", () => {
    const judge = "anthropic/claude-judge-test";
    mkdirSync(join(out, "judge", "L"), { recursive: true });
    for (const id of [X, Y])
      writeFileSync(
        join(out, "judge", "L", `${safeId(id)}.r1.json`),
        JSON.stringify({
          instance_id: safeId(id),
          round: 1,
          defect_set_version: defectSet.version,
          model: judge,
          defects: [],
          comments: [],
        }),
      );
    summary(X, { duration_seconds: 60 });
    summary(Y, { duration_seconds: 180 });
    summary(Z, {});
    const r = runCli([
      "defect-report",
      "--set",
      SET,
      "--defects",
      DEFECTS,
      "--out",
      out,
      "--label",
      "L",
      "--only",
      `${X},${X},${Y},${Z}`,
    ]);
    expect(r.status, String(r.stderr)).not.toBe(2);
    const score = JSON.parse(readFileSync(join(out, "judge", "L", "score.json"), "utf8")) as {
      model: string | null;
      cases: number;
      judged: number;
      cost: { medianMinPerPr?: number };
    };
    expect(score.model).toBe(judge);
    expect([score.cases, score.judged]).toEqual([3, 2]);
    // 60 s and 180 s: the mean of the two middle durations; Z recorded none.
    expect(score.cost.medianMinPerPr).toBe(2);
  });

  it("the defect judge admits a case only on a login that outlasts all of its rounds", () => {
    const src = join(out, "auth-src");
    mkdirSync(src);
    writeFileSync(
      join(src, "auth.json"),
      JSON.stringify({
        "openai-codex": {
          type: "oauth",
          access: "a",
          refresh: "r",
          expires: Date.now() + 60 * 60_000,
        },
      }),
    );
    const r = runCli(
      [
        "defect-judge",
        "--set",
        SET,
        "--defects",
        DEFECTS,
        "--out",
        join(out, "run"),
        "--only",
        X,
        "--rounds",
        "3",
        "--timeout-min",
        "30",
        "--auth-src",
        src,
        "--agent-dir",
        join(out, "agent"),
        "--root",
        join(out, "root"),
      ],
      { QCR_CONFIG: join(ROOT, "config.example.toml") },
    );
    // Three 30-minute rounds need 90 minutes; the login has 60.
    expect(String(r.stderr)).toContain("defect-judge: STOPPED");
    expect(String(r.stderr)).not.toContain("never reviewed");
    expect(r.status).toBe(1);
  });
});
