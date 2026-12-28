// extensions/setup-scan.ts — the scan half of the companion's setup belt,
// driven over a ScanRunner with faked ports and a temp state home:
// what each tool SAYS for a preview, a start, a refusal, the status and the
// stored findings. The run's own behaviour is tests/scan-run.test.ts's.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { QcrTool } from "@quickchatai/pi-quickreview/extensions/pi-tool.js";
import {
  byValidity,
  renderFindings,
  scanToolDefinitions,
  stage2StartedLine,
  watchTuiRequests,
} from "../extensions/setup-scan.js";
import { SCAN_DEFAULTS } from "../src/config.js";
import { stateHomeFs } from "../src/setup/adapters.js";
import { FindingsStore } from "../src/setup/findings.js";
import { ScanRunner, type ScanRun } from "../src/setup/scanrun.js";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "qcr-scan-ext-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const SHA = "a".repeat(40);
const FILES: Record<string, string> = {
  "app/a.py": "one\ntwo\nthree\n",
  "lib/b.py": "x\ny\n",
  "lib/tests/test_b.py": "t\n",
};

let tick = 0;

function belt(
  trees: Record<string, Record<string, string>> = { [SHA]: FILES },
  head = SHA,
  over: Partial<typeof SCAN_DEFAULTS> = {},
): { defs: QcrTool[]; scan: ScanRunner } {
  const state = stateHomeFs(join(dir, "state"));
  const listOf = (sha: string) =>
    Object.keys(trees[sha] ?? {}).map((path) => ({
      path,
      blob: `b-${path}-${JSON.stringify(trees[sha]![path])}`,
    }));
  const scan = new ScanRunner({
    state,
    // Advancing: a run's id is its start second, and two runs must differ.
    clock: () => new Date(Date.parse("2026-09-29T10:00:00Z") + 1000 * tick++),
    cases: {
      run: async (spec) => ({
        ok: true,
        cost_usd: 0.02,
        output: spec.agent.startsWith("pass-sec-threat-model")
          ? `THREAT MODEL ${spec.id} @${SHA}\n\n## Entry points\n\n- \`app/**\` — the API.\n`
          : `FINDINGS pass-scan SCAN ${spec.id} @${SHA}\n- path: ${spec.files[0]}\n  line: 1-2\n  kind: bug\n  severity: P2\n  claim: it breaks\n\nSUGGEST NONE\n`,
      }),
    },
    source: {
      location: "/reviewed-repo",
      resolve: (ref) => (ref === "HEAD" ? head : ref in trees ? ref : null),
      open: (sha) => ({
        ok: true,
        tree: {
          sha,
          root: "/tree",
          files: listOf(sha),
          read: (p) => trees[sha]?.[p] ?? null,
          lines: (p) =>
            trees[sha]?.[p] === undefined ? null : trees[sha]![p]!.split("\n").length - 1,
        },
      }),
      list: (sha) => (trees[sha] ? listOf(sha) : null),
    },
    savedCut: () => ({
      ok: true,
      cut: {
        units: ["app", "lib"].map((u) => ({ name: u, roots: [u], kind: "directory", note: "" })),
        ignored: [],
      },
    }),
    settings: () => ({
      ok: true,
      settings: { scan: { ...SCAN_DEFAULTS, validator: false, ...over } },
    }),
    buildAgents: () => ({ ok: true }),
  });
  const settings = {
    scan: { ...SCAN_DEFAULTS, validator: false, ...over },
    riskPasses: ["pass-data-safety"],
  };
  return { defs: scanToolDefinitions(scan, new FindingsStore(state), () => settings), scan };
}

async function call(
  defs: QcrTool[],
  name: string,
  params: Record<string, unknown> = {},
): Promise<string> {
  const def = defs.find((d) => d.name === name)!;
  return (await def.execute("id", params)).content.map((c) => c.text).join("\n");
}

