// What the third-party arms' runs share (src/bench/armrun.ts): a run dir set
// up for a new configuration — its cases, their judge inputs and the run's
// metrics — the run record's lifecycle, and the report's warnings. Temp dirs
// only; the bench CLI's usage text, its flag checks and its defect scoring
// are read off the compiled entrypoint.
import { execFile, spawnSync } from "node:child_process";
import { chmodSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { promisify } from "node:util";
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

/** The metrics of an eval over A and B, listing the cases it scored as the
 * harness's round files do. */
const METRICS_AB = JSON.stringify({
  eval_res: [A, B].map((c) => ({ instance_id: c.instance_id })),
});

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
  writeFileSync(join(out, "results", "all", "metrics_ocr_round_1.json"), METRICS_AB);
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

  // MUTATION: skip a fingerprint-matching case on resume without comparing its result's commits — this fails
  it("a resume reviews again a case whose result reviewed other commits than the case names", () => {
    const at = (c: string, base: string, head: string) =>
      ({ instance_id: `o__r@${c.repeat(7)}`, base_commit: base, head_commit: head }) as BenchCase;
    const moved = at("c", "1".repeat(40), "c".repeat(40));
    const same = at("d", "2".repeat(40), "d".repeat(40));
    const bare = at("e", "3".repeat(40), "e".repeat(40));
    for (const c of [moved, same, bare]) seed(c, "m");
    const result = (c: BenchCase, body: unknown) =>
      writeFileSync(join(out, "results", "all", `${c.instance_id}.json`), JSON.stringify(body));
    // reviewed against an older base of the same head
    result(moved, { base_commit: "9".repeat(40), head_commit: moved.head_commit });
    result(same, { base_commit: same.base_commit, head_commit: same.head_commit });
    const log: string[] = [];
    const p = prepareArmCases({
      outDir: out,
      cases: [moved, same, bare],
      resume: true,
      fingerprint: { model: "m" },
      readSummary,
      log: (l) => log.push(l),
      arm: "x",
      differs: "another model",
    });
    expect(p.dropped).toEqual([moved.instance_id]);
    expect(has("results", "all", `${moved.instance_id}.json`)).toBe(false);
    expect(has("cases", moved.instance_id, "case-summary.json")).toBe(false);
    expect(log.join("\n")).toContain(
      `x: ${moved.instance_id} has a result of other commits than the case's — reviewed again`,
    );
    // a result that names the case's commits, or none, stays
    for (const c of [same, bare]) expect(has("results", "all", `${c.instance_id}.json`)).toBe(true);
  });

  // MUTATION: keep the metrics on a resume whatever selection they scored — this fails
  it("a resume narrowed to fewer cases drops the metrics that scored the larger selection", () => {
    seed(A, "m");
    seed(B, "m");
    // B, outside the narrowed selection, is this arm's and configuration's: it stays.
    for (const c of [A, B])
      writeFileSync(
        join(out, "cases", c.instance_id, "case-summary.json"),
        JSON.stringify({ arm: "x", fingerprint: { model: "m" } }),
      );
    const narrowed = (cases: BenchCase[]) =>
      prepareArmCases({
        outDir: out,
        cases,
        resume: true,
        fingerprint: { model: "m" },
        readSummary,
        log: () => {},
        arm: "x",
        differs: "another model",
      });
    // over the selection the eval scored, they stay
    expect(narrowed([A, B]).dropped).toEqual([]);
    expect(has("results", "all", "metrics_ocr_round_1.json")).toBe(true);
    expect(narrowed([A]).dropped).toEqual([]);
    expect(has("results", "all", `${B.instance_id}.json`)).toBe(true);
    expect(has("results", "all", "metrics_ocr_round_1.json")).toBe(false);
  });
});

