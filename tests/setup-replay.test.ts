// The PR replay: one or two recent PRs reviewed with the OLD and
// the NEW repo profile, the cost stated before anything runs, the two
// reviews shown side by side.
//
// Asserted at the seams the spec names: the profiles the setup tools WROTE
// (and the baseline each write records) resolved through the real loaders
// into each side's `buildPassPlan` and `buildAgents` — the sides are the
// production `replaySides`, over a temp config home and this checkout's
// lens sources — and what the runner does with them, driven through a fake
// PR source and a fake case runner. The source's real git half is proven
// against a scratch repo at the end (git is the thing under test there).
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  renderComparison,
  renderPlans,
  renderReplayPreview,
  renderReplayStatus,
  replayToolDefinitions,
} from "../extensions/setup-replay.js";
import { renderApply } from "../extensions/setup.js";
import { SCAN_LEAF_TOOLS, VALIDATE_PASS } from "@quickchatai/pi-quickreview/src/include.js";
import { configHome, type InstallEnv } from "../src/install.js";
import { notYetTrackerSink, stateHomeFs } from "../src/setup/adapters.js";
import { PROFILE_BASELINES_FILE, readBaselines } from "../src/setup/baselines.js";
import type { CaseOutcome, CaseRunner, CaseSpec, Refusal } from "../src/setup/engine.js";
import { SetupEngine } from "../src/setup/engine.js";
import { CONCERN_NAMES, type Priority } from "../src/setup/interview.js";
import {
  compareFindings,
  parseUnifiedDiff,
  REFERENCE_BASIS,
  REPLAY_CAP_FACTOR,
  type ReplayFinding,
  type ReplayPr,
  type ReplayTree,
} from "../src/setup/replay.js";
import { REPLAY_AGENTS_DIR, REPLAY_HOME_DIR, replaySides } from "../src/setup/replaybuild.js";
import { normalizeKind } from "../src/setup/scan.js";
import {
  compareRun,
  ReplayRunner,
  validated,
  type ReplayPreview,
  type ReplayRun,
} from "../src/setup/replayrun.js";
import { gitReplaySource, parsePull, REPLAY_TREES_DIR } from "../src/setup/replaysource.js";
import type { ApplyResult } from "../src/setup/tuning.js";

const sandbox = join(import.meta.dirname, "..");
const fixtureToml = readFileSync(join(sandbox, "tests/fixtures/config.toml"), "utf8");

