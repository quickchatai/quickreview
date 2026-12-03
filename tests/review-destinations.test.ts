// `qcr review` destinations and the per-repo default (packages/pi-plugin/src/reviewdest.ts, src/reviewcli.ts).
// A real throwaway git repo is the branch fixture; pi is a fake shell script
// (no network, no model, no docker, no GitHub).

import { piCliRuntime } from "./helpers/pi-cli-runtime.js";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type {
  Destination,
  DestinationMenuItem,
} from "@quickchatai/pi-quickreview/src/reviewdest.js";

vi.stubEnv(
  "QCR_CONFIG",
  resolve(dirname(fileURLToPath(import.meta.url)), "fixtures", "config.toml"),
);

const { runReviewCli, parseReviewArgs } = await import("../src/reviewcli.js");
const { destinationChoices, DOUBTED_JSON_KEYS, FINDINGS_JSON_KEYS } =
  await import("@quickchatai/pi-quickreview/src/reviewdest.js");
const { loadDefaultDestinations, saveDefaultDestinations, openReviewStore } =
  await import("../src/reviewhome.js");
const { contextFor } = await import("../src/bench/runner.js");

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const tmp = mkdtempSync(join(tmpdir(), "review-cli-"));
afterAll(() => {
  rmSync(tmp, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

const git = (cwd: string, ...args: string[]): string =>
  execFileSync(
    "git",
    ["-c", "user.name=T", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args],
    { cwd, encoding: "utf8" },
  ).trim();

/** main with one file, `feature` adding two lines to it. */
function mkRepo(name: string): string {
  const repo = join(tmp, name);
  mkdirSync(join(repo, "src"), { recursive: true });
  git(repo, "init", "-q", "-b", "main");
  writeFileSync(join(repo, "src", "a.ts"), "export const a = 1;\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "base");
  git(repo, "checkout", "-q", "-b", "feature");
  writeFileSync(
    join(repo, "src", "a.ts"),
    "export const a = 1;\nexport const b = 2;\nexport const c = 3;\n",
  );
  git(repo, "commit", "-q", "-am", "add b and c");
  return repo;
}

function mkRoot(name: string): string {
  const root = join(tmp, name);
  mkdirSync(root);
  for (const e of readdirSync(ROOT))
    if (!["wt", ".git", "state"].includes(e)) symlinkSync(join(ROOT, e), join(root, e));
  return root;
}

const findings = [
  {
    path: "src/a.ts",
    line: 2,
    severity: "P2",
    title: "b is a magic number",
    disposition: "posted",
  },
  { path: "src/a.ts", line: 3, severity: "P0", title: "c breaks the build", disposition: "posted" },
  { path: "src/a.ts", line: 3, severity: "P1", title: "killed one", disposition: "killed" },
  // the validator refuted it: no title, its reason is the refutation
  {
    path: "src/a.ts",
    line: 2,
    severity: "P0",
    evidence: "b may be read before it is set",
    disposition: "doubted",
    word: "refuted",
    reason: "b is a const assigned at its declaration",
  },
];
const record = JSON.stringify({ findings, verdict: "REQUEST_CHANGES" });
const outcome = JSON.stringify({ verdict: "REQUEST_CHANGES", passes: [] });

function fakePi(name: string, script: string[]): { bin: string; calls: string } {
  const calls = join(tmp, `${name}.calls`);
  const bin = join(tmp, `${name}-pi`);
  writeFileSync(
    bin,
    [
      "#!/bin/sh",
      "cat > /dev/null",
      `echo "$*" >> ${JSON.stringify(calls)}`,
      'sd=""; prev=""; for a in "$@"; do [ "$prev" = "--session-dir" ] && sd="$a"; prev="$a"; done',
      'mkdir -p "$sd"; echo \'{"type":"session"}\' > "$sd/s.jsonl"; cd="$(dirname "$sd")"',
      ...script,
      "",
    ].join("\n"),
  );
  chmodSync(bin, 0o755);
  return { bin, calls };
}

const happyPi = (name: string, cost = 0.25) =>
  fakePi(name, [
    `echo '{"type":"message_end","message":{"role":"assistant","usage":{"input":1,"output":1,"cost":{"total":${cost}}}}}'`,
    `printf '%s' ${JSON.stringify(record)} > "$cd/findings-record.json"`,
    `printf '%s' ${JSON.stringify(outcome)} > "$cd/outcome.json"`,
  ]);

let root: string;
let ctx: ReturnType<typeof contextFor>;
beforeAll(() => {
  root = mkRoot("root");
  ctx = contextFor(root, "");
});

function harness(o: {
  repo: string;
  piBin: string;
  confirm?: ((q: string) => Promise<boolean>) | null;
  /** Present: the session is interactive and answers the destination question. */
  choose?: (options: string[]) => Destination;
  /** The pick is kept as the repo's default ("always do this in this repo"). */
  remember?: boolean;
}) {
  const lines: string[] = [];
  const asked: string[] = [];
  const offered: string[][] = [];
  const deps = {
    cwd: o.repo,
    out: (l: string) => lines.push(l),
    confirm:
      o.confirm === null
        ? null
        : async (q: string) => {
            asked.push(q);
            return o.confirm ? o.confirm(q) : false;
          },
    ...(o.choose
      ? {
          // the destination menu, answered by its first destination; `remember`
          // picks the "always do this in this repo" twin
          pick: async (_q: string, menu: DestinationMenuItem[]) => {
            const values = [...new Set(menu.map((m) => m.pick.destinations[0]!))];
            offered.push(values);
            const v = o.choose!(values);
            const remember = o.remember ?? false;
            return (
              menu.find((m) => m.pick.destinations[0] === v && m.pick.remember === remember)
                ?.pick ?? null
            );
          },
        }
      : {}),
    root,
    agentDir: join(tmp, "agent"),
    cfg: ctx.cfg,
    ecosystem: ctx.ecosystem,
    runtime: piCliRuntime({ bin: o.piBin }),
    runsDir: join(tmp, `runs-${Math.random().toString(36).slice(2)}`),
    dryrunDir: join(tmp, `dryrun-${Math.random().toString(36).slice(2)}`),
    timeoutMs: 10 * 60_000,
  };
  return { deps, lines, asked, offered, text: () => lines.join("\n") };
}

/** The repo's settings: the limit the review runs under without asking. */
function setLimit(repo: string, limit: number, extra: Record<string, number> = {}): void {
  writeFileSync(
    join(repo, ".git", "qcr-review.json"),
    JSON.stringify({ auto_limit_usd: limit, ...extra }),
  );
}

const rich = (repo: string) => setLimit(repo, 1000);
const jsonLine = (lines: string[]): Record<string, any> =>
  JSON.parse(lines.filter((l) => l.startsWith("{")).at(-1)!);

describe("qcr review: destinations and the per-repo default", () => {
  // MUTATION: save every answer — the second run below is never asked.
  it("an interactive run asks every time, and a plain answer is not kept", async () => {
    const repo = mkRepo("ask");
    rich(repo);
    const pi = happyPi("ask");
    const h1 = harness({ repo, piBin: pi.bin, choose: () => "json" });
    expect(await runReviewCli([], false, h1.deps)).toBe(0);
    expect(h1.offered).toHaveLength(1);
    expect(h1.offered[0]).toEqual(expect.arrayContaining(["terminal", "file", "json"]));
    expect(loadDefaultDestinations(repo)).toBeNull();
    expect(jsonLine(h1.lines).ok).toBe(true);

    const h2 = harness({ repo, piBin: pi.bin, choose: () => "terminal" });
    expect(await runReviewCli([], false, h2.deps)).toBe(0);
    expect(h2.offered).toHaveLength(1);
    expect(h2.lines.filter((l) => l.startsWith("{"))).toHaveLength(0);
  });

  it("an answer kept as the repo's default skips the question from then on", async () => {
    const repo = mkRepo("ask-always");
    rich(repo);
    const pi = happyPi("ask-always");
    const h1 = harness({ repo, piBin: pi.bin, choose: () => "json", remember: true });
    expect(await runReviewCli([], false, h1.deps)).toBe(0);
    expect(h1.offered).toHaveLength(1);
    expect(loadDefaultDestinations(repo)).toEqual(["json"]);

    const h2 = harness({ repo, piBin: pi.bin, choose: () => "terminal" });
    expect(await runReviewCli([], false, h2.deps)).toBe(0);
    expect(h2.offered).toHaveLength(0);
    expect(h2.lines.filter((l) => l.startsWith("{"))).toHaveLength(1);
  });

  // JSON as the only destination is the agent's stdout, whatever chose it
  // (`--to json`, a saved default): the price preview and the memory notice
  // never go before the object, as under `--json`. With the terminal among
  // the destinations they still do.
  // MUTATION: give the review's progress `deps.out` whenever `--json` was not
  // passed — this fails.
  it("JSON as the only destination keeps stdout to the one object, however it was chosen", async () => {
    const repo = mkRepo("json-only");
    rich(repo);
    const pi = happyPi("json-only");
    const flagged = harness({ repo, piBin: pi.bin, confirm: null });
    expect(await runReviewCli(["--to", "json", "--full"], false, flagged.deps)).toBe(0);
    expect(flagged.lines).toHaveLength(1);
    expect(jsonLine(flagged.lines).ok).toBe(true);

    saveDefaultDestinations(repo, ["json"]);
    const saved = harness({ repo, piBin: pi.bin, confirm: null });
    expect(await runReviewCli(["--full"], false, saved.deps)).toBe(0);
    expect(saved.lines).toHaveLength(1);
    expect(jsonLine(saved.lines).ok).toBe(true);

    const both = harness({ repo, piBin: pi.bin, confirm: null });
    expect(await runReviewCli(["--to", "terminal,json", "--full"], false, both.deps)).toBe(0);
    expect(both.text()).toMatch(/^Review /m);
  });

  it("declining the question starts nothing", async () => {
    const repo = mkRepo("ask-decline");
    rich(repo);
    const pi = happyPi("ask-decline");
    const h = harness({ repo, piBin: pi.bin });
    const deps = { ...h.deps, pick: async () => null };
    expect(await runReviewCli([], false, deps)).toBe(1);
    expect(h.text()).toMatch(/cancelled/);
    expect(existsSync(pi.calls)).toBe(false);
  });

  it("the default is stored per repo, never globally", async () => {
    const a = mkRepo("per-a");
    const b = mkRepo("per-b");
    saveDefaultDestinations(a, ["file"]);
    expect(loadDefaultDestinations(a)).toEqual(["file"]);
    expect(loadDefaultDestinations(b)).toBeNull();
    // in the state home, not in the repo or its git dir
    expect(existsSync(openReviewStore(a)!.destinationPath())).toBe(true);
    expect(existsSync(join(a, ".git", "qcr-review-destination.json"))).toBe(false);
    expect(git(a, "status", "--porcelain")).toBe("");
  });

  it("a flag overrides the saved default for one run and does not change it", async () => {
    const repo = mkRepo("override");
    rich(repo);
    saveDefaultDestinations(repo, ["terminal"]);
    const h = harness({ repo, piBin: happyPi("override").bin, choose: () => "file" });
    expect(await runReviewCli([], true, h.deps)).toBe(0);
    expect(h.offered).toHaveLength(0);
    expect(jsonLine(h.lines).findings).toBeDefined();
    expect(loadDefaultDestinations(repo)).toEqual(["terminal"]);
  });

  it("a flag also skips the question the first time, and saves nothing", async () => {
    const repo = mkRepo("flagfirst");
    rich(repo);
    const h = harness({ repo, piBin: happyPi("flagfirst").bin, choose: () => "json" });
    expect(await runReviewCli(["--to", "terminal"], false, h.deps)).toBe(0);
    expect(h.offered).toHaveLength(0);
    expect(loadDefaultDestinations(repo)).toBeNull();
  });

  it("non-interactive with no default: the terminal plus JSON, and it never blocks", async () => {
    const repo = mkRepo("noninteractive");
    rich(repo);
    const h = harness({ repo, piBin: happyPi("noninteractive").bin, confirm: null });
    expect(await runReviewCli([], false, h.deps)).toBe(0);
    expect(h.text()).toMatch(/Findings \(2\)/);
    expect(jsonLine(h.lines).findings.P0).toHaveLength(1);
    expect(loadDefaultDestinations(repo)).toBeNull();
  });

  it("never offers posting for a target with no PR", () => {
    expect(destinationChoices({ pr: false }).map((c) => c.value)).not.toContain("post");
  });

  it("the markdown file carries the same findings as the JSON", async () => {
    const repo = mkRepo("md");
    rich(repo);
    const out = join(tmp, "report-md.md");
    const h = harness({ repo, piBin: happyPi("md").bin });
    expect(await runReviewCli(["--out", out], true, h.deps)).toBe(0);
    const md = readFileSync(out, "utf8");
    const data = jsonLine(h.lines);
    const flat = Object.values(data.findings).flat() as Array<Record<string, any>>;
    expect(flat).toHaveLength(2);
    // the findings are the bullets above the doubted section
    const graded = md.slice(0, md.indexOf("## Doubted"));
    const bullets = graded.split("\n").filter((l) => l.startsWith("- "));
    expect(bullets).toHaveLength(flat.length);
    for (const f of flat) {
      expect(
        bullets.some((b) => b.includes(f["title"]) && b.includes(`${f["path"]}:${f["line"]}`)),
      ).toBe(true);
    }
    expect(md).toMatch(/^2 findings\.$/m);
    expect(md).toMatch(/^## P0 \(1\)$/m);
    expect(md.indexOf("## P0")).toBeLessThan(md.indexOf("## P2"));
  });

  // A candidate the validator doubted is no finding: never counted, never
  // titled by its refutation, and shown in its own section after the
  // severity groups — in the terminal, the markdown report and the JSON.
  // MUTATION: put "doubted" back in reviewstate.ts SHOWN_AS_POSTED and drop
  // it from localreview.ts HIDDEN — the counts and the P0 group fail.
  it("a doubted candidate is shown apart, outside the count", async () => {
    const repo = mkRepo("doubted");
    rich(repo);
    const out = join(tmp, "report-doubted.md");
    const h = harness({ repo, piBin: happyPi("doubted").bin, confirm: null });
    expect(await runReviewCli(["--out", out, "--to", "terminal,json"], false, h.deps)).toBe(0);
    const data = jsonLine(h.lines);
    expect(data.findings.P0).toEqual([
      { path: "src/a.ts", line: 3, severity: "P0", title: "c breaks the build", lens: null },
    ]);
    expect(data.doubted).toEqual([
      {
        path: "src/a.ts",
        line: 2,
        severity: "P0",
        title: "b may be read before it is set",
        lens: null,
        word: "refuted",
        reason: "b is a const assigned at its declaration",
      },
    ]);
    expect(Object.keys(data.doubted[0]).sort()).toEqual([...DOUBTED_JSON_KEYS].sort());

    const text = h.text();
    expect(text).toMatch(/Findings \(2\)/);
    expect(text).toMatch(/Doubted by the validator \(1\) — may not be valid/);
    expect(text.indexOf("Doubted by the validator")).toBeGreaterThan(text.indexOf("P2 (1)"));
    expect(text).toMatch(/src\/a\.ts:2 {2}b may be read before it is set \(refuted: b is a const/);

    const md = readFileSync(out, "utf8");
    expect(md).toMatch(/^2 findings\.$/m);
    expect(md).toMatch(/^## Doubted by the validator \(1\) — may not be valid$/m);
    expect(md.indexOf("## Doubted")).toBeGreaterThan(md.indexOf("## P2"));
    const section = md.slice(md.indexOf("## Doubted"));
    expect(section).toMatch(
      /^- `src\/a\.ts:2` — b may be read before it is set — refuted: b is a const assigned at its declaration$/m,
    );
    // the refutation is never a finding's title
    expect(md.slice(0, md.indexOf("## Doubted"))).not.toMatch(/assigned at its declaration/);
  });

  // The report reads the record as the post does: under the security fold a
  // security candidate the validator could not verify is asked as a
  // question, so it stays a finding, not a doubt. With `render_outputs` on
  // the round's render step has folded the record already; off, the report
  // folds it itself.
  // MUTATION: drop the fold in reviewapi.ts `reportRecord` — this fails.
  it("under the security fold an unverifiable security candidate stays a finding", async () => {
    const repo = mkRepo("secfold");
    rich(repo);
    const sec = {
      path: "src/a.ts",
      line: 3,
      severity: "P1",
      title: "c is read from the request unchecked",
      kind: "security",
      lens: "pass-security",
      disposition: "doubted",
      word: "unverifiable",
      reason: "no caller found",
    };
    const pi = fakePi("secfold", [
      `echo '{"type":"message_end","message":{"role":"assistant","usage":{"input":1,"output":1,"cost":{"total":0.25}}}}'`,
      `printf '%s' ${JSON.stringify(JSON.stringify({ findings: [sec] }))} > "$cd/findings-record.json"`,
      `printf '%s' ${JSON.stringify(outcome)} > "$cd/outcome.json"`,
    ]);
    const folded = harness({ repo, piBin: pi.bin, confirm: null });
    const cfg = {
      ...ctx.cfg,
      review: { ...ctx.cfg.review, render_outputs: false },
      security: { ...ctx.cfg.security, fold: true },
    };
    expect(await runReviewCli(["--to", "json"], false, { ...folded.deps, cfg })).toBe(0);
    const on = jsonLine(folded.lines);
    expect(on.findings.P1?.map((f: { title: string }) => f.title)).toEqual([sec.title]);
    expect(on.doubted).toEqual([]);

    const plain = harness({ repo, piBin: pi.bin, confirm: null });
    expect(await runReviewCli(["--to", "json", "--full"], false, plain.deps)).toBe(0);
    const off = jsonLine(plain.lines);
    expect(off.findings).toEqual({});
    expect(off.doubted.map((f: { title: string }) => f.title)).toEqual([sec.title]);
  });

  it("a saved file destination writes the report in the run's files and says where", async () => {
    const repo = mkRepo("savedfile");
    rich(repo);
    saveDefaultDestinations(repo, ["file"]);
    const h = harness({ repo, piBin: happyPi("savedfile").bin });
    expect(await runReviewCli([], false, h.deps)).toBe(0);
    const m = h.text().match(/Report: (\S+report\.md)/);
    expect(m).not.toBeNull();
    expect(readFileSync(m![1]!, "utf8")).toMatch(/b is a magic number/);
  });

  it("JSON schema: every finding has path, line, severity, title and lens", async () => {
    const repo = mkRepo("schema");
    rich(repo);
    const h = harness({ repo, piBin: happyPi("schema").bin });
    expect(await runReviewCli([], true, h.deps)).toBe(0);
    const o = jsonLine(h.lines);
    expect(o.ok).toBe(true);
    expect(typeof o.partial).toBe("boolean");
    expect(o.findings).toEqual(expect.any(Object));
    expect(FINDINGS_JSON_KEYS).toEqual(["path", "line", "severity", "title", "lens"]);
    for (const [sev, list] of Object.entries(o.findings as Record<string, any[]>)) {
      expect(Array.isArray(list)).toBe(true);
      for (const f of list) {
        expect(Object.keys(f).sort()).toEqual([...FINDINGS_JSON_KEYS].sort());
        expect(f.severity).toBe(sev);
        expect(f.path === null || typeof f.path === "string").toBe(true);
        expect(f.line === null || typeof f.line === "number").toBe(true);
        expect(typeof f.title).toBe("string");
        expect(f.lens === null || typeof f.lens === "string").toBe(true);
      }
    }
  });

  it("refuses an unknown destination, exit 2", () => {
    expect(() => parseReviewArgs(["--to", "carrier-pigeon"])).toThrow(/usage: qcr review/);
  });

  it("a capped review's markdown report carries the findings written before the stop", async () => {
    const repo = mkRepo("capmd");
    rich(repo);
    const out = join(tmp, "report-capmd.md");
    const pi = fakePi("capmd", [
      `printf '%s' ${JSON.stringify(record)} > "$cd/findings-record.json"`,
      `echo '{"type":"message_end","message":{"role":"assistant","usage":{"cost":{"total":9999}}}}'`,
      "sleep 60",
    ]);
    const h = harness({ repo, piBin: pi.bin });
    expect(await runReviewCli(["--out", out], true, h.deps)).toBe(1);
    const data = jsonLine(h.lines);
    expect(data.partial).toBe(true);
    expect(Object.values(data.findings).flat()).toHaveLength(2);
    const md = readFileSync(out, "utf8");
    expect(md).not.toMatch(/No findings/);
    expect(md).toMatch(/c breaks the build/);
    expect(md).toMatch(/b is a magic number/);
  });

  it("a report that cannot be written fails the run, in the JSON and the exit status", async () => {
    const repo = mkRepo("badout");
    rich(repo);
    const out = join(tmp, "report-is-a-dir");
    mkdirSync(out);
    const h = harness({ repo, piBin: happyPi("badout").bin });
    expect(await runReviewCli(["--out", out], true, h.deps)).toBe(1);
    const data = jsonLine(h.lines);
    expect(data.ok).toBe(false);
    expect(data.report_error).toEqual(expect.any(String));
  });
});