describe("the scan tools", () => {
  it("preview offers calibration first, start needs its key, status and findings follow the run", async () => {
    const { defs, scan } = belt();
    const preview = await call(defs, "scan_preview");
    expect(preview).toMatch(/^CALIBRATION run at aaaaaaaaaaaa/);
    expect(preview).toMatch(/stops hard at \$3\.00/);
    const key = /scan_start with key (\w+)/.exec(preview)![1]!;

    expect(await call(defs, "scan_start", {})).toMatch(/Scan start refused:\n✗ no preview key/);
    expect(await call(defs, "scan_stop")).toMatch(/no scan is running/);
    expect(await call(defs, "scan_start", { key })).toMatch(
      /started at aaaaaaaaaaaa: 2 case\(s\), hard stop \$3\.00/,
    );
    await scan.idle();

    expect(await call(defs, "scan_status")).toMatch(
      /COMPLETE — 2\/2 cases, 2 finding\(s\) \(skeptic off — validity unknown\), spent \$0\.04 of \$3\.00/,
    );
    const findings = await call(defs, "scan_findings", { unit: "app" });
    expect(findings).toMatch(
      /^- \[P2\] app\/a\.py:1-2 \(app, bug, new, unvalidated\) it breaks \[[0-9a-f]{12}\]$/,
    );
    expect(await call(defs, "scan_findings", { state: "bogus" })).toMatch(/Unknown state/);

    // Priced now: the next preview is stage 1 — and nothing is left to read.
    expect(await call(defs, "scan_preview")).toMatch(/✗ nothing left to read/);
  });
});

describe("stage 0 through the tools", () => {
  // MUTATION: drop threatModelStart from TOOL_VERBS — the preview names no
  // tool to start stage 0, and this fails.
  it("scan_preview offers the threat model first, scan_start runs it by its key, scan_threat_model_propose re-proposes it", async () => {
    const { defs, scan } = belt({ [SHA]: FILES }, SHA, { threat_model: "auto" });
    const preview = await call(defs, "scan_preview");
    expect(preview).toContain("FIRST, before this scan reads anything: the threat model");
    const key = /scan_start with key (\w+) and sha/.exec(preview)![1]!;
    const proposed = await call(defs, "scan_threat_model_propose");
    expect(proposed).toMatch(/^THREAT MODEL \(stage 0\) at aaaaaaaaaaaa/);
    expect(proposed).toContain(`scan_start with key ${key} and sha ${SHA}`);
    expect(await call(defs, "scan_start", { key })).toMatch(/\(threat-model\) started/);
    await scan.idle();
    expect(await call(defs, "scan_status")).toMatch(/\(threat model\) .*COMPLETE — DRAFT written/);
    expect(await call(defs, "scan_preview")).not.toContain("FIRST, before this scan");
  });
});