let dir: string;
let env: InstallEnv;
let now: Date;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "qcr-replay-"));
  env = {
    HOME: join(dir, "home"),
    XDG_CONFIG_HOME: join(dir, "xdg-config"),
    QCR_STATE_HOME: join(dir, "state"),
  };
  now = new Date("2026-09-29T10:00:00Z");
  liveConfig("");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function write(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

/** The live config (the full fixture), naming `profile` ("" = none). */
function liveConfig(profile: string): void {
  write(
    join(configHome(env), "config.toml"),
    fixtureToml.replace(/^profile = "".*$/m, `profile = ${JSON.stringify(profile)}`),
  );
}

const stateRoot = (): string => join(dir, "state");

function engine(): SetupEngine {
  return new SetupEngine({
    repo: {
      location: "/r",
      listFiles: () => [],
      read: () => null,
      lines: () => null,
      head: () => null,
    },
    state: stateHomeFs(stateRoot()),
    profiles: { root: sandbox, env },
    clock: () => now,
    memory: null,
    cases: { run: async () => ({ ok: false, reason: "no cases here" }) },
    tracker: notYetTrackerSink(),
    github: { get: async () => ({ ok: false, reason: "no network" }) },
  });
}

function answers(over: Record<string, Priority> = {}): Record<string, Priority> {
  return { ...Object.fromEntries(CONCERN_NAMES.map((c) => [c, "normal" as Priority])), ...over };
}

/** The interview's write, a minute after the last. */
function tune(over: Record<string, Priority>): ApplyResult {
  now = new Date(now.getTime() + 60_000);
  const r = engine().profileApply({
    profile: "acme",
    priorities: answers(over),
    goals: "a payments API",
    write: true,
  });
  if (!r.ok) throw new Error(`refused: ${(r as Refusal).errors.join("; ")}`);
  return r;
}

/** The live config with every tier unpinned: a built agent names no model,
 * so its case runs on the route, at the agent's level. */
function unpinnedTiers(): void {
  write(
    join(configHome(env), "config.toml"),
    fixtureToml
      .replace(/^"light" = .*$/m, '"light" = ":medium"')
      .replace(/^"standard" = .*$/m, '"standard" = ":medium"')
      .replace(/^"deep" = .*$/m, '"deep" = ":high"'),
  );
}

// ---- a fake PR, a fake runner ------------------------------------------------

const HEAD = "a".repeat(40);
const BASE = "b".repeat(40);
const PATCH =
  "@@ -1,2 +1,4 @@\n def check(t):\n-    return t\n+    if not t:\n+        raise ValueError\n+    return t\n";

function pr(n = 7): ReplayPr {
  return {
    number: n,
    title: "Harden token check",
    body: "Fixes the empty token path.",
    state: "closed",
    merged: true,
    head_sha: HEAD,
    base_sha: BASE,
    merge_commit_sha: null,
  };
}

/** The PR's tree in the temp dir: one auth file, its diff beside it. */
function tree(): ReplayTree {
  const root = join(dir, "tree");
  write(
    join(root, "svc/auth/token.py"),
    "def check(t):\n    if not t:\n        raise ValueError\n    return t\n",
  );
  const diffPath = join(dir, "pr.diff");
  const diff = `diff --git a/svc/auth/token.py b/svc/auth/token.py\n--- a/svc/auth/token.py\n+++ b/svc/auth/token.py\n${PATCH}`;
  write(diffPath, diff);
  return {
    sha: HEAD,
    base: BASE,
    root,
    diffPath,
    diffLines: diff.split("\n").length,
    files: parseUnifiedDiff(diff),
    lines: (p) => (p === "svc/auth/token.py" ? 4 : null),
  };
}

const FILE = "svc/auth/token.py";

function block(
  lens: string,
  items: Array<{ line: number; kind: string; severity: string; claim: string }>,
): string {
  if (items.length === 0) return `FINDINGS ${lens} PR#7 @${HEAD}\nNONE`;
  return [
    `FINDINGS ${lens} PR#7 @${HEAD}`,
    ...items.map(
      (i) =>
        `- path: ${FILE}\n  line: ${i.line}\n  kind: ${i.kind}\n  severity: ${i.severity}\n  claim: ${i.claim}`,
    ),
  ].join("\n");
}

interface Call {
  agentsDir: string;
  spec: CaseSpec;
}

/** Each lens answers by its name — the security lens says more when its
 * built body carries the profile's P0 ceiling (the tuning, as the leaf would
 * read it); the validator keeps every candidate but doubts the tests lens's. */
function fakeRunner(calls: Call[], cost: (spec: CaseSpec) => number | null = () => 0.0001) {
  return (agentsDir: string): CaseRunner => ({
    run: async (
      spec: CaseSpec,
      _signal: AbortSignal,
      onCost?: (spent: number) => void,
    ): Promise<CaseOutcome> => {
      calls.push({ agentsDir, spec });
      const c = cost(spec);
      if (c !== null) onCost?.(c);
      const lens = spec.agent.replace(/--.*$/, "");
      let output: string;
      if (lens === VALIDATE_PASS) {
        const part = spec.prompt
          .split("candidate finding(s):\n")[1]!
          .split("\n\nValidate every")[0]!;
        const items = part.split(/\n(?=- path:)|\n\n/).filter((x) => x.startsWith("- path:"));
        const kept = items.filter((x) => !/kind: tests/.test(x));
        const doubted = items.filter((x) => /kind: tests/.test(x));
        output = [
          `FINDINGS ${VALIDATE_PASS} PR#7 @${HEAD}`,
          ...kept,
          "DOUBTED",
          ...doubted.map(() => `- pass-tests ${FILE}:2 — refuted: the test already covers it`),
          "KILLED",
          "NONE",
        ].join("\n");
      } else if (lens === "pass-baseline") {
        output = block(lens, [
          {
            line: 2,
            kind: "correctness",
            severity: "P2",
            claim: "An empty token raises instead of returning a 401.",
          },
        ]);
      } else if (lens === "pass-security") {
        output = block(lens, [
          {
            line: 1,
            kind: "authz",
            severity: "P1",
            claim: "The check accepts any non-empty token.",
          },
          ...(readFileSync(join(agentsDir, `${spec.agent}.md`), "utf8").includes(
            "Severity ceiling for `pass-security`: `P0`",
          )
            ? [
                {
                  line: 4,
                  kind: "timing",
                  severity: "P2",
                  claim: "The comparison is not constant-time.",
                },
              ]
            : []),
        ]);
      } else if (lens === "pass-tests") {
        output = block(lens, [
          { line: 2, kind: "tests", severity: "P3", claim: "No test covers the empty token." },
        ]);
      } else output = block(lens, []);
      return { ok: true, output, cost_usd: c };
    },
  });
}

function runner(
  calls: Call[],
  cost?: (spec: CaseSpec) => number | null,
  transform?: (spec: CaseSpec, outcome: CaseOutcome) => CaseOutcome,
  treeOf: () => ReplayTree = tree,
): ReplayRunner {
  const state = stateHomeFs(stateRoot());
  return new ReplayRunner({
    state,
    clock: () => now,
    source: {
      pr: async (n) =>
        n === 404 ? { ok: false, reason: "GitHub answered 404" } : { ok: true, pr: pr(n) },
      open: () => ({ ok: true, tree: treeOf() }),
    },
    sides: (req) =>
      replaySides({ root: sandbox, env, stateRoot: stateRoot(), state, clock: () => now }, req),
    cases: (agentsDir) => {
      const inner = fakeRunner(calls, cost)(agentsDir);
      return {
        run: async (spec, signal, onCost) => {
          const result = await inner.run(spec, signal, onCost);
          return transform ? transform(spec, result) : result;
        },
      };
    },
    styleGuide: () => [],
    concurrency: 2,
  });
}

function previewOf(r: { ok: true; preview: ReplayPreview } | Refusal): ReplayPreview {
  if (!r.ok) throw new Error(`refused: ${r.errors.join("; ")}`);
  return r.preview;
}

async function ran(rr: ReplayRunner, key: string): Promise<ReplayRun> {
  const s = await rr.start({ key });
  if (!s.ok) throw new Error(`refused: ${s.errors.join("; ")}`);
  await rr.idle();
  return rr.status().run!;
}

// ---- baselines ------------------------------------------------------------------

describe("every profile write records the profile it replaces", () => {
  it("a write that creates the profile records that it did not exist and what the config named", () => {
    const r = tune({ security: "critical" });
    expect(r.baseline).toEqual({ id: r.commit!.id });
    const b = readBaselines(stateHomeFs(stateRoot()));
    if (b.state !== "ok") throw new Error(b.error);
    expect(b.baselines).toEqual([
      {
        id: r.commit!.id,
        taken_at: now.toISOString(),
        profile: "acme",
        existed: false,
        files: { "profile.toml": null },
        config_named: "",
      },
    ]);
  });

  it("a later write records the file as it was — and an unchanged write records nothing", () => {
    tune({ security: "critical" });
    const before = readFileSync(join(configHome(env), "profiles/acme/profile.toml"), "utf8");
    const second = tune({ security: "critical", tests: "ignore" });
    tune({ security: "critical", tests: "ignore" }); // nothing changes
    const b = readBaselines(stateHomeFs(stateRoot()));
    if (b.state !== "ok") throw new Error(b.error);
    expect(b.baselines).toHaveLength(2);
    expect(b.baselines[1]).toMatchObject({
      id: second.commit!.id,
      existed: true,
      files: { "profile.toml": before },
    });
  });

  it("a profile directory with no profile.toml yet exists: the write records it, and the old side is that profile", () => {
    const acme = join(configHome(env), "profiles", "acme");
    write(join(acme, "NOTES.md"), "an addenda-only profile\n");
    mkdirSync(join(acme, "addenda"), { recursive: true });
    liveConfig("acme");
    const r = tune({ security: "critical" });
    const b = readBaselines(stateHomeFs(stateRoot()));
    if (b.state !== "ok") throw new Error(b.error);
    expect(b.baselines[0]).toMatchObject({ id: r.commit!.id, existed: true });
    const sides = replaySides(
      {
        root: sandbox,
        env,
        stateRoot: stateRoot(),
        state: stateHomeFs(stateRoot()),
        clock: () => now,
      },
      { old: null, new_profile: null },
    );
    if (!sides.ok) throw new Error(sides.errors.join("; "));
    expect(sides.sides.old).toMatchObject({ profile: "acme", baseline: r.commit!.id });
    expect(sides.sides.old.cfg.lenses?.["pass-security"]).toBeUndefined();
  });

  it("an unreadable baselines file is never overwritten, and the write still lands", () => {
    write(join(stateRoot(), PROFILE_BASELINES_FILE), "{not json");
    const r = tune({ security: "critical" });
    expect(r.written).toBe(true);
    expect(r.baseline).toMatchObject({ error: expect.stringContaining("not recorded") });
    // …and the companion is TOLD, not left to find out at the replay's preview.
    expect(renderApply(r)).toContain("pass old explicitly");
    expect(renderApply(tune({ security: "critical", tests: "ignore" }))).not.toContain(
      "kept for a replay",
    );
    expect(readFileSync(join(stateRoot(), PROFILE_BASELINES_FILE), "utf8")).toBe("{not json");
  });
});

// ---- the sides -------------------------------------------------------------------

describe("the two sides resolve the way the daemon resolves a profile", () => {
  const state = () => stateHomeFs(stateRoot());
  const sides = (old: string | null = null, newProfile: string | null = null) =>
    replaySides(
      { root: sandbox, env, stateRoot: stateRoot(), state: state(), clock: () => now },
      { old, new_profile: newProfile },
    );

  it("a pending profile write's recovery instruction is passed on, not reported as 'no profile'", () => {
    tune({ security: "critical" });
    write(join(stateRoot(), "setup", "qcr-profile-write.json"), "{}\n");
    const r = sides();
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.errors.join(" ")).toContain("awaiting recovery");
    expect(r.errors.join(" ")).not.toContain("no profile to replay");
  });

  it("a pending profile write refuses a replay that names its profile outright, too", () => {
    tune({ security: "critical" });
    write(join(stateRoot(), "setup", "qcr-profile-write.json"), "{}\n");
    for (const r of [sides(null, "acme"), sides("profile:acme", "acme"), sides("none", "acme")]) {
      expect(r.ok).toBe(false);
      if (r.ok) return;
      expect(r.errors.join(" ")).toContain("awaiting recovery");
    }
  });

  it("an agent file that cannot be read says so; only a missing one is null", () => {
    tune({ security: "critical" });
    const r = sides();
    if (!r.ok) throw new Error(r.errors.join("; "));
    expect(r.sides.new.agentText("pass-no-such-agent")).toBeNull();
    const dir = join(r.sides.new.agentsDir, "pass-unreadable.md");
    mkdirSync(dir, { recursive: true });
    expect(() => r.sides.new.agentText("pass-unreadable")).toThrow(/pass-unreadable/);
  });

  it("by default: new = the profile setup wrote, old = what reviewed before its last write", () => {
    tune({ security: "critical" });
    const second = tune({ security: "critical", tests: "ignore" });
    const r = sides();
    if (!r.ok) throw new Error(r.errors.join("; "));
    expect(r.sides.new).toMatchObject({ profile: "acme", baseline: null });
    expect(r.sides.old).toMatchObject({ profile: "acme", baseline: second.commit!.id });
    // The old side is the profile BEFORE the second write: security still
    // critical, tests not yet ignored.
    expect(r.sides.old.cfg.lenses?.["pass-security"]).toMatchObject({ min_tier: "deep" });
    expect(r.sides.old.cfg.lenses?.["pass-tests"]).toBeUndefined();
    expect(r.sides.new.cfg.lenses?.["pass-tests"]).toEqual({ enabled: false });
    // The real profile is untouched by putting the old one back together.
    expect(readFileSync(join(configHome(env), "profiles/acme/profile.toml"), "utf8")).toContain(
      "[lenses.pass-tests]",
    );
  });

  it("putting the old profile back never writes through a linked profile directory into the live target", () => {
    // profiles/acme is a link into the operator's dotfiles (supported — see
    // setup-interview.test.ts); the writes land in dotfiles/acme.
    const linked = join(dir, "dotfiles", "acme");
    mkdirSync(linked, { recursive: true });
    mkdirSync(join(configHome(env), "profiles"), { recursive: true });
    symlinkSync(linked, join(configHome(env), "profiles", "acme"));
    tune({ security: "critical" });
    tune({ security: "critical", tests: "ignore" });
    const live = readFileSync(join(linked, "profile.toml"), "utf8");
    expect(live).toContain("[lenses.pass-tests]");
    const r = sides();
    if (!r.ok) throw new Error(r.errors.join("; "));
    expect(r.sides.old.cfg.lenses?.["pass-tests"]).toBeUndefined();
    // The live profile is untouched, and the new side still reads it.
    expect(readFileSync(join(linked, "profile.toml"), "utf8")).toBe(live);
    expect(r.sides.new.cfg.lenses?.["pass-tests"]).toEqual({ enabled: false });
  });

  it("…nor through a linked profiles/ directory as a whole", () => {
    const linked = join(dir, "dotfiles", "profiles");
    mkdirSync(linked, { recursive: true });
    mkdirSync(configHome(env), { recursive: true });
    symlinkSync(linked, join(configHome(env), "profiles"));
    tune({ security: "critical" });
    tune({ security: "critical", tests: "ignore" });
    const live = readFileSync(join(linked, "acme", "profile.toml"), "utf8");
    expect(live).toContain("[lenses.pass-tests]");
    const r = sides();
    if (!r.ok) throw new Error(r.errors.join("; "));
    expect(r.sides.old.cfg.lenses?.["pass-tests"]).toBeUndefined();
    expect(readFileSync(join(linked, "acme", "profile.toml"), "utf8")).toBe(live);
    expect(r.sides.new.cfg.lenses?.["pass-tests"]).toEqual({ enabled: false });
  });

  // MUTATION: copy profiles/ with a bare cpSync again in restoreBaseline — this fails.
  it("putting the old profile back keeps a style guide linked inside the profile resolving inside the copy", () => {
    const acme = join(configHome(env), "profiles", "acme");
    write(join(acme, "guides", "house.md"), "# House style\n\nKeep functions short.\n");
    symlinkSync(join("guides", "house.md"), join(acme, "style-guide.md"));
    write(
      join(acme, "profile.toml"),
      'extends = "default"\n\n[lenses.pass-style]\nguide = "style-guide.md"\n',
    );
    tune({ security: "critical" });
    tune({ security: "critical", tests: "ignore" });
    const r = sides();
    if (!r.ok) throw new Error(r.errors.join("; "));
    expect(r.sides.old.cfg.lenses?.["pass-tests"]).toBeUndefined();
    expect(r.sides.new.cfg.lenses?.["pass-tests"]).toEqual({ enabled: false });
  });

  it("a write that created the profile compares against what the config named then — here, none", () => {
    const first = tune({ security: "critical" });
    const r = sides();
    if (!r.ok) throw new Error(r.errors.join("; "));
    expect(r.sides.old).toMatchObject({ profile: "", baseline: first.commit!.id });
    expect(r.sides.old.cfg.lenses).toEqual({});
  });

  it("each side is its own read-only PR build: the profile's tuning in the new one alone, no scan-mode rule in either", () => {
    tune({ security: "critical" });
    const r = sides();
    if (!r.ok) throw new Error(r.errors.join("; "));
    const newSec = r.sides.new.agentText("pass-security--deep")!;
    expect(newSec).toContain("Severity ceiling for `pass-security`: `P0`");
    expect(r.sides.old.agentText("pass-security--deep")).not.toContain(
      "Severity ceiling for `pass-security`",
    );
    for (const side of ["old", "new"] as const) {
      const out = join(stateRoot(), REPLAY_AGENTS_DIR, side);
      for (const f of readdirSync(out)) {
        const text = readFileSync(join(out, f), "utf8");
        expect(/^tools:\s*(.*)$/m.exec(text)?.[1], f).toBe(SCAN_LEAF_TOOLS.join(", "));
        expect(text, f).not.toContain("Scan mode — there is no pull request");
      }
    }
    // A lens the profile does not touch builds to the same bytes on both sides.
    expect(r.sides.old.agentText("pass-baseline--standard")).toBe(
      r.sides.new.agentText("pass-baseline--standard"),
    );
  });

  it("each side builds its models the way the daemon does: a [models.pass_models] move included", () => {
    tune({ security: "critical" });
    const path = join(configHome(env), "config.toml");
    write(
      path,
      `${readFileSync(path, "utf8")}\n[models.pass_models]\n"pass-baseline" = "openai-codex/moved-model"\n`,
    );
    const r = sides();
    if (!r.ok) throw new Error(r.errors.join("; "));
    for (const side of ["old", "new"] as const)
      expect(
        /^model:\s*(.*)$/m.exec(r.sides[side].agentText("pass-baseline--standard")!)?.[1],
      ).toMatch(/^openai-codex\/moved-model/);
  });

  it("old may name a write, another profile, or none; anything else is refused with the choices", () => {
    const first = tune({ security: "critical" });
    tune({ security: "critical", tests: "ignore" });
    const byId = sides(first.commit!.id);
    expect(byId.ok && byId.sides.old.profile).toBe("");
    const other = sides("profile:minimal");
    expect(other.ok && other.sides.old).toMatchObject({ profile: "minimal", baseline: null });
    const none = sides("none");
    expect(none.ok && none.sides.old.profile).toBe("");
    const bad = sides("no-such-write");
    expect(bad.ok).toBe(false);
    expect(!bad.ok && bad.errors.join("\n")).toContain(first.commit!.id);
    const missing = sides("profile:nope");
    expect(!missing.ok && missing.errors.join("\n")).toContain("would not load");
    expect(sides("profile:../x").ok).toBe(false);
  });

  it("an earlier write by id unwinds every LATER write too — a file only a later write changed reads as before", () => {
    // Restoring only the named write's files would leave a style guide a
    // LATER write redrafted at its current text on the "old" side.
    now = new Date(now.getTime() + 60_000);
    const w = (over: Record<string, Priority>, guide?: string): ApplyResult => {
      now = new Date(now.getTime() + 60_000);
      const r = engine().profileApply({
        profile: "acme",
        priorities: answers(over),
        goals: "a payments API",
        write: true,
        ...(guide ? { style_guide: guide } : {}),
      });
      if (!r.ok) throw new Error((r as Refusal).errors.join("; "));
      return r;
    };
    w({ security: "critical" }, "# Guide v1\n");
    const second = w({ security: "critical", tests: "ignore" });
    w({ security: "critical", tests: "ignore" }, "# Guide v2\n");
    expect(readFileSync(join(configHome(env), "profiles/acme/style-guide.md"), "utf8")).toBe(
      "# Guide v2\n",
    );
    const r = sides(second.commit!.id);
    if (!r.ok) throw new Error(r.errors.join("; "));
    const home = join(stateRoot(), REPLAY_HOME_DIR, "profiles/acme");
    expect(readFileSync(join(home, "style-guide.md"), "utf8")).toBe("# Guide v1\n");
    expect(readFileSync(join(home, "profile.toml"), "utf8")).not.toContain("[lenses.pass-tests]");
  });

  it("with no write recorded and no profile, there is nothing to compare", () => {
    const r = sides();
    expect(!r.ok && r.errors[0]).toContain("no profile to replay");
    liveConfig("minimal");
    const r2 = sides();
    expect(!r2.ok && r2.errors.join("\n")).toContain('no write to profile "minimal" was recorded');
    const r3 = sides("none");
    expect(r3.ok && r3.sides.new.profile).toBe("minimal");
  });
});