describe("the cases outside a run's selection", () => {
  /** A case outside the selection: its result and judge inputs, and a summary
   * when one is given. */
  function outside(id: string, summary: Record<string, unknown> | null): void {
    const caseDir = join(out, "cases", id);
    mkdirSync(caseDir, { recursive: true });
    mkdirSync(join(out, "results", "all"), { recursive: true });
    if (summary) writeFileSync(join(caseDir, "case-summary.json"), JSON.stringify(summary));
    writeFileSync(join(caseDir, "review.md"), "body\n");
    writeFileSync(join(out, "results", "all", `${id}.json`), "{}");
  }

  // MUTATION: skip the out-of-selection sweep in prepareArmCases — this fails
  it.each([true, false])(
    "keep a result only when this arm and configuration made it (resume %s)",
    (resume) => {
      seed(A, "m");
      outside("o__r@1111111", { arm: "x", fingerprint: { model: "old" } });
      outside("o__r@2222222", { arm: "x", fingerprint: { model: "m" } });
      outside("o__r@3333333", { arm: "y", fingerprint: { model: "m" } });
      outside("o__r@4444444", null);
      const log: string[] = [];
      const p = prepareArmCases({
        outDir: out,
        cases: [A],
        resume,
        fingerprint: { model: "m" },
        readSummary,
        log: (l) => log.push(l),
        arm: "x",
        differs: "another model",
      });
      for (const id of ["o__r@1111111", "o__r@3333333", "o__r@4444444"]) {
        expect(has("results", "all", `${id}.json`), id).toBe(false);
        expect(has("cases", id, "case-summary.json"), id).toBe(false);
        expect(has("cases", id, "review.md"), id).toBe(false);
        expect(p.dropped, id).toContain(id);
        expect(log.join("\n")).toContain(
          `x: ${id} (not in this run) was reviewed by another model`,
        );
      }
      expect(has("results", "all", "o__r@2222222.json")).toBe(true);
      expect(has("cases", "o__r@2222222", "case-summary.json")).toBe(true);
      // the run's score counted the dropped results
      expect(has("results", "all", "metrics_ocr_round_1.json")).toBe(false);
    },
  );

  // MUTATION: skip the out-of-selection sweep in prepareArmCases — this fails
  it("`ocr-review --only` drops another configuration's result outside the selection", async () => {
    const cli = join(ROOT, "dist", "src", "bench", "cli.js");
    if (!existsSync(cli)) throw new Error("dist/src/bench/cli.js is missing — run `npm run build`");
    const set = JSON.parse(
      readFileSync(join(ROOT, "bench", "aacr", "sets", "smoke10.json"), "utf8"),
    ) as { cases: BenchCase[] };
    const [picked, oldOther, sameOther] = set.cases.map((c) => safeId(c.instance_id));
    // the fingerprint this run computes: commit, OCR's version line, the bridge's model/effort, flags
    const fp = (model: string) => ({
      qcr_commit: "c1",
      ocr_version: "open-code-review v9",
      model,
      effort: "medium",
      flags: { concurrency: 8, timeoutMin: 30, maxTools: 30 },
    });
    outside(oldOther!, { arm: "ocr", fingerprint: fp("old-model") });
    outside(sameOther!, { arm: "ocr", fingerprint: fp("gpt-x") });
    const bin = join(out, "bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "ocr"), "#!/bin/sh\necho 'open-code-review v9'\n");
    chmodSync(join(bin, "ocr"), 0o755);
    const bridge = createServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, model: "gpt-x", effort: "medium" }));
    });
    await new Promise<void>((r) => bridge.listen(0, "127.0.0.1", r));
    const port = (bridge.address() as AddressInfo).port;
    let stderr = "";
    try {
      const r = await promisify(execFile)(
        process.execPath,
        [
          cli,
          "ocr-review",
          ...["--set", join(ROOT, "bench", "aacr", "sets", "smoke10.json")],
          ...["--only", picked!, "--out", out, "--bridge", `http://127.0.0.1:${port}`],
          ...["--ocr-bin", join(bin, "ocr"), "--root", join(out, "root")],
          ...["--store", join(out, "store"), "--auth-src", join(out, "no-login")],
          ...["--agent-dir", join(out, "agent")],
        ],
        {
          encoding: "utf8",
          env: { PATH: process.env.PATH ?? "/usr/bin:/bin", QCR_BENCH_COMMIT: "c1" },
        },
      ).catch((e: { stderr?: string }) => ({ stderr: e.stderr ?? "" }));
      stderr = r.stderr;
    } finally {
      await new Promise((r) => bridge.close(r));
    }
    // no login: the run stops before its one case — the sweep already ran
    expect(stderr).toContain("ocr: STOPPED");
    expect(stderr).toContain(`ocr: ${oldOther} (not in this run) was reviewed by`);
    expect(has("results", "all", `${oldOther}.json`)).toBe(false);
    expect(has("cases", oldOther!, "case-summary.json")).toBe(false);
    expect(has("results", "all", `${sameOther}.json`)).toBe(true);
    expect(has("cases", sameOther!, "case-summary.json")).toBe(true);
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