describe("the delta and match tools", () => {
  it("a delta preview reads only what changed; the match question is shown, answered and settled", async () => {
    const SHA2 = "b".repeat(40);
    const trees = { [SHA]: FILES, [SHA2]: { ...FILES, "app/a.py": "ONE\nTWO\nthree\n" } };
    const { defs, scan } = belt(trees);
    // Calibrate (both units), which is the whole repo here.
    const key = /scan_start with key (\w+)/.exec(await call(defs, "scan_preview"))![1]!;
    await call(defs, "scan_start", { key });
    await scan.idle();

    const delta = await call(defs, "scan_preview", { sha: SHA2, delta: true });
    expect(delta).toMatch(
      /^DELTA re-scan at bbbbbbbbbbbb .* against the last scan at aaaaaaaaaaaa\./,
    );
    expect(delta).toMatch(/1 files, 3 lines in 1 case\(s\) — 1 already read at this content\./);
    expect(delta).toMatch(/and delta true/);
    const dkey = /scan_start with key (\w+)/.exec(delta)![1]!;
    expect(await call(defs, "scan_start", { key: dkey, sha: SHA2 })).toMatch(/refused/);
    expect(await call(defs, "scan_start", { key: dkey, sha: SHA2, delta: true })).toMatch(
      /\(delta\) started/,
    );
    await scan.idle();
    expect(await call(defs, "scan_status")).toMatch(
      /Findings no longer reported: 0 fixed, 1 waiting on your match \(scan_matches\)/,
    );

    const q = await call(defs, "scan_matches");
    expect(q).toMatch(/^MATCH QUESTION (\w+)/);
    expect(q).toMatch(/a dismissed one stays dismissed/);
    expect(defs.find((d) => d.name === "scan_match")!.description).toMatch(
      /unpaired dismissed finding stays dismissed/,
    );
    const qkey = /^MATCH QUESTION (\w+)/.exec(q)![1]!;
    const [oldFp, newFp] = [...q.matchAll(/^ {2}- ([0-9a-f]{64}) /gm)].map((m) => m[1]!);
    expect(await call(defs, "scan_match", { key: "stale", pairs: [] })).toMatch(
      /^Match refused:\n✗ the question moved/,
    );
    // MUTATION: default a missing `pairs` to [] in scan_match — the old
    // finding is settled as fixed, the question is gone, and this fails.
    expect(
      (defs.find((d) => d.name === "scan_match")!.parameters as unknown as { required: string[] })
        .required,
    ).toEqual(["key", "pairs"]);
    expect(await call(defs, "scan_match", { key: qkey })).toMatch(
      /^Match refused:\n✗ `pairs` is required/,
    );
    expect(await call(defs, "scan_matches")).toMatch(/^MATCH QUESTION /);
    expect(await call(defs, "scan_match", { key: qkey, pairs: [{ old: oldFp, new: newFp }] })).toBe(
      "Settled: 1 matched (state kept), 0 fixed, 0 new.",
    );
    expect(await call(defs, "scan_matches")).toMatch(/^No match question is pending/);
  });
});