// ---- the replay ------------------------------------------------------------------

describe("replay: cost first, subagents, side by side", () => {
  beforeEach(() => {
    tune({ security: "critical" });
    tune({ security: "critical", tests: "ignore" });
  });

  it("the preview plans each side as a round would, prices it, runs nothing — shared cases once", async () => {
    const calls: Call[] = [];
    const p = previewOf(await runner(calls).preview({ prs: [7], old: "none" }));
    expect(calls).toEqual([]);
    const plans = p.prs[0]!.plans;
    const row = (side: "old" | "new", lens: string) => plans[side].find((r) => r.lens === lens);
    // The profile's effect on the plan: the tests lens off; the security lens
    // (a risk pass, deep on both) built differently — its own case.
    expect(row("old", "pass-tests")).toBeDefined();
    expect(row("new", "pass-tests")).toBeUndefined();
    expect(row("new", "pass-security")!.tier).toBe("deep");
    expect(row("old", "pass-security")!.case).not.toBe(row("new", "pass-security")!.case);
    // A lens the profile does not touch is ONE case, planned on both sides.
    const base = p.cases.find((c) => c.lens === "pass-baseline")!;
    expect(base.sides.sort()).toEqual(["new", "old"]);
    expect(plans.old.find((r) => r.lens === "pass-baseline")!.case).toBe(
      plans.new.find((r) => r.lens === "pass-baseline")!.case,
    );
    expect(p.shared).toBeGreaterThan(0);
    // The cost: every case priced, the total and the hard cap stated.
    expect(p.cases.every((c) => c.estimate_usd > 0)).toBe(true);
    expect(p.estimate_usd).toBeCloseTo(
      p.cases.reduce((t, c) => t + c.estimate_usd, 0),
      3,
    );
    expect(p.cap_usd).toBeCloseTo(p.estimate_usd * REPLAY_CAP_FACTOR, 3);
    expect(p.rate_bases).toEqual([REFERENCE_BASIS]);
    const shown = renderReplayPreview(p);
    expect(shown).toContain(`Estimate $${p.estimate_usd.toFixed(2)}`);
    expect(shown).toContain(`key ${p.key}`);
    expect(shown).toContain("the same on both, run once");
  });

  it("each side plans with the threat model a round reads: its profile's, unless the repository keeps one at the base", async () => {
    write(
      join(configHome(env), "profiles", "acme", "threat-model.md"),
      "# Threat model\n\n## Entry points\n\n- `svc/auth/**` — the token check\n",
    );
    const fromModel = (rows: { lens: string; why?: string }[]): string[] =>
      rows.filter((r) => /threat-model/.test(r.why ?? "")).map((r) => r.lens);
    // The new side's profile has a threat model naming the changed file; the
    // old side (no profile) has none.
    const p = previewOf(await runner([]).preview({ prs: [7], old: "none" }));
    expect(fromModel(p.prs[0]!.plans.new)).not.toEqual([]);
    expect(fromModel(p.prs[0]!.plans.old)).toEqual([]);
    // The repository's own threat model wins over the profile's, on both
    // sides, as in a round: one naming nothing this PR touches plans nothing.
    const elsewhere = () => ({
      ...tree(),
      threatModel: "# Threat model\n\n## Entry points\n\n- `web/**` — the pages\n",
    });
    const q = previewOf(
      await runner([], undefined, undefined, elsewhere).preview({ prs: [7], old: "none" }),
    );
    expect(fromModel(q.prs[0]!.plans.new)).toEqual([]);
    const here = () => ({
      ...tree(),
      threatModel: "# Threat model\n\n## Entry points\n\n- `svc/**` — the service\n",
    });
    const r = previewOf(
      await runner([], undefined, undefined, here).preview({ prs: [7], old: "none" }),
    );
    expect(fromModel(r.prs[0]!.plans.old)).not.toEqual([]);
    expect(fromModel(r.prs[0]!.plans.new)).toEqual(fromModel(r.prs[0]!.plans.old));
  });

  it("start needs the preview's key, and refuses once anything moved since", async () => {
    const calls: Call[] = [];
    const rr = runner(calls);
    expect(await rr.start({})).toMatchObject({ ok: false });
    const p = previewOf(await rr.preview({ prs: [7], old: "none" }));
    expect(await rr.start({ key: "nope" })).toMatchObject({ ok: false });
    tune({ security: "important", tests: "ignore" }); // the profile moved
    const moved = await rr.start({ key: p.key });
    expect(!moved.ok && moved.errors[0]).toContain("changed since that preview");
    expect(calls).toEqual([]);
  });

  it("runs every case as a subagent from its side's build, then shows the two reviews side by side", async () => {
    const calls: Call[] = [];
    const rr = runner(calls);
    const p = previewOf(await rr.preview({ prs: [7], old: "none" }));
    const run = await ran(rr, p.key);
    expect(run.state).toBe("complete");
    // One call per case — the shared ones once — each from a side's build.
    expect(calls).toHaveLength(p.cases.length);
    const oldDir = join(stateRoot(), REPLAY_AGENTS_DIR, "old");
    const newDir = join(stateRoot(), REPLAY_AGENTS_DIR, "new");
    // The security lens differs by side, so each side's build runs its own.
    expect(
      calls
        .filter((c) => c.spec.agent === "pass-security--deep")
        .map((c) => c.agentsDir)
        .sort(),
    ).toEqual([newDir, oldDir]);
    expect(calls.find((c) => c.spec.agent.startsWith("pass-tests--"))!.agentsDir).toBe(oldDir);
    // The lens reads the tree and the diff file; the task never says which side.
    const task = calls.find((c) => c.spec.agent.startsWith("pass-baseline--"))!.spec.prompt;
    expect(task).toContain(join(dir, "tree"));
    expect(task).toContain(join(dir, "pr.diff"));
    expect(task).not.toMatch(/\bold\b|\bnew\b.*profile/);

    const [c] = compareRun(run);
    // Both found: the baseline finding (one shared case) and the auth finding.
    expect(c!.both.map((b) => [b.old!.lens, b.old!.severity, b.new!.severity])).toEqual([
      ["pass-security", "P1", "P1"],
      ["pass-baseline", "P2", "P2"],
    ]);
    // Only the old profile ran the tests lens — and its validator doubted it.
    expect(c!.old_only).toHaveLength(1);
    expect(c!.old_only[0]).toMatchObject({
      lens: "pass-tests",
      doubt: { word: "refuted" },
      validated: true,
    });
    // Only the new profile's deep security lens saw the timing problem.
    expect(c!.new_only.map((f) => [f.lens, f.kind])).toEqual([["pass-security", "timing"]]);
    expect(c!.cost.shared).toBeGreaterThan(0);

    const shown = renderReplayStatus(rr.status());
    expect(shown).toContain("COMPLETE");
    expect(shown).toContain("Both found (2)");
    expect(shown).toContain("Only the OLD profile (1)");
    expect(shown).toContain("MAY NOT BE VALID (refuted)");
    expect(shown).toContain("Only the NEW profile (1)");
  });

  it("keeps candidates unvalidated when the replay validator opened no PR code", async () => {
    const rr = runner([], undefined, (spec, outcome) =>
      spec.agent.startsWith(`${VALIDATE_PASS}--`)
        ? { ok: true, output: "FINDINGS pass-validate PR#7 @sha\nNONE", cost_usd: 0.001, reads: [] }
        : outcome,
    );
    const p = previewOf(await rr.preview({ prs: [7], old: "none" }));
    const run = await ran(rr, p.key);
    expect(run.cases.filter((c) => c.kind === "validate").every((c) => c.status === "failed")).toBe(
      true,
    );
    const compared = compareRun(run)[0]!;
    expect(compared.findings.new.length).toBeGreaterThan(0);
    expect(compared.findings.new.every((f) => !f.validated)).toBe(true);
  });

  // The PR findings grammar lets a lens omit `line:` for a finding it cannot
  // anchor to a changed line (prompts/pass-common.md): a finding about its
  // whole file, read, validated and compared as one — never a dropped item.
  // MUTATION: read the lens answer with parseScanAnswer in
  // ReplayRunner.runCase — the line-less finding is dropped, and this fails.
  it("a lens finding with no line is kept, validated and compared as one about its whole file", async () => {
    const calls: Call[] = [];
    const unanchored = `FINDINGS pass-baseline PR#7 @${HEAD}\n- path: ${FILE}\n  kind: design\n  severity: P2\n  claim: The module has no seam for a test.`;
    const rr = runner(calls, undefined, (spec, outcome) =>
      spec.agent.startsWith("pass-baseline--")
        ? { ok: true, output: unanchored, cost_usd: 0.0001 }
        : outcome,
    );
    const p = previewOf(await rr.preview({ prs: [7], old: "none" }));
    const run = await ran(rr, p.key);
    const lens = run.cases.find((c) => c.kind === "lens" && c.lens === "pass-baseline")!;
    expect(lens.dropped).toBe(0);
    expect(lens.findings).toMatchObject([{ path: FILE, start: null, end: null, kind: "design" }]);
    // The validator reads it with no line, and keeps it so.
    const task = calls.find((c) => c.spec.agent.startsWith(`${VALIDATE_PASS}--`))!.spec.prompt;
    expect(task).toContain(`- path: ${FILE}\n  kind: design\n`);
    const [c] = compareRun(run);
    expect(c!.both.map((b) => [b.new!.lens, b.new!.start, b.new!.validated])).toContainEqual([
      "pass-baseline",
      null,
      true,
    ]);
    // Both sides found it about the whole file: paired, one finding.
    expect(c!.both.filter((b) => b.new!.kind === "design")).toEqual([
      expect.objectContaining({
        old: expect.objectContaining({ start: null, lens: "pass-baseline", validated: true }),
      }),
    ]);
    expect(renderReplayStatus(rr.status())).toContain(
      `${FILE} [whole file] (pass-baseline, design) The module has no seam for a test.`,
    );
  });

  // `side: LEFT` puts a finding on the base side of the diff — a removed
  // line, whose number counts in the base file, not the head.
  // MUTATION: drop the side from the PR finding reader (parsePrFindings) —
  // the finding reaches the validator and the comparison as a head-side
  // line, and this fails.
  it("a finding on the base side of the diff keeps its side through the validator to the comparison", async () => {
    const calls: Call[] = [];
    const left = `FINDINGS pass-baseline PR#7 @${HEAD}\n- path: ${FILE}\n  line: 2\n  side: LEFT\n  kind: correctness\n  severity: P2\n  claim: The removed return was the only exit for an empty token.`;
    const rr = runner(calls, undefined, (spec, outcome) =>
      spec.agent.startsWith("pass-baseline--")
        ? { ok: true, output: left, cost_usd: 0.0001 }
        : outcome,
    );
    const p = previewOf(await rr.preview({ prs: [7], old: "none" }));
    const run = await ran(rr, p.key);
    const lens = run.cases.find((c) => c.kind === "lens" && c.lens === "pass-baseline")!;
    expect(lens.findings).toMatchObject([{ start: 2, end: 2, side: "LEFT" }]);
    const task = calls.find((c) => c.spec.agent.startsWith(`${VALIDATE_PASS}--`))!.spec.prompt;
    expect(task).toContain(`- path: ${FILE}\n  line: 2\n  side: LEFT\n`);
    const [c] = compareRun(run);
    expect(c!.both.find((b) => b.new!.lens === "pass-baseline")!.new).toMatchObject({
      side: "LEFT",
      validated: true,
    });
    expect(renderReplayStatus(rr.status())).toContain(
      `${FILE}:2 [base side] (pass-baseline, correctness)`,
    );
  });

  it("a validator that judges nothing fails its case — the side keeps its lenses' candidates, never an empty review", async () => {
    const calls: Call[] = [];
    const inner = fakeRunner(calls);
    const rr = new ReplayRunner({
      state: stateHomeFs(stateRoot()),
      clock: () => now,
      source: {
        pr: async (n) => ({ ok: true, pr: pr(n) }),
        open: () => ({ ok: true, tree: tree() }),
      },
      sides: (req) =>
        replaySides(
          {
            root: sandbox,
            env,
            stateRoot: stateRoot(),
            state: stateHomeFs(stateRoot()),
            clock: () => now,
          },
          req,
        ),
      cases: (agentsDir) => ({
        run: async (spec, signal, onCost) =>
          spec.agent.startsWith(`${VALIDATE_PASS}--`)
            ? { ok: true, output: "I could not finish the validation.", cost_usd: 0.0001 }
            : inner(agentsDir).run(spec, signal, onCost),
      }),
      styleGuide: () => [],
      concurrency: 2,
    });
    const p = previewOf(await rr.preview({ prs: [7], old: "none" }));
    const run = await ran(rr, p.key);
    const validations = run.cases.filter((c) => c.kind === "validate");
    expect(validations.length).toBeGreaterThan(0);
    for (const v of validations) {
      expect(v.status).toBe("failed");
      expect(v.error).toContain("no survivor, NONE, DOUBTED or KILLED");
      expect(v.killed ?? 0).toBe(0);
    }
    const [c] = compareRun(run);
    expect(c!.complete).toEqual({ old: false, new: false });
    expect(c!.findings.new.length).toBeGreaterThan(0);
    expect(c!.findings.new.every((f) => !f.validated)).toBe(true);
  });

  it("a lens answering with neither findings nor NONE fails its case — the side is incomplete, never a clean review", async () => {
    const calls: Call[] = [];
    const inner = fakeRunner(calls);
    const rr = new ReplayRunner({
      state: stateHomeFs(stateRoot()),
      clock: () => now,
      source: {
        pr: async (n) => ({ ok: true, pr: pr(n) }),
        open: () => ({ ok: true, tree: tree() }),
      },
      sides: (req) =>
        replaySides(
          {
            root: sandbox,
            env,
            stateRoot: stateRoot(),
            state: stateHomeFs(stateRoot()),
            clock: () => now,
          },
          req,
        ),
      cases: (agentsDir) => ({
        run: async (spec, signal, onCost) =>
          spec.agent.startsWith("pass-baseline--")
            ? { ok: true, output: "I could not finish.", cost_usd: 0.0001 }
            : inner(agentsDir).run(spec, signal, onCost),
      }),
      styleGuide: () => [],
      concurrency: 2,
    });
    const p = previewOf(await rr.preview({ prs: [7], old: "none" }));
    const run = await ran(rr, p.key);
    const baseline = run.cases.filter((c) => c.kind === "lens" && c.lens === "pass-baseline");
    expect(baseline.length).toBeGreaterThan(0);
    for (const b of baseline) {
      expect(b.status).toBe("failed");
      expect(b.error).toContain("no finding and no NONE line");
    }
    expect(run.state).not.toBe("complete");
    const [c] = compareRun(run);
    expect(c!.complete).toEqual({ old: false, new: false });
  });

  // A round's security-family task carries the threat model its row was
  // planned on (planner.ts `threat_model_excerpt`).
  // MUTATION: drop `threat_model` from the lens row in ReplayRunner.plan —
  // the family lens is planned from the threat model but never reads it, and
  // this fails.
  it("a security-family lens's task carries the threat model its side planned with", async () => {
    write(
      join(configHome(env), "profiles/acme/threat-model.md"),
      "# Threat model\n\n## Sinks\n\n- `svc/auth/**` — the token store\n",
    );
    const calls: Call[] = [];
    const rr = runner(calls);
    const p = previewOf(await rr.preview({ prs: [7], old: "none" }));
    const sinkRows = p.prs[0]!.plans.new.filter((r) => (r.why ?? "").includes("threat-model sink"));
    expect(sinkRows.length).toBeGreaterThan(0);
    await ran(rr, p.key);
    const task = calls.find((c) => c.spec.agent === sinkRows[0]!.agent)!.spec.prompt;
    expect(task).toContain("## Threat model");
    expect(task).toContain("Threat model: the install profile's `threat-model.md`");
    expect(task).toContain("`svc/auth/**` — the token store");
    // The old side (no profile) plans with none, and its tasks carry none.
    for (const row of p.prs[0]!.plans.old) {
      const call = calls.find((c) => c.spec.agent === row.agent);
      if (call) expect(call.spec.prompt).not.toContain("## Threat model");
    }
  });

  // The planner's post-discovery stage (planner.ts `post_plan`): the
  // chain's `compose` row runs after the wave, over the security leads it
  // found (templates.ts `renderChainNote`), and is validated with them.
  // MUTATION: plan only `pass_plan` in ReplayRunner.plan (drop the
  // `post_plan` rows) — the compose row is neither priced nor run, and this
  // fails.
  it("the chain's compose row is priced, runs after its side's discovery over the security leads, and is validated", async () => {
    const CHAIN = "pass-sec-exploit-chain";
    write(
      join(configHome(env), "profiles/acme/threat-model.md"),
      "# Threat model\n\n## Sinks\n\n- `svc/auth/**` — the token store\n",
    );
    const calls: Call[] = [];
    const isCompose = (spec: CaseSpec): boolean => spec.prompt.includes("Strategy: compose");
    const rr = runner(calls, undefined, (spec, outcome) =>
      isCompose(spec)
        ? {
            ...outcome,
            output: [
              `FINDINGS ${CHAIN} PR#7 @${HEAD}`,
              `- path: ${FILE}`,
              "  line: 1",
              "  kind: exploit-chain",
              "  severity: P1",
              "  claim: L1 then L2: any token reaches the session store.",
            ].join("\n"),
          }
        : outcome,
    );
    const p = previewOf(await rr.preview({ prs: [7], old: "none" }));
    const compose = p.prs[0]!.plans.new.find((r) => r.lens === CHAIN && r.strategy === "compose");
    expect(compose).toBeDefined();
    expect(p.cases.find((c) => c.id === compose!.case)!.estimate_usd).toBeGreaterThan(0);
    expect(renderReplayPreview(p)).toContain(`${CHAIN}:compose`);
    const run = await ran(rr, p.key);
    const at = calls.findIndex((c) => isCompose(c.spec));
    expect(at).toBeGreaterThan(-1);
    // After every discovery case; only validations after it.
    expect(calls.slice(at + 1).every((c) => c.spec.agent.startsWith(`${VALIDATE_PASS}--`))).toBe(
      true,
    );
    expect(calls[at]!.spec.prompt).toMatch(/\nCHAIN LEADS\nL1 svc\/auth\/token\.py:\d+ — /);
    expect(
      calls.some(
        (c) =>
          c.spec.agent.startsWith(`${VALIDATE_PASS}--`) &&
          c.spec.prompt.includes(`FINDINGS ${CHAIN} PR#7`),
      ),
    ).toBe(true);
    const [c] = compareRun(run);
    expect(c!.findings.new).toContainEqual(
      expect.objectContaining({ lens: CHAIN, kind: "exploit-chain", validated: true }),
    );

    // With no security lead the round does not launch it: done, free, unrun.
    const none: Call[] = [];
    const quiet = runner(none, undefined, (spec, outcome) => ({
      ...outcome,
      output: `FINDINGS ${spec.agent.replace(/--.*$/, "")} PR#7 @${HEAD}\nNONE`,
    }));
    const q = previewOf(await quiet.preview({ prs: [7], old: "none" }));
    const qrun = await ran(quiet, q.key);
    const qc = q.prs[0]!.plans.new.find((r) => r.strategy === "compose")!;
    expect(qrun.cases.find((x) => x.id === qc.case)).toMatchObject({
      status: "done",
      cost_usd: 0,
      findings: [],
    });
    expect(none.some((x) => isCompose(x.spec))).toBe(false);
  });

  // MUTATION: leave `c.dropped` unset on the failed-answer path in
  // ReplayRunner.runCase — items the lens wrote and the replay could not
  // read vanish, and this fails.
  it("a lens whose every item is unreadable fails its case and records what it dropped", async () => {
    const rr = runner([], undefined, (spec, outcome) =>
      spec.agent.startsWith("pass-baseline--")
        ? {
            ...outcome,
            output: `FINDINGS pass-baseline PR#7 @${HEAD}\n- kind: design\n  severity: P2\n  claim: No file named.`,
          }
        : outcome,
    );
    const p = previewOf(await rr.preview({ prs: [7], old: "none" }));
    const run = await ran(rr, p.key);
    const baseline = run.cases.find((c) => c.lens === "pass-baseline")!;
    expect(baseline.status).toBe("failed");
    expect(baseline.dropped).toBe(1);
    expect(baseline.error).toContain("1 item without a path or claim");
  });

  it("a case refused only while another's reservation is in flight is run once it settles — and the validators still run", async () => {
    // Cap $0.06; each lens and validator is estimated at ~$0.0056. The first
    // case costs $0.05 while the second is still in flight: the third does not
    // fit beside the second's reservation, but fits once it settles cheaply.
    const calls: Call[] = [];
    const base = fakeRunner(calls, () => 0.0001);
    let n = 0;
    const rr = new ReplayRunner({
      state: stateHomeFs(stateRoot()),
      clock: () => now,
      source: {
        pr: async (k) => ({ ok: true, pr: pr(k) }),
        open: () => ({ ok: true, tree: tree() }),
      },
      sides: (req) =>
        replaySides(
          {
            root: sandbox,
            env,
            stateRoot: stateRoot(),
            state: stateHomeFs(stateRoot()),
            clock: () => now,
          },
          req,
        ),
      cases: (agentsDir) => ({
        run: async (spec, signal, onCost) => {
          const k = ++n;
          if (k === 2) await new Promise((r) => setTimeout(r, 30));
          const out = await base(agentsDir).run(spec, signal, onCost);
          return k === 1 ? { ...out, cost_usd: 0.05 } : out;
        },
      }),
      styleGuide: () => [],
      concurrency: 2,
    });
    const p = previewOf(await rr.preview({ prs: [7], old: "none" }));
    expect(p.cap_usd).toBeCloseTo(0.06, 6);
    const run = await ran(rr, p.key);
    expect(run.cases.filter((c) => c.kind === "validate").map((c) => c.status)).toEqual([
      "done",
      "done",
    ]);
    expect(run.state).toBe("complete");
  });

  // A case in flight can report spending past its estimate before it ends.
  // MUTATION: reserve only the estimate of a case in flight in
  // ReplayRunner.drive's `within` (drop the reported spend) — the second lane
  // launches case after case beside it, and this fails.
  it("no case starts beside one in flight whose reported spend leaves too little of the cap", async () => {
    const calls: Call[] = [];
    const base = fakeRunner(calls, () => 0.0001);
    let n = 0;
    let big = 0;
    const rr = new ReplayRunner({
      state: stateHomeFs(stateRoot()),
      clock: () => now,
      source: {
        pr: async (k) => ({ ok: true, pr: pr(k) }),
        open: () => ({ ok: true, tree: tree() }),
      },
      sides: (req) =>
        replaySides(
          {
            root: sandbox,
            env,
            stateRoot: stateRoot(),
            state: stateHomeFs(stateRoot()),
            clock: () => now,
          },
          req,
        ),
      cases: (agentsDir) => ({
        run: async (spec, signal, onCost) => {
          const k = ++n;
          const tick = (): Promise<void> => new Promise((r) => setImmediate(r));
          if (k === 1) {
            // Once the second case is in flight: far past its estimate, still
            // under the cap — and still running when the second case ends
            // and its lane looks for the next one.
            await tick();
            onCost?.(big);
            await tick();
            await tick();
          } else if (k === 2) await tick();
          const out = await base(agentsDir).run(spec, signal, onCost);
          return k === 1 ? { ...out, cost_usd: big } : out;
        },
      }),
      styleGuide: () => [],
      concurrency: 2,
    });
    const p = previewOf(await rr.preview({ prs: [7], old: "none" }));
    const est = Math.max(...p.cases.map((c) => c.estimate_usd));
    big = p.cap_usd - est / 2;
    expect(p.cases.filter((c) => c.kind === "lens").length).toBeGreaterThan(3);
    const run = await ran(rr, p.key);
    expect(calls).toHaveLength(2);
    expect(run.state).toBe("capped");
  });

  // A validation over no candidates makes no model call and costs nothing.
  // MUTATION: reserve a validation's estimate whatever it reads in
  // ReplayRunner.drive's lane — the free validations never start, the run
  // ends capped with both sides incomplete, and this fails.
  it("a validation with nothing to validate runs though the cap has no room for its estimate", async () => {
    let n = 0;
    let lensCases = 0;
    let big = 0;
    const called: string[] = [];
    const rr = new ReplayRunner({
      state: stateHomeFs(stateRoot()),
      clock: () => now,
      source: {
        pr: async (k) => ({ ok: true, pr: pr(k) }),
        open: () => ({ ok: true, tree: tree() }),
      },
      sides: (req) =>
        replaySides(
          {
            root: sandbox,
            env,
            stateRoot: stateRoot(),
            state: stateHomeFs(stateRoot()),
            clock: () => now,
          },
          req,
        ),
      cases: () => ({
        run: async (spec, _signal, onCost) => {
          called.push(spec.agent);
          // Every lens finds nothing; the last one spends nearly the cap.
          const cost = ++n === lensCases ? big : 0.0001;
          onCost?.(cost);
          const lens = spec.agent.replace(/--.*$/, "");
          return { ok: true, output: `FINDINGS ${lens} PR#7 @${HEAD}\nNONE`, cost_usd: cost };
        },
      }),
      styleGuide: () => [],
      concurrency: 1,
    });
    const p = previewOf(await rr.preview({ prs: [7], old: "none" }));
    // The discovery cases: a compose row with no lead is never called.
    lensCases = p.cases.filter((c) => c.kind === "lens" && c.stage === undefined).length;
    const validations = p.cases.filter((c) => c.kind === "validate");
    expect(validations.length).toBeGreaterThan(0);
    big = p.cap_usd - lensCases * 0.0001 - 0.001;
    expect(big + Math.min(...validations.map((v) => v.estimate_usd))).toBeGreaterThan(p.cap_usd);
    const run = await ran(rr, p.key);
    expect(called.some((a) => a.startsWith(`${VALIDATE_PASS}--`))).toBe(false);
    expect(run.cases.filter((c) => c.kind === "validate").map((c) => c.status)).toEqual(
      validations.map(() => "done"),
    );
    expect(run.state).toBe("complete");
    expect(compareRun(run)[0]!.complete).toEqual({ old: true, new: true });
  });

  it("stops HARD at the cap: what is in flight is aborted, the rest never starts", async () => {
    const calls: Call[] = [];
    const rr = runner(calls, () => 100); // every case costs far past any estimate
    const p = previewOf(await rr.preview({ prs: [7], old: "none" }));
    const run = await ran(rr, p.key);
    expect(run.state).toBe("capped");
    expect(calls.length).toBeLessThan(p.cases.length);
    expect(run.cases.some((c) => c.status === "skipped")).toBe(true);
  });

  it("a background failure aborts every case still in flight — none goes on spending past the run", async () => {
    // One lane's store failure rejects the drive; the other lane's case must
    // not keep running, unaborted, after the run has settled.
    const real = stateHomeFs(stateRoot());
    let failing = false;
    const state = {
      ...real,
      location: real.location,
      write: (rel: string, text: string) => {
        if (failing) throw new Error("disk full");
        real.write(rel, text);
      },
    } as typeof real;
    let first = true;
    const aborted: boolean[] = [];
    const rr = new ReplayRunner({
      state,
      clock: () => now,
      source: {
        pr: async (n) => ({ ok: true, pr: pr(n) }),
        open: () => ({ ok: true, tree: tree() }),
      },
      sides: (req) =>
        replaySides(
          { root: sandbox, env, stateRoot: stateRoot(), state: real, clock: () => now },
          req,
        ),
      cases: () => ({
        run: async (spec: CaseSpec, signal: AbortSignal): Promise<CaseOutcome> => {
          if (first) {
            first = false;
            await new Promise((r) => setTimeout(r, 10));
            failing = true;
            return {
              ok: true,
              output: block(spec.agent.replace(/--.*$/, ""), []),
              cost_usd: 0.0001,
            };
          }
          await new Promise<void>((r) =>
            signal.aborted ? r() : signal.addEventListener("abort", () => r(), { once: true }),
          );
          aborted.push(signal.aborted);
          return { ok: false, reason: "stopped", cost_usd: 0 };
        },
      }),
      styleGuide: () => [],
      concurrency: 2,
    });
    const p = previewOf(await rr.preview({ prs: [7], old: "none" }));
    const s = await rr.start({ key: p.key });
    expect(s.ok).toBe(true);
    await rr.idle();
    await new Promise((r) => setTimeout(r, 0));
    expect(aborted).toEqual([true]);
  });

  it("a lens's relative read that opened the APP's file is not credited as reading the PR — and is said", async () => {
    const calls: Call[] = [];
    const base = fakeRunner(calls);
    const rr = new ReplayRunner({
      state: stateHomeFs(stateRoot()),
      clock: () => now,
      source: {
        pr: async (n) => ({ ok: true, pr: pr(n) }),
        open: () => ({ ok: true, tree: tree() }),
      },
      sides: (req) =>
        replaySides(
          {
            root: sandbox,
            env,
            stateRoot: stateRoot(),
            state: stateHomeFs(stateRoot()),
            clock: () => now,
          },
          req,
        ),
      cases: (agentsDir) => ({
        run: async (spec, signal, onCost) => {
          const out = await base(agentsDir).run(spec, signal, onCost);
          if (!out.ok) return out;
          // The runner reports reads RESOLVED against its cwd (the app root):
          // the baseline lens named `svc/auth/token.py` relatively, so it
          // opened the app's copy; every other lens opened the worktree's.
          const reads = spec.agent.startsWith("pass-baseline--")
            ? ["/workspace/svc/auth/token.py"]
            : [join(dir, "tree", FILE), join(dir, "pr.diff")];
          return { ...out, reads };
        },
      }),
      styleGuide: () => [],
      concurrency: 2,
    });
    const run = await ran(rr, previewOf(await rr.preview({ prs: [7], old: "none" })).key);
    const baseline = run.cases.find((c) => c.agent.startsWith("pass-baseline--"))!;
    expect(baseline.reads).toEqual({ pr: 0, elsewhere: 1 });
    // It read none of the PR: not a finished review, whatever it answered.
    expect(baseline).toMatchObject({
      status: "failed",
      error: expect.stringMatching(/opened none of PR #7's files/),
    });
    const other = run.cases.find(
      (c) => c.kind === "lens" && !c.agent.startsWith("pass-baseline--"),
    )!;
    expect(other.reads).toEqual({ pr: 2, elsewhere: 0 });
    expect(run.problems.filter((p) => p.includes("outside PR #7's worktree"))).toEqual([
      expect.stringMatching(
        /pass-baseline — read none of PR #7's files: 1 file read opened outside PR #7's worktree \(\/workspace\/svc\/auth\/token\.py\)/,
      ),
    ]);
  });

  it("a lens that made no file read at all is no finished review: its side reads incomplete", async () => {
    const calls: Call[] = [];
    const base = fakeRunner(calls);
    const rr = new ReplayRunner({
      state: stateHomeFs(stateRoot()),
      clock: () => now,
      source: {
        pr: async (n) => ({ ok: true, pr: pr(n) }),
        open: () => ({ ok: true, tree: tree() }),
      },
      sides: (req) =>
        replaySides(
          {
            root: sandbox,
            env,
            stateRoot: stateRoot(),
            state: stateHomeFs(stateRoot()),
            clock: () => now,
          },
          req,
        ),
      cases: (agentsDir) => ({
        run: async (spec, signal, onCost) => {
          const out = await base(agentsDir).run(spec, signal, onCost);
          if (!out.ok) return out;
          return {
            ...out,
            reads: spec.agent.startsWith("pass-baseline--") ? [] : [join(dir, "tree", FILE)],
          };
        },
      }),
      styleGuide: () => [],
      concurrency: 2,
    });
    const run = await ran(rr, previewOf(await rr.preview({ prs: [7], old: "none" })).key);
    const baseline = run.cases.filter((c) => c.agent.startsWith("pass-baseline--"));
    expect(baseline.length).toBeGreaterThan(0);
    for (const c of baseline)
      expect(c).toMatchObject({
        status: "failed",
        error: expect.stringMatching(/opened none of PR #7's files \(0 file-read calls/),
      });
    expect(compareRun(run)[0]!.complete).toEqual({ old: false, new: false });
  });

  it("a finished replay prices the next preview from what it measured", async () => {
    const rr = runner([], () => 0.5);
    const p = previewOf(await rr.preview({ prs: [7], old: "none" }));
    await ran(rr, previewOf(await rr.preview({ prs: [7], old: "none" })).key);
    const again = previewOf(await rr.preview({ prs: [7], old: "none" }));
    expect(
      again.rate_bases.some((b) => b.startsWith("measured on this install's last replay")),
    ).toBe(true);
    expect(again.key).not.toBe(p.key);
  });

  // The shipped config pins no tier, so a built agent carries no `model:`
  // line: its case is keyed by the route it runs on, at the agent's level.
  // MUTATION: key a case by `modelOf(text)` alone in the planner
  // (src/setup/replayrun.ts, drop `caseModelSpec`) - an unpinned tier's case
  // has no key, no rate is ever learned, and this fails.
  it("on unpinned tiers a case is keyed by the route it runs on, and its measured rate prices the next preview", async () => {
    unpinnedTiers();
    const over = (route?: () => { spec: string } | undefined): ReplayRunner => {
      const state = stateHomeFs(stateRoot());
      return new ReplayRunner({
        state,
        clock: () => now,
        source: {
          pr: async (n) => ({ ok: true, pr: pr(n) }),
          open: () => ({ ok: true, tree: tree() }),
        },
        sides: (req) =>
          replaySides({ root: sandbox, env, stateRoot: stateRoot(), state, clock: () => now }, req),
        cases: fakeRunner([], () => 0.5),
        styleGuide: () => [],
        concurrency: 2,
        ...(route ? { route } : {}),
      });
    };
    // With no route nothing names the model: no key, and the reference stands.
    const bare = over();
    const unkeyed = await ran(bare, previewOf(await bare.preview({ prs: [7], old: "none" })).key);
    expect(unkeyed.cases.map((c) => c.model)).toEqual(unkeyed.cases.map(() => null));
    expect(previewOf(await bare.preview({ prs: [7], old: "none" })).rate_bases).toEqual([
      REFERENCE_BASIS,
    ]);

    const rr = over(() => ({ spec: "north/large-3" }));
    const first = previewOf(await rr.preview({ prs: [7], old: "none" }));
    expect(first.rate_bases).toEqual([REFERENCE_BASIS]);
    const run = await ran(rr, first.key);
    expect(run.cases.length).toBeGreaterThan(0);
    // the route's spec at the agent's own level: what the child pi is handed
    for (const c of run.cases) expect(c.model, c.agent).toMatch(/^north\/large-3:[a-z]+$/);
    const again = previewOf(await rr.preview({ prs: [7], old: "none" }));
    expect(
      again.rate_bases.filter((b) =>
        /^measured on this install's last replay \(\d+ case\(s\) with north\/large-3:/.test(b),
      ).length,
    ).toBeGreaterThan(0);
  });

  // The companion's model can move while a replay runs in the background.
  // MUTATION: hand the case runner no planned route in ReplayRunner.runCase
  // (`this.ports.cases(job.agentsDir, undefined)`) — a case started after the
  // move runs on another model than the one its rate is keyed by, and this fails.
  it("every case runs on the route the run was planned on, though the route moves mid-run", async () => {
    unpinnedTiers();
    let current = "north/large-3";
    const handed: Array<string | undefined> = [];
    const state = stateHomeFs(stateRoot());
    const rr = new ReplayRunner({
      state,
      clock: () => now,
      source: {
        pr: async (n) => ({ ok: true, pr: pr(n) }),
        open: () => ({ ok: true, tree: tree() }),
      },
      sides: (req) =>
        replaySides({ root: sandbox, env, stateRoot: stateRoot(), state, clock: () => now }, req),
      cases: (agentsDir, route) => {
        handed.push(route?.spec);
        current = "south/pro-5"; // the companion's session moved to another model
        return fakeRunner([])(agentsDir);
      },
      route: () => ({ spec: current }),
      styleGuide: () => [],
      concurrency: 1,
    });
    const run = await ran(rr, previewOf(await rr.preview({ prs: [7], old: "none" })).key);
    expect(handed.length).toBeGreaterThan(1);
    expect(handed).toEqual(handed.map(() => "north/large-3"));
    for (const c of run.cases) expect(c.model, c.agent).toMatch(/^north\/large-3:[a-z]+$/);
  });

  // Two unmeasured models price alike (the tier's reference rate), so the
  // estimate cannot tell them apart.
  // MUTATION: drop `j.state.model` from the plan key in ReplayRunner.plan —
  // the preview's key still starts the run on the other model, and this fails.
  it("a preview's key no longer starts the replay once the model its cases run on moved", async () => {
    unpinnedTiers();
    let current = "north/large-3";
    const calls: Call[] = [];
    const state = stateHomeFs(stateRoot());
    const rr = new ReplayRunner({
      state,
      clock: () => now,
      source: {
        pr: async (n) => ({ ok: true, pr: pr(n) }),
        open: () => ({ ok: true, tree: tree() }),
      },
      sides: (req) =>
        replaySides({ root: sandbox, env, stateRoot: stateRoot(), state, clock: () => now }, req),
      cases: fakeRunner(calls),
      route: () => ({ spec: current }),
      styleGuide: () => [],
      concurrency: 2,
    });
    const p = previewOf(await rr.preview({ prs: [7], old: "none" }));
    current = "south/pro-5"; // the companion's model moved; the price did not
    const moved = previewOf(await rr.preview({ prs: [7], old: "none" }));
    expect(moved.estimate_usd).toBe(p.estimate_usd);
    expect(moved.key).not.toBe(p.key);
    // the stored preview is the moved one now: re-preview on the first model
    current = "north/large-3";
    const again = previewOf(await rr.preview({ prs: [7], old: "none" }));
    expect(again.key).toBe(p.key);
    current = "south/pro-5";
    const refused = await rr.start({ key: p.key });
    expect(!refused.ok && refused.errors[0]).toContain("changed since that preview");
    expect(calls).toEqual([]);
  });

  // pi counts a call of a model it has no list price for at $0.
  // MUTATION: drop `notePrice(model)` from the planner — the preview promises
  // a HARD stop over cases no cap can stop, and this fails.
  it("promises no dollar stop over cases on a model pi has no price for", async () => {
    unpinnedTiers();
    const over = (priced: (spec: string) => boolean | undefined): ReplayRunner => {
      const state = stateHomeFs(stateRoot());
      return new ReplayRunner({
        state,
        clock: () => now,
        source: {
          pr: async (n) => ({ ok: true, pr: pr(n) }),
          open: () => ({ ok: true, tree: tree() }),
        },
        sides: (req) =>
          replaySides({ root: sandbox, env, stateRoot: stateRoot(), state, clock: () => now }, req),
        cases: fakeRunner([], () => 0),
        route: () => ({ spec: "north/large-3" }),
        priced,
        styleGuide: () => [],
        concurrency: 2,
      });
    };
    const free = over((spec) => !spec.startsWith("north/"));
    const p = previewOf(await free.preview({ prs: [7], old: "none" }));
    expect(p.unpriced_models.length).toBeGreaterThan(0);
    for (const m of p.unpriced_models) expect(m).toMatch(/^north\/large-3:[a-z]+$/);
    const shown = renderReplayPreview(p);
    expect(shown).not.toContain("stops HARD");
    expect(shown).toContain(`NO DOLLAR STOP for the cases on ${p.unpriced_models.join(", ")}`);
    const tools = new Map(replayToolDefinitions(free).map((t) => [t.name, t]));
    const started = await tools.get("setup_replay_start")!.execute("1", { key: p.key });
    const said = started.content.map((c) => (c.type === "text" ? c.text : "")).join("");
    expect(said).toContain("no dollar stop for the cases on");
    expect(said).not.toContain("hard stop");
    await free.idle();
    expect(renderReplayStatus(free.status())).toContain("no dollar stop for the cases on");
    // A model pi prices, or one it cannot say of, keeps the stop.
    for (const priced of [() => true, () => undefined]) {
      const paid = previewOf(await over(priced).preview({ prs: [7], old: "none" }));
      expect(paid.unpriced_models).toEqual([]);
      expect(renderReplayPreview(paid)).toContain(`It stops HARD at $${paid.cap_usd.toFixed(2)}`);
    }
  });

  // pi's $0 for a model it has no price for is no price at all.
  // MUTATION: keep the runner's cost for a case on an unpriced model in
  // ReplayRunner.runCase (drop the `unpricedModel` check) — those cases read
  // as free, spend nothing against the cap, and this fails.
  it("a case on a model pi has no price for costs UNKNOWN, counted at its estimate — never free", async () => {
    unpinnedTiers();
    const state = stateHomeFs(stateRoot());
    const rr = new ReplayRunner({
      state,
      clock: () => now,
      source: {
        pr: async (n) => ({ ok: true, pr: pr(n) }),
        open: () => ({ ok: true, tree: tree() }),
      },
      sides: (req) =>
        replaySides({ root: sandbox, env, stateRoot: stateRoot(), state, clock: () => now }, req),
      cases: fakeRunner([], () => 0),
      route: () => ({ spec: "north/large-3" }),
      priced: (spec) => !spec.startsWith("north/"),
      styleGuide: () => [],
      concurrency: 2,
    });
    const p = previewOf(await rr.preview({ prs: [7], old: "none" }));
    expect(p.unpriced_models.length).toBeGreaterThan(0);
    const run = await ran(rr, p.key);
    const ranCases = run.cases.filter((c) => c.started_at !== null);
    expect(ranCases.length).toBeGreaterThan(0);
    for (const c of ranCases) expect(c.cost_usd, c.id).toBeNull();
    expect(run.unpriced_cases).toBe(ranCases.length);
    expect(run.spent_usd).toBeCloseTo(
      ranCases.reduce((t, c) => t + c.estimate_usd, 0),
      3,
    );
    const [c] = compareRun(run);
    expect(c!.cost).toEqual({ old: null, new: null, shared: null });
    expect(renderReplayStatus(rr.status())).not.toContain("$0.00");
  });

  it("refuses more than two PRs, a PR GitHub will not give, and a second start while one runs", async () => {
    const rr = runner([]);
    expect(await rr.preview({ prs: [1, 2, 3] })).toMatchObject({ ok: false });
    expect(await rr.preview({ prs: [] })).toMatchObject({ ok: false });
    expect(await rr.preview({ prs: [7, 7] })).toMatchObject({ ok: false });
    const gone = await rr.preview({ prs: [404], old: "none" });
    expect(!gone.ok && gone.errors[0]).toContain("PR #404");
    const p = previewOf(await rr.preview({ prs: [7], old: "none" }));
    const s = await rr.start({ key: p.key });
    expect(s.ok).toBe(true);
    expect(await rr.start({ key: p.key })).toMatchObject({ ok: false });
    expect(await rr.preview({ prs: [7], old: "none" })).toMatchObject({ ok: false });
    await rr.idle();
  });

  it("refuses a preview while a start is planning shared trees and agents", async () => {
    const rr = runner([]);
    const p = previewOf(await rr.preview({ prs: [7], old: "none" }));
    const starting = rr.start({ key: p.key });
    const competing = await rr.preview({ prs: [8], old: "none" });
    expect(competing.ok).toBe(false);
    expect((await starting).ok).toBe(true);
    await rr.idle();
  });

  it("two starts issued together launch one run: the second is refused while the first plans", async () => {
    const rr = runner([]);
    const p = previewOf(await rr.preview({ prs: [7], old: "none" }));
    const [a, b] = await Promise.all([rr.start({ key: p.key }), rr.start({ key: p.key })]);
    expect([a.ok, b.ok]).toEqual([true, false]);
    expect(!b.ok && b.errors[0]).toMatch(/already starting/);
    await rr.idle();
  });

  it("the companion's tools: preview states the cost, start takes its key, status shows the comparison", async () => {
    const rr = runner([]);
    const tools = new Map(replayToolDefinitions(rr).map((t) => [t.name, t]));
    expect([...tools.keys()]).toEqual([
      "setup_replay_preview",
      "setup_replay_start",
      "setup_replay_status",
      "setup_replay_stop",
    ]);
    const text = (r: { content: Array<{ text?: string }> }): string =>
      r.content.map((c) => c.text ?? "").join("");
    const pv = await tools.get("setup_replay_preview")!.execute("1", { prs: [7], old: "none" });
    const key = (pv.details as { preview: { key: string } }).preview.key;
    expect(text(pv)).toContain("It stops HARD at");
    const started = await tools.get("setup_replay_start")!.execute("2", { key });
    expect(text(started)).toContain("started");
    await rr.idle();
    expect(text(await tools.get("setup_replay_status")!.execute("3", {}))).toContain(
      "Only the NEW profile",
    );
    expect(text(await tools.get("setup_replay_stop")!.execute("4", {}))).toContain("refused");
  });
});

// ---- the rules -------------------------------------------------------------------

describe("replay rules", () => {
  const f = (over: Partial<ReplayFinding>): ReplayFinding => ({
    path: "a.py",
    start: 10,
    end: 10,
    kind: "bug",
    severity: "P2",
    confidence: null,
    reachability: null,
    capped_from: null,
    claim: "c",
    evidence: null,
    fix: null,
    detail: null,
    lens: "pass-baseline",
    doubt: null,
    validated: false,
    ...over,
  });

  it("a shared cost the runner could not price reads UNKNOWN, never vanishes", () => {
    const c = {
      pr: 7,
      title: "t",
      findings: { old: [], new: [] },
      complete: { old: true, new: true },
      both: [],
      old_only: [],
      new_only: [],
    };
    const sides = {
      old: { profile: "", basis: "b", baseline: null },
      new: { profile: "acme", basis: "b", baseline: null },
    };
    expect(renderComparison({ ...c, cost: { old: 1, new: 2, shared: null } }, sides)).toContain(
      "+ unknown shared",
    );
    expect(renderComparison({ ...c, cost: { old: 1, new: 2, shared: 0 } }, sides)).not.toContain(
      "shared",
    );
  });

  // MUTATION: head both lists "Only the … profile" whatever `complete` says
  // in renderComparison — an unfinished side's gaps read as the other
  // profile's exclusive finds, and this fails.
  it("an unmatched finding is no side's own while the other side's review is incomplete", () => {
    const sides = {
      old: { profile: "", basis: "b", baseline: null },
      new: { profile: "acme", basis: "b", baseline: null },
    };
    const c = {
      pr: 7,
      title: "t",
      findings: { old: [f({})], new: [f({ start: 40, end: 40 })] },
      both: [],
      old_only: [f({})],
      new_only: [f({ start: 40, end: 40 })],
      cost: { old: 1, new: 2, shared: 0 },
    };
    const whole = renderComparison({ ...c, complete: { old: true, new: true } }, sides);
    expect(whole).toContain("Only the OLD profile (1):");
    expect(whole).toContain("Only the NEW profile (1):");
    const newCut = renderComparison({ ...c, complete: { old: true, new: false } }, sides);
    expect(newCut).not.toContain("Only the OLD profile");
    expect(newCut).toContain(
      "Found by the OLD profile, not by the NEW one, whose review is INCOMPLETE (1):",
    );
    expect(newCut).toContain("Only the NEW profile (1):");
    const oldCut = renderComparison({ ...c, complete: { old: false, new: true } }, sides);
    expect(oldCut).toContain("Only the OLD profile (1):");
    expect(oldCut).toContain(
      "Found by the NEW profile, not by the OLD one, whose review is INCOMPLETE (1):",
    );
  });

  it("pairs the same finding across sides within a few lines; never one finding twice", () => {
    const r = compareFindings(
      [f({ start: 10, end: 10 }), f({ path: "b.py" })],
      [f({ start: 12, end: 12, severity: "P1" }), f({ start: 11, end: 11 }), f({ path: "c.py" })],
    );
    expect(r.both).toHaveLength(1);
    expect(r.both[0]!.new!.severity).toBe("P1");
    expect(r.old_only.map((x) => x.path)).toEqual(["b.py"]);
    expect(r.new_only.map((x) => x.path).sort()).toEqual(["a.py", "c.py"]);
  });

  // A lens that writes no `kind:` is read as `unclassified`: that names no
  // class, so it pairs only within its own lens.
  // MUTATION: compare kinds with `a.kind === b.kind` alone in sameFinding —
  // two lenses' unclassified findings pair under "Both found", and this fails.
  it("a finding with no kind shares a class with nothing: only its own lens pairs it", () => {
    // The kind a finding with no `kind:` line is read with.
    const unkinded = (lens: string, start: number): ReplayFinding =>
      f({ kind: normalizeKind(undefined), lens, start, end: start });
    expect(
      compareFindings([unkinded("pass-security", 10)], [unkinded("pass-tests", 11)]).both,
    ).toHaveLength(0);
    expect(
      compareFindings([unkinded("pass-security", 10)], [unkinded("pass-security", 11)]).both,
    ).toHaveLength(1);
    expect(
      compareFindings([f({ lens: "pass-security" })], [f({ lens: "pass-tests" })]).both,
    ).toHaveLength(1);
  });

  // MUTATION: drop the side check from sameFinding — a base-side line pairs
  // with the head-side line of the same number, and this fails.
  it("a base-side finding and a head-side one at the same line number are different code", () => {
    expect(compareFindings([f({ side: "LEFT" })], [f({})]).both).toHaveLength(0);
    expect(
      compareFindings([f({ side: "LEFT" })], [f({ side: "LEFT", start: 11, end: 11 })]).both,
    ).toHaveLength(1);
    // No side written is the head side, the grammar's default.
    expect(compareFindings([f({ side: "RIGHT" })], [f({})]).both).toHaveLength(1);
  });

  // MUTATION: drop the side check from survivorSource — the survivor naming
  // RIGHT claims the base-side candidate on the same line, and this fails.
  it("a survivor naming its side stands for the candidate on that side; one naming none keeps its candidate's", () => {
    const cands = [
      f({ side: "LEFT", start: 2, end: 2 }),
      f({ lens: "pass-security", start: 2, end: 2 }),
    ];
    const v = validated(
      "FINDINGS pass-validate PR#1 @x\n- path: a.py\n  line: 2\n  side: RIGHT\n  kind: bug\n  severity: P2\n  claim: one\n- path: a.py\n  line: 2\n  kind: bug\n  severity: P2\n  claim: two",
      "/t",
      cands,
    );
    expect(v.findings.map((x) => [x.claim, x.lens, x.side ?? null])).toEqual([
      ["one", "pass-security", "RIGHT"],
      ["two", "pass-baseline", "LEFT"],
    ]);
    expect([v.kept, v.killed]).toEqual([2, 0]);
  });

  // MUTATION: in linesMeet (packages/pi-plugin/src/scan/scan.ts) let a range
  // meet a finding with no line — a whole-file finding pairs with a line of
  // the same file, and this fails.
  it("a finding about its whole file pairs only with another about its whole file", () => {
    const whole = f({ start: null, end: null });
    const r = compareFindings([whole], [f({ start: 2, end: 2 }), whole]);
    expect(r.both).toEqual([{ old: whole, new: whole }]);
    expect(r.new_only).toEqual([f({ start: 2, end: 2 })]);
  });

  it("a validator's answer keeps survivors under their lens, marks doubts, and counts the killed", () => {
    const cands = [
      f({ lens: "pass-security", kind: "authz", start: 3, end: 3 }),
      f({ start: 20, end: 20 }),
      f({ path: "b.py", start: 5, end: 5 }),
    ];
    const v = validated(
      "FINDINGS pass-validate PR#1 @x\n- path: a.py\n  line: 3\n  kind: authz\n  severity: P1\n  claim: kept\nDOUBTED\n- pass-baseline a.py:20 — unverifiable: cannot see the caller\nKILLED\n- b.py:5 duplicate",
      "/t",
      cands,
    );
    expect(v.findings.map((x) => [x.lens, x.severity, x.doubt?.word ?? null])).toEqual([
      ["pass-security", "P1", null],
      ["pass-baseline", "P2", "unverifiable"],
    ]);
    expect([v.kept, v.doubted, v.killed]).toEqual([1, 1, 1]);
  });

  it("a doubt is attributed to the candidate of the lens it names", () => {
    const cands = [
      f({ lens: "pass-security", start: 20, end: 20 }),
      f({ lens: "pass-baseline", start: 20, end: 20 }),
    ];
    const v = validated(
      "FINDINGS pass-validate PR#1 @x\nNONE\nDOUBTED\n- pass-baseline a.py:20 — unverifiable: cannot see the caller",
      "/t",
      cands,
    );
    expect(v.findings.map((x) => [x.lens, x.doubt?.word ?? null])).toEqual([
      ["pass-baseline", "unverifiable"],
    ]);
  });

  // A candidate about its whole file has no line to hold: a doubt naming a
  // line goes to the candidate whose lines hold it, and to the whole-file one
  // only when none there does.
  // MUTATION: let `near` in validated() meet a candidate with no line — the
  // whole-file candidate, first in the list, takes the doubt meant for line
  // 20, and this fails.
  it("a doubt naming a line goes to the candidate holding it before one about the whole file", () => {
    const whole = f({ start: null, end: null, claim: "whole" });
    const at20 = f({ start: 20, end: 20, claim: "at 20" });
    const v = validated(
      "FINDINGS pass-validate PR#1 @x\nNONE\nDOUBTED\n- pass-baseline a.py:20 — unverifiable: cannot see the caller\n- pass-baseline a.py:7 — unverifiable: nothing at that line",
      "/t",
      [whole, at20],
    );
    expect(v.findings.map((x) => [x.claim, x.doubt?.word ?? null])).toEqual([
      ["at 20", "unverifiable"],
      ["whole", "unverifiable"],
    ]);
    expect(v.killed).toBe(0);
  });

  it("a validity veto written under KILLED is a doubt, kept — only other kills drop", () => {
    const cands = [f({ start: 20, end: 20 }), f({ path: "b.py", start: 5, end: 5 })];
    const v = validated(
      "FINDINGS pass-validate PR#1 @x\nNONE\nKILLED\n- pass-baseline a.py:20 — refuted: the caller checks it\n- b.py:5 duplicate",
      "/t",
      cands,
    );
    expect(v.findings.map((x) => [x.path, x.doubt?.word ?? null])).toEqual([["a.py", "refuted"]]);
    expect([v.kept, v.doubted, v.killed]).toEqual([0, 1, 1]);
  });

  it("a validator's prose that judges nothing kills nothing", () => {
    const v = validated("I could not finish the validation.", "/t", [f({}), f({ path: "b.py" })]);
    expect(v).toMatchObject({ answered: false, findings: [], killed: 0 });
  });

  it("reads a unified diff into the files API's shape", () => {
    const diff = [
      "diff --git a/x.py b/x.py",
      "index 1..2 100644",
      "--- a/x.py",
      "+++ b/x.py",
      "@@ -1 +1,2 @@",
      "-a",
      "+b",
      "+c",
      "diff --git a/new.py b/new.py",
      "new file mode 100644",
      "--- /dev/null",
      "+++ b/new.py",
      "@@ -0,0 +1 @@",
      "+n",
      "diff --git a/old.py b/moved.py",
      "similarity index 100%",
      "rename from old.py",
      "rename to moved.py",
      "diff --git a/img.png b/img.png",
      "deleted file mode 100644",
      "Binary files a/img.png and /dev/null differ",
      "",
    ].join("\n");
    expect(parseUnifiedDiff(diff)).toEqual([
      {
        filename: "x.py",
        additions: 2,
        deletions: 1,
        status: "modified",
        patch: "@@ -1 +1,2 @@\n-a\n+b\n+c",
      },
      {
        filename: "new.py",
        additions: 1,
        deletions: 0,
        status: "added",
        patch: "@@ -0,0 +1 @@\n+n",
      },
      {
        filename: "moved.py",
        additions: 0,
        deletions: 0,
        status: "renamed",
        previous_filename: "old.py",
      },
      { filename: "img.png", additions: 0, deletions: 0, status: "removed" },
    ]);
  });

  it("a binary file whose name contains ' and ' keeps its real path", () => {
    const diff = [
      "diff --git a/foo and bar.png b/foo and bar.png",
      "index 1111111..2222222 100644",
      "Binary files a/foo and bar.png and b/foo and bar.png differ",
      "",
    ].join("\n");
    expect(parseUnifiedDiff(diff).map((f) => f.filename)).toEqual(["foo and bar.png"]);
  });

  it("a path's own trailing space survives; only git's tab after it goes", () => {
    const diff = [
      "diff --git a/notes  b/notes ",
      "--- a/notes \t",
      "+++ b/notes \t",
      "@@ -1 +1 @@",
      "-a",
      "+b",
      "",
    ].join("\n");
    expect(parseUnifiedDiff(diff).map((f) => f.filename)).toEqual(["notes "]);
  });

  it("reads GitHub's pull answer, and refuses one without a head or base", () => {
    const ok = parsePull(3, {
      number: 3,
      title: "t",
      body: null,
      state: "closed",
      merged_at: "2026-09-01T00:00:00Z",
      merge_commit_sha: "c".repeat(40),
      head: { sha: HEAD },
      base: { sha: BASE },
    });
    expect(ok).toEqual({
      ok: true,
      pr: {
        number: 3,
        title: "t",
        body: "",
        state: "closed",
        merged: true,
        head_sha: HEAD,
        base_sha: BASE,
        merge_commit_sha: "c".repeat(40),
      },
    });
    expect(parsePull(3, { number: 3, head: {}, base: { sha: BASE } }).ok).toBe(false);
    expect(parsePull(3, { number: 4, head: { sha: HEAD }, base: { sha: BASE } }).ok).toBe(false);
  });
});

// ---- the real source, on git -----------------------------------------------------

describe("gitReplaySource (a scratch git repo — git is the thing under test)", () => {
  let repo: string;
  const git = (...args: string[]): string =>
    execFileSync(
      "git",
      [
        "-C",
        repo,
        "-c",
        "user.name=t",
        "-c",
        "user.email=t@t",
        "-c",
        "commit.gpgsign=false",
        ...args,
      ],
      { encoding: "utf8" },
    ).trim();

  beforeEach(() => {
    repo = join(dir, "repo");
    mkdirSync(repo, { recursive: true });
    git("init", "-q");
    write(join(repo, "app/a.py"), "one\ntwo\n");
    git("add", "-A");
    git("commit", "-qm", "base");
  });

  const github = (data: Record<string, unknown>) => ({
    get: async (path: string) => ({ ok: true as const, data: { ...data, path } }),
  });

  it("asks GitHub for the PR on the configured repo only, GET-only through the reader", async () => {
    const seen: string[] = [];
    const src = gitReplaySource({
      github: { get: async (p) => (seen.push(p), { ok: false, reason: "404" }) },
      repo: () => "acme/app",
      repoRoot: repo,
      stateRoot: stateRoot(),
    });
    expect(await src.pr(5)).toEqual({ ok: false, reason: "404" });
    expect(seen).toEqual(["/repos/acme/app/pulls/5"]);
    const bad = gitReplaySource({
      github: github({}),
      repo: "",
      repoRoot: repo,
      stateRoot: stateRoot(),
    });
    expect((await bad.pr(5)).ok).toBe(false);
  });

  it("refuses with the cause when the config cannot be read, not a bad repo name", async () => {
    const src = gitReplaySource({
      github: github({}),
      repo: () => {
        throw new Error("ENOENT: no config");
      },
      repoRoot: repo,
      stateRoot: stateRoot(),
    });
    const r = await src.pr(5);
    expect(r.ok).toBe(false);
    expect(r.ok ? "" : r.reason).toContain("ENOENT: no config");
    expect(r.ok ? "" : r.reason).not.toContain("is not owner/name");
  });

  it("materialises the head's tree and writes the diff against the merge base", () => {
    const base = git("rev-parse", "HEAD");
    git("checkout", "-qb", "feature");
    write(join(repo, "app/a.py"), "one\ntwo\nthree\n");
    write(join(repo, "app/b.py"), "b\n");
    git("add", "-A");
    git("commit", "-qm", "feature");
    const head = git("rev-parse", "HEAD");
    git("checkout", "-q", "-");
    write(join(repo, "app/c.py"), "base moved\n");
    git("add", "-A");
    git("commit", "-qm", "base moves on");
    const src = gitReplaySource({
      github: github({}),
      repo: "acme/app",
      repoRoot: repo,
      stateRoot: stateRoot(),
    });
    const opened = src.open({ ...pr(), head_sha: head, base_sha: git("rev-parse", "HEAD") }, []);
    if (!opened.ok) throw new Error(opened.reason);
    const t = opened.tree;
    expect(t.base).toBe(base);
    expect(t.root).toBe(join(stateRoot(), REPLAY_TREES_DIR, head));
    expect(readFileSync(join(t.root, "app/a.py"), "utf8")).toBe("one\ntwo\nthree\n");
    expect(existsSync(join(t.root, "app/c.py"))).toBe(false);
    expect(t.files.map((x) => [x.filename, x.status, x.additions])).toEqual([
      ["app/a.py", "modified", 1],
      ["app/b.py", "added", 1],
    ]);
    expect(readFileSync(t.diffPath, "utf8")).toContain("+three");
    expect(t.lines("app/a.py")).toBe(3);
  });

  it("reads the repository's threat model at the base — never the head's — and none when the base keeps none", () => {
    const src = gitReplaySource({
      github: github({}),
      repo: "acme/app",
      repoRoot: repo,
      stateRoot: stateRoot(),
    });
    const branch = (name: string, edit: () => void): string => {
      git("checkout", "-qb", name);
      edit();
      git("add", "-A");
      git("commit", "-qm", name);
      const head = git("rev-parse", "HEAD");
      git("checkout", "-q", "-");
      return head;
    };
    const plain = branch("plain", () => write(join(repo, "app/b.py"), "b\n"));
    const none = src.open({ ...pr(), head_sha: plain, base_sha: git("rev-parse", "HEAD") }, []);
    if (!none.ok) throw new Error(none.reason);
    expect(none.tree.threatModel).toBeNull();
    write(join(repo, ".qcr/threat-model.md"), "## Entry points\n\n- `app/**` — base\n");
    git("add", "-A");
    git("commit", "-qm", "threat model");
    const head = branch("feature", () => {
      write(join(repo, ".qcr/threat-model.md"), "## Entry points\n\n- `lib/**` — head\n");
      write(join(repo, "app/c.py"), "c\n");
    });
    const opened = src.open({ ...pr(), head_sha: head, base_sha: git("rev-parse", "HEAD") }, []);
    if (!opened.ok) throw new Error(opened.reason);
    expect(opened.tree.threatModel).toBe("## Entry points\n\n- `app/**` — base\n");
  });

  it("a non-ASCII or quoted path in the diff is the tree's own filename", () => {
    git("checkout", "-qb", "feature");
    write(join(repo, "app/café.py"), "x\n");
    write(join(repo, 'app/say "hi".py'), "y\n");
    git("add", "-A");
    git("commit", "-qm", "names");
    const head = git("rev-parse", "HEAD");
    git("checkout", "-q", "-");
    const src = gitReplaySource({
      github: github({}),
      repo: "acme/app",
      repoRoot: repo,
      stateRoot: stateRoot(),
    });
    const opened = src.open({ ...pr(), head_sha: head, base_sha: git("rev-parse", "HEAD") }, []);
    if (!opened.ok) throw new Error(opened.reason);
    const names = opened.tree.files.map((f) => f.filename).sort();
    expect(names).toEqual(["app/café.py", 'app/say "hi".py'].sort());
    for (const n of names) expect(opened.tree.lines(n)).toBe(1);
  });

  it("two PRs from one head into different bases each keep their own diff", () => {
    const main = git("rev-parse", "HEAD");
    git("checkout", "-qb", "feature");
    write(join(repo, "app/a.py"), "one\ntwo\nfirst\n");
    git("commit", "-qam", "feature 1");
    const f1 = git("rev-parse", "HEAD");
    write(join(repo, "app/a.py"), "one\ntwo\nfirst\nsecond\n");
    git("commit", "-qam", "feature 2");
    const head = git("rev-parse", "HEAD");
    // A second base that already holds the first feature commit.
    git("checkout", "-qb", "release", f1);
    write(join(repo, "app/r.py"), "release\n");
    git("add", "-A");
    git("commit", "-qm", "release");
    const release = git("rev-parse", "HEAD");
    const src = gitReplaySource({
      github: github({}),
      repo: "acme/app",
      repoRoot: repo,
      stateRoot: stateRoot(),
    });
    const a = src.open({ ...pr(), number: 1, head_sha: head, base_sha: main }, [head]);
    const b = src.open({ ...pr(), number: 2, head_sha: head, base_sha: release }, [head]);
    if (!a.ok || !b.ok) throw new Error("not opened");
    expect(a.tree.diffPath).not.toBe(b.tree.diffPath);
    expect(readFileSync(a.tree.diffPath, "utf8")).toContain("+first");
    expect(readFileSync(b.tree.diffPath, "utf8")).not.toContain("+first");
    expect(readFileSync(b.tree.diffPath, "utf8")).toContain("+second");
  });

  it("falls back to the merge commit when the head is gone, and refuses when neither is here", () => {
    write(join(repo, "app/a.py"), "squashed\n");
    git("commit", "-qam", "squash-merged PR");
    const merge = git("rev-parse", "HEAD");
    const src = gitReplaySource({
      github: github({}),
      repo: "acme/app",
      repoRoot: repo,
      stateRoot: stateRoot(),
    });
    const gone = "d".repeat(40);
    const opened = src.open(
      { ...pr(), head_sha: gone, base_sha: gone, merge_commit_sha: merge },
      [],
    );
    if (!opened.ok) throw new Error(opened.reason);
    expect(opened.tree.sha).toBe(merge);
    expect(opened.tree.base).toBe(git("rev-parse", "HEAD^"));
    const missing = src.open(
      { ...pr(), head_sha: gone, base_sha: gone, merge_commit_sha: null },
      [],
    );
    expect(!missing.ok && missing.reason).toContain("pull it on the host");
  });

  it("a head whose base the checkout lacks is read as it landed when its merge commit is here", () => {
    git("checkout", "-qb", "feature");
    write(join(repo, "app/a.py"), "one\ntwo\nthree\n");
    git("commit", "-qam", "feature");
    const head = git("rev-parse", "HEAD");
    git("checkout", "-q", "-");
    git("merge", "-q", "--no-ff", "-m", "merge feature", "feature");
    const merge = git("rev-parse", "HEAD");
    const src = gitReplaySource({
      github: github({}),
      repo: "acme/app",
      repoRoot: repo,
      stateRoot: stateRoot(),
    });
    const gone = "e".repeat(40);
    const opened = src.open(
      { ...pr(), head_sha: head, base_sha: gone, merge_commit_sha: merge },
      [],
    );
    if (!opened.ok) throw new Error(opened.reason);
    expect(opened.tree.sha).toBe(merge);
    expect(opened.tree.base).toBe(git("rev-parse", "HEAD^1"));
    expect(opened.tree.files.map((x) => x.filename)).toEqual(["app/a.py"]);
    const noMerge = src.open(
      { ...pr(), head_sha: head, base_sha: gone, merge_commit_sha: null },
      [],
    );
    expect(!noMerge.ok && noMerge.reason).toContain("no base to diff");
  });

  it("a base that already contains the head diffs the merge commit, never the head against itself", () => {
    git("checkout", "-qb", "feature");
    write(join(repo, "app/a.py"), "one\ntwo\nthree\n");
    git("commit", "-qam", "feature");
    const head = git("rev-parse", "HEAD");
    git("checkout", "-q", "-");
    git("merge", "-q", "--no-ff", "-m", "merge feature", "feature");
    const merge = git("rev-parse", "HEAD");
    const src = gitReplaySource({
      github: github({}),
      repo: "acme/app",
      repoRoot: repo,
      stateRoot: stateRoot(),
    });
    const opened = src.open(
      { ...pr(), head_sha: head, base_sha: merge, merge_commit_sha: merge },
      [],
    );
    if (!opened.ok) throw new Error(opened.reason);
    expect(opened.tree.sha).toBe(merge);
    expect(opened.tree.base).toBe(git("rev-parse", "HEAD^1"));
    expect(opened.tree.files.map((x) => x.filename)).toEqual(["app/a.py"]);
    const noMerge = src.open(
      { ...pr(), head_sha: head, base_sha: merge, merge_commit_sha: null },
      [],
    );
    expect(noMerge.ok).toBe(false);
    expect(!noMerge.ok && noMerge.reason).toContain("already contains the head");
  });
});

describe("plan row prices", () => {
  it("counts distinct cases even when their displayed prices are equal", async () => {
    tune({ security: "critical" });
    const pr = previewOf(await runner([]).preview({ prs: [7], old: "none" })).prs[0]!;
    const row = pr.plans.old[0]!;
    const distinct = {
      ...pr,
      plans: { old: [{ ...row, case: "old-case" }], new: [{ ...row, case: "new-case" }] },
    };
    expect(renderPlans(distinct, () => "$0.10")).toContain("$0.10 + $0.10");
    expect(
      renderPlans({ ...distinct, plans: { old: [row], new: [row] } }, () => "$0.10"),
    ).not.toContain("$0.10 + $0.10");
  });
});