describe("the stage 2 tools", () => {
  it("suggestions name the usable lenses; a proposal shows its rows, pairs and cost; the start takes its key", async () => {
    const { defs, scan } = belt();
    const cal = await call(defs, "scan_preview");
    await call(defs, "scan_start", { key: /scan_start with key (\w+)/.exec(cal)![1]! });
    await scan.idle();

    const sugs = await call(defs, "scan_suggestions");
    expect(sugs).toMatch(/^No deep-lens suggestions stored/);
    expect(sugs).toMatch(/Stage 2 may run: .*pass-security \(light\|standard\|deep\)/);
    expect(sugs).toMatch(/pass-data-safety \(deep\)/);
    expect(sugs).not.toMatch(/pass-intent/);

    expect(
      await call(defs, "scan_stage2_propose", {
        rows: [{ lens: "pass-intent", files: ["app/a.py"], reason: "r" }],
      }),
    ).toMatch(/^Stage 2 proposal refused:\n✗ row-1: "pass-intent" is not a deep lens/);
    const proposal = await call(defs, "scan_stage2_propose", {
      rows: [
        { lens: "pass-security", files: ["app/a.py", "lib/b.py"], reason: "auth crosses both" },
      ],
    });
    expect(proposal).toMatch(
      /^STAGE 2 proposal at aaaaaaaaaaaa — 1 row\(s\) to run, estimate \$\d+\.\d\d \(the run stops hard there\); validator off\./,
    );
    expect(proposal).toMatch(
      /row-1: pass-security at standard over app \+ lib \(cross-module\) — 2 file\(s\) \+ 1 paired test\(s\)/,
    );
    expect(proposal).toMatch(/extrapolated from pass-scan/);
    expect(proposal).toMatch(/tests: lib\/tests\/test_b\.py/);
    const key = /scan_stage2_start with key (\w+)/.exec(proposal)![1]!;

    expect(await call(defs, "scan_stage2_start", { key: "nope" })).toMatch(
      /^Stage 2 start refused:\n✗ nope is not the latest/,
    );
    expect(await call(defs, "scan_stage2_start", { key })).toMatch(
      /^Stage 2 scan-\S+ started at aaaaaaaaaaaa: 1 row\(s\), hard stop/,
    );
    await scan.idle();
    const status = await call(defs, "scan_status");
    expect(status).toMatch(/\(stage 2\) at aaaaaaaaaaaa: COMPLETE — 1\/1 cases/);
    expect(status).toMatch(/- row-1 pass-security at standard \(app, lib\): done/);
    expect(status).toMatch(/3 file × lens read by stage 2/);
  });

  it("a narrowed start runs only the named runnable rows, stopped hard at their total — the same rule as the TUI click", async () => {
    const { defs, scan } = belt();
    const cal = await call(defs, "scan_preview");
    await call(defs, "scan_start", { key: /scan_start with key (\w+)/.exec(cal)![1]! });
    await scan.idle();

    const proposal = await call(defs, "scan_stage2_propose", {
      rows: [
        { lens: "pass-security", files: ["app/a.py"], reason: "auth" },
        { lens: "pass-concurrency", files: ["lib/b.py"], reason: "shared cache" },
      ],
    });
    expect(proposal).toMatch(/— 2 row\(s\) to run/);
    expect(proposal).toMatch(/only some rows: add rows/);
    const key = /scan_stage2_start with key (\w+)/.exec(proposal)![1]!;
    const stored = scan.stage2Proposal().proposal!;
    const row2 = stored.rows.find((r) => r.id === "row-2")!;
    expect(row2.estimate_usd).toBeLessThan(stored.cap_usd!);

    // Every bad subset is refused, and nothing starts.
    expect(await call(defs, "scan_stage2_start", { key, rows: ["row-9"] })).toMatch(
      /^Stage 2 start refused:\n✗ not a runnable row of the proposal: row-9/,
    );
    expect(await call(defs, "scan_stage2_start", { key, rows: [] })).toMatch(
      /^Stage 2 start refused:\n✗ every row is toggled off — keep at least one/,
    );
    expect(await call(defs, "scan_stage2_start", { key, rows: "row-2" })).toMatch(
      /^Stage 2 start refused:\n✗ `rows` must be a list/,
    );
    expect(scan.status().run!.mode).toBe("calibration");

    const started = await call(defs, "scan_stage2_start", { key, rows: ["row-2"] });
    expect(started).toMatch(
      new RegExp(
        `^Stage 2 scan-\\S+ started at aaaaaaaaaaaa: 1 row\\(s\\) of 2 \\(row-2\\), hard stop \\$${row2.estimate_usd.toFixed(2)}`,
      ),
    );
    await scan.idle();
    const run = scan.status().run!;
    expect(run.mode).toBe("stage2");
    expect(run.cases.map((c) => c.id)).toEqual(["row-2"]);
    expect(run.cap_usd).toBeCloseTo(row2.estimate_usd, 9);
  });

  // MUTATION: drop `strategy` from scan_stage2_propose's row schema — the
  // tool offers the chain lens with no way to name what its row requires,
  // and this fails.
  it("the proposal tool declares the chain lens's strategy, the one row field it requires", () => {
    const { defs } = belt();
    const propose = defs.find((d) => d.name === "scan_stage2_propose")!;
    const row = (
      propose.parameters as unknown as {
        properties: {
          rows: {
            items: { properties: Record<string, { enum?: string[]; description?: string }> };
          };
        };
      }
    ).properties.rows.items;
    expect(row.properties["strategy"]).toMatchObject({
      type: "string",
      enum: ["forward", "backward"],
    });
    expect(row.properties["strategy"]!.description).toContain("pass-sec-exploit-chain");
    expect(propose.description).toContain(
      "a pass-sec-exploit-chain row also names its strategy (forward or backward)",
    );
  });

  // MUTATION: count `run.cases` in stage2StartedLine — a row cut into line
  // ranges counts once per range, more rows than the proposal ran, and this
  // fails.
  it("a stage-2 receipt counts the rows that run, not the cases a row cut into line ranges runs as", () => {
    const run = {
      id: "scan-1",
      sha: SHA,
      cap_usd: 0.5,
      cases: [{ id: "row-1#1" }, { id: "row-1#2" }, { id: "row-3" }],
    } as unknown as ScanRun;
    expect(stage2StartedLine(run, 2, true)).toMatch(/: 2 row\(s\) of 2 \(row-1, row-3\), /);
    expect(stage2StartedLine(run, 3, false)).toMatch(/: 2 row\(s\), /);
  });

  it("the watcher polls for the TUI's click and stop, and stops when told", async () => {
    vi.useFakeTimers();
    try {
      const consumeStage2Request = vi.fn(async () => null);
      const consumeStopRequest = vi.fn(() => null);
      const stop = watchTuiRequests(
        { consumeStage2Request, consumeStopRequest } as unknown as ScanRunner,
        1000,
      );
      await vi.advanceTimersByTimeAsync(3000);
      expect(consumeStage2Request).toHaveBeenCalledTimes(3);
      expect(consumeStopRequest).toHaveBeenCalledTimes(3);
      stop();
      await vi.advanceTimersByTimeAsync(3000);
      expect(consumeStage2Request).toHaveBeenCalledTimes(3);
      expect(consumeStopRequest).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("renderFindings — the quality marks (scan-loop)", () => {
  const base = {
    fingerprint: "f".repeat(64),
    unit: "app",
    path: "app/a.py",
    start: 5,
    end: 5,
    lens: "pass-scan",
    kind: "bug",
    severity: "P3" as const,
    confidence: 0.9,
    claim: "c",
    evidence: null,
    fix: null,
    detail: null,
    state: "new" as const,
    validated: false,
    doubt: null,
    first_seen: { run: "r", sha: SHA, at: "t" },
    last_seen: { run: "r", sha: SHA, at: "t" },
    seen: 1,
  };

  it("names a reachability cap and an unquoted anchor; an older finding without the fields renders as before", () => {
    const out = renderFindings(
      [{ ...base, reachability: "contrived", capped_from: "P1", anchor_quoted: false }],
      1,
    );
    expect(out).toContain("P1→P3: contrived");
    expect(out).toContain("ANCHOR NOT QUOTED");
    expect(renderFindings([base], 1)).toBe(
      `- [P3] app/a.py:5 (app, bug, new, unvalidated) c [${"f".repeat(12)}]`,
    );
  });

  it("names a finding a re-read of unchanged code did not reproduce — still open", () => {
    const out = renderFindings(
      [{ ...base, not_reproduced: { count: 3, run: "scan-7", sha: SHA, at: "t" } }],
      1,
    );
    expect(out).toContain(
      "new, unvalidated, NOT REPRODUCED by 3 re-read(s) of unchanged code, latest scan-7) c",
    );
  });

  it("names a new finding that looks like a dismissed one, with the dismissal's reason; it sorts below its tier (scan-loop)", () => {
    const flag = { fingerprint: "7f".repeat(32), reason: "by design" };
    const out = renderFindings([{ ...base, resembles_dismissed: flag }], 1);
    expect(out).toContain(
      `unvalidated, LOOKS LIKE DISMISSED ${"7f".repeat(6)}: by design — not auto-dismissed) c`,
    );
    // Triaged: the resemblance is answered, and no longer shown.
    expect(
      renderFindings([{ ...base, state: "promoted" as const, resembles_dismissed: flag }], 1),
    ).not.toContain("LOOKS LIKE");
    const a = { ...base, fingerprint: "a".repeat(64), resembles_dismissed: flag };
    const b = { ...base, fingerprint: "b".repeat(64) };
    expect(byValidity([a, b]).map((f) => f.fingerprint)).toEqual([b.fingerprint, a.fingerprint]);
  });

  it("names a dismissed finding a re-scan no longer reports — kept dismissed (scan-loop)", () => {
    const out = renderFindings(
      [{ ...base, state: "dismissed" as const, unreported: { run: "scan-8", sha: SHA, at: "t" } }],
      1,
    );
    expect(out).toContain(
      `dismissed, unvalidated, no longer reported at ${SHA.slice(0, 12)} — kept dismissed) c`,
    );
  });
});
