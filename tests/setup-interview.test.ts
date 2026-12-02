// The setup interview's tuning: the priority→settings table
// (src/setup/interview.ts), the profile write/validate tools over it
// (src/setup/tuning.ts + profile.ts, driven through SetupEngine), the commit
// hand-off (src/setup/configcommit.ts) and the pin proposals.
//
// What is asserted is external behaviour at the seams the spec names: what a
// profile the tools WROTE makes the plan (`buildPassPlan`) and the built
// agents (`buildAgents`) do — the same resolution wire.ts runs at boot — and
// what the engine writes and returns. The config home is a temp dir; the one
// git repo (`processProfileCommits`) is a scratch repo, git being the thing
// under test there.
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseConfig, type Config } from "../src/config.js";
import { ALL_PASSES, buildPassPlan } from "../src/dispatch.js";
import { NONE_ECOSYSTEM } from "@quickchatai/pi-quickreview/src/ecosystem.js";
import type { PrFileEntry } from "../src/github.js";
import { PASS_ADDENDA, buildAgents } from "@quickchatai/pi-quickreview/src/include.js";
import { configHome, homeProfileLookup, type InstallEnv } from "../src/install.js";
import {
  applyProfileTuning,
  lensModelOverrides,
  lensTuningAddenda,
} from "@quickchatai/pi-quickreview/src/lenstuning.js";
import type { MemoryEntry, MemoryOp, MemoryStore } from "../src/memory/store.js";
import {
  loadProfileAddenda,
  loadProfileLensTuning,
} from "@quickchatai/pi-quickreview/src/profiles.js";
import { DIGEST_KIND, DIGEST_VERSION, type ReviewHistoryDigest } from "../src/reviewhistory.js";
import { notYetTrackerSink, stateHomeFs } from "../src/setup/adapters.js";
import {
  processProfileCommits,
  profileContentHash,
  refusePath,
  type GitRun,
} from "../src/setup/configcommit.js";
import { SetupEngine, type Refusal } from "../src/setup/engine.js";
import {
  CONCERNS,
  CONCERN_NAMES,
  lensDecisions,
  parsePriorities,
  PRIORITY_SETTINGS,
  type Priority,
} from "../src/setup/interview.js";
import { HISTORY_DIGEST_FILE } from "../src/setup/history.js";
import { describeSummary, editLensTables } from "../src/setup/profile.js";
import { PIN_PROPOSALS_FILE, parsePinProposals } from "../src/setup/pins.js";
import { INTERVIEW_FILE, type ApplyResult } from "../src/setup/tuning.js";

// A rename between two directories fails as it does across filesystems
// (EXDEV) while `crossDevice.on`: the scratch dir under the temp dir and the
// config home's `.git` need not share one. Everything else is the real fs.
const crossDevice = vi.hoisted(() => ({ on: false }));
vi.mock("node:fs", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs")>();
  const path = await import("node:path");
  return {
    ...real,
    renameSync: (from: string, to: string): void => {
      if (crossDevice.on && path.dirname(String(from)) !== path.dirname(String(to)))
        throw Object.assign(
          new Error(`EXDEV: cross-device link not permitted, rename '${from}' -> '${to}'`),
          { code: "EXDEV" },
        );
      real.renameSync(from, to);
    },
  };
});

const sandbox = join(import.meta.dirname, "..");
const fixture: Config = parseConfig(
  readFileSync(resolve(sandbox, "tests/fixtures/config.toml"), "utf8"),
);

let dir: string;
let env: InstallEnv;
let now = new Date("2026-09-29T10:00:00Z");

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "qcr-interview-"));
  env = {
    HOME: join(dir, "home"),
    XDG_CONFIG_HOME: join(dir, "xdg-config"),
    QCR_STATE_HOME: join(dir, "state"),
  };
  now = new Date("2026-09-29T10:00:00Z");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const home = (): string => configHome(env);
const profileDir = (name: string): string => join(home(), "profiles", name);

function write(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

/** The live config, naming `profile` ("" = none). */
function liveConfig(profile: string): void {
  write(
    join(home(), "config.toml"),
    `dry_run = true\n\n[review]\nprofile = ${JSON.stringify(profile)}\n`,
  );
}

function fakeMemory(entries: MemoryEntry[]): MemoryStore {
  return {
    read: async () => entries,
    search: async () => entries,
    apply: async (_op: MemoryOp) => ({
      ok: false,
      message: "the tools under test never write memory",
    }),
  };
}

function engine(
  memory: MemoryStore | null = null,
  state = stateHomeFs(join(dir, "state")),
): SetupEngine {
  return new SetupEngine({
    repo: {
      location: "/r",
      listFiles: () => [],
      read: () => null,
      lines: () => null,
      head: () => null,
    },
    state,
    profiles: { root: sandbox, env },
    clock: () => now,
    memory,
    cases: { run: async () => ({ ok: false, reason: "no cases here" }) },
    tracker: notYetTrackerSink(),
    github: { get: async () => ({ ok: false, reason: "no network" }) },
  });
}

/** Every concern at `normal`, then the overrides. */
function answers(over: Record<string, Priority> = {}): Record<string, Priority> {
  return { ...Object.fromEntries(CONCERN_NAMES.map((c) => [c, "normal" as Priority])), ...over };
}

function applied(r: ApplyResult | Refusal): ApplyResult {
  if (!r.ok) throw new Error(`refused: ${r.errors.join("; ")}`);
  return r;
}

/** The config a daemon naming `name` reviews with — wire.ts's overlay. */
function tuned(name: string): Config {
  const cfg = structuredClone(fixture);
  cfg.review.profile = name;
  return applyProfileTuning(cfg, loadProfileLensTuning(sandbox, name, homeProfileLookup(env)));
}

function agents(cfg: Config): Map<string, string> {
  const out = mkdtempSync(join(tmpdir(), "qcr-interview-build-"));
  try {
    const built = buildAgents(join(sandbox, "agents"), out, {
      root: sandbox,
      tiers: cfg.models.tiers,
      riskPasses: cfg.models.risk_passes,
      validateTier: cfg.models.validate_tier,
      models: lensModelOverrides(cfg.models, cfg.lenses),
      addenda: [
        ...PASS_ADDENDA,
        ...loadProfileAddenda(sandbox, cfg.review.profile, homeProfileLookup(env)),
        ...lensTuningAddenda(cfg.lenses),
      ],
    });
    return new Map(built.map((b) => [b.name, readFileSync(b.output, "utf8")]));
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
}

const file = (filename: string, patch = "+x = 1\n"): PrFileEntry => ({
  filename,
  additions: 5,
  deletions: 0,
  status: "modified",
  patch,
});
const AUTH = [file("svc/auth/token.py", "+def check(t): return t\n")];
const plan = (cfg: Config, files: PrFileEntry[]) =>
  buildPassPlan(cfg, files, undefined, NONE_ECOSYSTEM);
const row = (cfg: Config, files: PrFileEntry[], lens: string) =>
  plan(cfg, files).pass_plan.find((p) => p.lens === lens);
const modelOf = (bytes: string | undefined): string | undefined =>
  /^model:\s*(.+)$/m.exec(bytes ?? "")?.[1];

// ---- the table ------------------------------------------------------------------

describe("the priority → settings table", () => {
  it("is the one table: critical blocks at full strength, ignore switches off, normal is the shipped behaviour", () => {
    expect(PRIORITY_SETTINGS).toEqual({
      critical: { enabled: true, min_tier: "deep", effort: "high", max_severity: "P0" },
      important: { enabled: true, min_tier: "standard", effort: "medium" },
      normal: {},
      ignore: { enabled: false },
    });
  });

  it("names only real lenses, and never the validator, pass-intent or pass-ask-human", () => {
    const named = CONCERNS.flatMap((c) => c.lenses);
    for (const lens of named) expect(ALL_PASSES, lens).toContain(lens);
    for (const lens of ["pass-validate", "pass-intent", "pass-ask-human"])
      expect(named).not.toContain(lens);
    // every risk area the spec names is its own concern
    for (const risk of ["security", "data", "money", "compliance"]) {
      expect(CONCERNS.find((c) => c.name === risk)?.point).toBe("risk");
    }
    expect(CONCERNS.filter((c) => c.point === "style-tests").map((c) => c.name)).toEqual([
      "style",
      "tests",
    ]);
  });

  it("a lens two concerns share takes the higher priority — ignoring one never switches off what the other wants", () => {
    const d = lensDecisions(answers({ money: "ignore", integrations: "important" }));
    expect(d.find((x) => x.lens === "pass-contracts")).toMatchObject({
      priority: "important",
      because: ["integrations"],
      settings: PRIORITY_SETTINGS.important,
    });
    // delivery and concurrency belong to money alone → off
    expect(d.find((x) => x.lens === "pass-delivery")?.settings).toEqual({ enabled: false });
    const both = lensDecisions(answers({ security: "critical", compliance: "critical" }));
    expect(both.find((x) => x.lens === "pass-security")?.because).toEqual([
      "security",
      "compliance",
    ]);
  });

  it("refuses an unknown concern or priority by name", () => {
    const r = parsePriorities({ secruity: "critical", style: "maybe" });
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.errors.join("\n")).toMatch(/unknown concern "secruity"/);
      expect(r.errors.join("\n")).toMatch(
        /style: priority must be one of critical, important, normal, ignore/,
      );
    }
  });
});

// ---- what a written profile makes the reviewer do --------------------------------------

describe("a profile the interview wrote, resolved the way the daemon resolves it", () => {
  beforeEach(() => liveConfig("acme"));

  it("security critical: the security lens at deep, at the model's ceiling, able to block; nothing else moves", () => {
    applied(
      engine().profileApply({
        priorities: answers({ security: "critical" }),
        goals: "a payments API",
        write: true,
      }),
    );
    const cfg = tuned("acme");
    expect(cfg.lenses?.["pass-security"]).toEqual({
      enabled: true,
      min_tier: "deep",
      effort: "high",
      max_severity: "P0",
    });
    expect(row(cfg, AUTH, "pass-security")).toMatchObject({ tier: "deep" });
    const before = agents(tuned(""));
    const after = agents(cfg);
    const sec = "pass-security--deep";
    expect(modelOf(after.get(sec))).toContain(fixture.models.effort_max);
    expect(after.get(sec)).toContain("Severity ceiling for `pass-security`: `P0`");
    // only the security concern's lenses changed their bytes
    for (const [name, bytes] of before) {
      if (
        name.startsWith("pass-security--") ||
        name.startsWith("pass-bounds--") ||
        name.startsWith("pass-validate")
      )
        continue;
      expect(after.get(name), name).toBe(bytes);
    }
  });

  it("ignore: the lens is not planned and not addable", () => {
    applied(
      engine().profileApply({
        priorities: answers({ correctness: "ignore", tests: "ignore" }),
        goals: "g",
        write: true,
      }),
    );
    const cfg = tuned("acme");
    const p = plan(cfg, [file("app/views.py")]);
    expect(p.pass_plan.map((r) => r.lens)).not.toContain("pass-baseline");
    expect(p.pass_plan.map((r) => r.lens)).not.toContain("pass-tests");
  });

  it("the companion's emphasis reaches that lens's built body, and only it", () => {
    applied(
      engine().profileApply({
        priorities: answers(),
        goals: "g",
        emphasis: { "pass-data-safety": "Tenant data never crosses accounts." },
        write: true,
      }),
    );
    const built = agents(tuned("acme"));
    expect(built.get("pass-data-safety--deep")).toContain("Tenant data never crosses accounts.");
    expect(built.get("pass-security--deep")).not.toContain("Tenant data never crosses accounts.");
  });

  it("a drafted style guide lands in the profile and the style lens is pointed at it", () => {
    applied(
      engine().profileApply({
        priorities: answers({ style: "important" }),
        goals: "g",
        style_guide: "# Style\n- Use snake_case.\n",
        write: true,
      }),
    );
    expect(readFileSync(join(profileDir("acme"), "style-guide.md"), "utf8")).toBe(
      "# Style\n- Use snake_case.\n",
    );
    const cfg = tuned("acme");
    expect(cfg.lenses?.["pass-style"]?.guide?.file).toBe("style-guide.md");
    expect(cfg.lenses?.["pass-style"]).toMatchObject({
      enabled: true,
      min_tier: "standard",
      effort: "medium",
    });
    applied(engine().profileApply({ drop_style_guide: true, write: true }));
    expect(tuned("acme").lenses?.["pass-style"]?.guide).toBeUndefined();
  });

  // MUTATION: drop the history leak check from profileApply — this fails.
  it("new emphasis or a drafted guide that quotes a raw review comment or names its author is refused — the profile leaves the state home", () => {
    const raw =
      "Please always wrap payment writes in a database transaction so a crash never leaves half a charge.";
    const digest: ReviewHistoryDigest = {
      kind: DIGEST_KIND,
      version: DIGEST_VERSION,
      repo: "example-org/example-app",
      generated_at: "2026-09-29T09:00:00.000Z",
      window: { since: "2026-03-29T09:00:00.000Z", until: "2026-09-29T09:00:00.000Z", months: 6 },
      human: {
        prs_enumerated: 1,
        prs_scanned: 1,
        prs_missing: 0,
        truncated: false,
        comments: [
          {
            pr: 12,
            merged_at: null,
            kind: "inline",
            state: "CHANGES_REQUESTED",
            path: "pay/charge.py",
            author: "rev-alpha",
            body: raw,
          },
        ],
      },
      rounds: [],
      feedback: [],
      problems: [],
    };
    const state = stateHomeFs(join(dir, "state"));
    state.write(HISTORY_DIGEST_FILE, JSON.stringify(digest));
    const quoting = engine(null, state).profileApply({
      priorities: answers(),
      goals: "g",
      emphasis: {
        "pass-data-safety":
          "Always wrap payment writes in a database transaction so a crash never.",
      },
    });
    expect(quoting.ok).toBe(false);
    if (!quoting.ok)
      expect(quoting.errors).toEqual([
        expect.stringMatching(/^emphasis for pass-data-safety quotes a raw review comment/),
      ]);
    const naming = engine(null, state).profileApply({
      priorities: answers(),
      goals: "g",
      style_guide: "# Style\n- As rev-alpha says, one transaction per charge.\n",
      write: true,
    });
    expect(naming.ok).toBe(false);
    if (!naming.ok)
      expect(naming.errors).toEqual([
        expect.stringMatching(/^the style guide names a comment author \(rev-alpha\)/),
      ]);
    expect(existsSync(profileDir("acme"))).toBe(false);
    // The same guide in the companion's own words is written.
    applied(
      engine(null, state).profileApply({
        priorities: answers(),
        goals: "g",
        style_guide: "# Style\n- One transaction around every charge.\n",
        write: true,
      }),
    );
    // A digest that cannot be read leaves the new text unchecked: refused.
    state.write(HISTORY_DIGEST_FILE, "{ torn");
    const unknown = engine(null, state).profileApply({
      emphasis: { "pass-data-safety": "Tenant data never crosses accounts." },
    });
    expect(unknown.ok).toBe(false);
    if (!unknown.ok) expect(unknown.errors.join("\n")).toMatch(/cannot be checked/);
  });

  it("re-tuning back to normal clears what the table wrote and keeps every other byte", () => {
    write(
      join(profileDir("acme"), "profile.toml"),
      '# our profile\nextends = "default"\necosystem = "none"\n\n[lenses.pass-ui]\n# hand-tuned\nemphasis = "Mobile first."\n\n[scan]\neffort = "low"\n',
    );
    applied(
      engine().profileApply({
        priorities: answers({ security: "critical" }),
        goals: "g",
        write: true,
      }),
    );
    applied(engine().profileApply({ priorities: { security: "normal" }, write: true }));
    const text = readFileSync(join(profileDir("acme"), "profile.toml"), "utf8");
    expect(text).toBe(
      '# our profile\nextends = "default"\necosystem = "none"\n\n[lenses.pass-ui]\n# hand-tuned\nemphasis = "Mobile first."\n\n[scan]\neffort = "low"\n',
    );
    expect(tuned("acme").lenses).toEqual({ "pass-ui": { emphasis: "Mobile first." } });
  });
});

// ---- the write tools -----------------------------------------------------------------------

describe("profile write tools: validate, diff, commit", () => {
  it("a preview shows the diff and writes nothing", () => {
    liveConfig("acme");
    const r = applied(engine().profileApply({ priorities: { security: "critical" } }));
    expect(r.written).toBe(false);
    expect(r.created).toBe(true);
    expect(r.unanswered.length).toBe(CONCERN_NAMES.length - 1);
    expect(r.diff[0]?.lines).toContain("+ [lenses.pass-security]");
    expect(r.diff[0]?.lines).toContain('+ min_tier = "deep"');
    expect(existsSync(profileDir("acme"))).toBe(false);
    expect(existsSync(join(dir, "state", INTERVIEW_FILE))).toBe(false);
  });

  // MUTATION: always seed an absent profile.toml with
  // newProfileText(DEFAULT_BASE) in profileApply — this fails.
  it("a profile that loads with no profile.toml keeps its base: the write adds no extends", () => {
    liveConfig("acme");
    write(join(profileDir("acme"), "addenda", ".gitkeep"), "");
    const before = engine().profileValidate();
    if (!("check" in before) || !before.check.ok) throw new Error("expected a loading profile");
    expect(before.check.summary.chain.map((l) => l.name)).toEqual(["acme"]);
    const r = applied(
      engine().profileApply({
        priorities: answers({ security: "critical" }),
        goals: "g",
        write: true,
      }),
    );
    expect(r.created).toBe(false);
    const text = readFileSync(join(profileDir("acme"), "profile.toml"), "utf8");
    expect(text).not.toMatch(/^extends/m);
    expect(text).toContain("[lenses.pass-security]");
    const after = engine().profileValidate();
    if (!("check" in after) || !after.check.ok) throw new Error("expected a loading profile");
    expect(after.check.summary.chain.map((l) => l.name)).toEqual(["acme"]);
    expect(after.check.summary.posting).toEqual(before.check.summary.posting);
  });

  it("a write is refused until the four points are covered: every concern and the goals", () => {
    liveConfig("acme");
    const r = engine().profileApply({ priorities: { security: "critical" }, write: true });
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.errors[0]).toMatch(/goals/);
      expect(r.errors[0]).toMatch(/correctness/);
    }
    expect(existsSync(profileDir("acme"))).toBe(false);
  });

  it("answers accumulate across calls — a later call only adds what it asks", () => {
    liveConfig("acme");
    applied(
      engine().profileApply({
        priorities: answers({ security: "critical" }),
        goals: "g",
        write: true,
      }),
    );
    const r = applied(engine().profileApply({ priorities: { tests: "important" }, write: true }));
    expect(r.unanswered).toEqual([]);
    expect(tuned("acme").lenses?.["pass-security"]?.min_tier).toBe("deep");
    expect(tuned("acme").lenses?.["pass-tests"]?.min_tier).toBe("standard");
    const rec = JSON.parse(readFileSync(join(dir, "state", INTERVIEW_FILE), "utf8"));
    expect(rec).toMatchObject({
      profile: "acme",
      goals: "g",
      priorities: { security: "critical", tests: "important" },
    });
  });

  it("a profile that would not load is refused before anything is written", () => {
    liveConfig("acme");
    write(
      join(profileDir("acme"), "profile.toml"),
      'extends = "default"\n\n[lenses.pass-ui]\ncolour = "red"\n',
    );
    const r = engine().profileApply({ priorities: answers(), goals: "g", write: true });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.errors.join("\n")).toMatch(/would not load[\s\S]*unknown key "colour"/);
    expect(readFileSync(join(profileDir("acme"), "profile.toml"), "utf8")).toContain(
      'colour = "red"',
    );
    expect(existsSync(join(dir, "state", "setup", "commits"))).toBe(false);
  });

  it("a commit-request lookup that cannot be read refuses the write — never a hang", () => {
    liveConfig("acme");
    // `setup/commits` is a file: every lookup under it fails, not just one.
    write(join(dir, "state", "setup", "commits"), "not a directory\n");
    const r = engine().profileApply({
      priorities: answers({ security: "critical" }),
      goals: "g",
      write: true,
    });
    expect(r.ok).toBe(false);
    if (!r.ok)
      expect(r.errors[0]).toMatch(/commit requests .* cannot be read .* nothing was written/);
    expect(existsSync(join(profileDir("acme"), "profile.toml"))).toBe(false);
  });

  it("never writes a generic example; with no profile named, one must be given", () => {
    liveConfig("default");
    const r = engine().profileApply({ priorities: answers(), goals: "g", write: true });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.errors[0]).toMatch(/generic example/);
    liveConfig("");
    const none = engine().profileApply({ priorities: answers(), goals: "g", write: true });
    expect(none.ok).toBe(false);
    if (!none.ok) expect(none.errors[0]).toMatch(/pass `profile`/);
    const named = applied(
      engine().profileApply({ profile: "acme", priorities: answers(), goals: "g", write: true }),
    );
    expect(named.config_names).toBe("");
    expect(readFileSync(join(profileDir("acme"), "profile.toml"), "utf8")).toMatch(
      /^extends = "default"$/m,
    );
    expect(engine().profileApply({ profile: "../x", priorities: answers() }).ok).toBe(false);
  });

  it("the validate tool catches a direct edit the daemon would refuse at boot", () => {
    liveConfig("acme");
    write(
      join(profileDir("acme"), "profile.toml"),
      'extends = "default"\n[lenses.pass-securty]\neffort = "high"\n',
    );
    const bad = engine().profileValidate();
    if (!("check" in bad)) throw new Error("expected a check");
    expect(bad.check.ok).toBe(false);
    if (!bad.check.ok) expect(bad.check.errors[0]).toMatch(/pass-securty\] is not a known lens/);
    write(
      join(profileDir("acme"), "profile.toml"),
      'extends = "default"\n[lenses.pass-security]\neffort = "high"\n',
    );
    const good = engine().profileValidate();
    if (!("check" in good) || !good.check.ok) throw new Error("expected a passing check");
    expect(good.check.summary.chain.map((l) => l.name)).toEqual(["default", "acme"]);
    expect(good.check.summary.lenses).toEqual({ "pass-security": { effort: "high" } });
  });

  // MUTATION: drop the loadProfileSecurity, loadProfileStateMachines or
  // applyProfileOverlays call from checkProfile — this fails.
  it("the validate tool runs every loader the boot runs: [security], [state_machines], the threat model and the family overlays", () => {
    liveConfig("acme");
    const refused = (toml: string, why: RegExp): void => {
      write(join(profileDir("acme"), "profile.toml"), `extends = "default"\n${toml}`);
      const r = engine().profileValidate();
      if (!("check" in r)) throw new Error("expected a check");
      expect(r.check.ok, toml).toBe(false);
      if (!r.check.ok) expect(r.check.errors.join("\n")).toMatch(why);
    };
    refused('[security]\nlabel = "x"\n', /\[security\] label is config\.toml only/);
    refused('[state_machines]\ntriggers = "loud"\n', /\[state_machines\] triggers/);
    refused(
      "[security]\nonly = true\n[state_machines]\nonly = true\n",
      /\[security\] only and \[state_machines\] only are both true/,
    );
    write(join(profileDir("acme"), "profile.toml"), 'extends = "default"\n');
    mkdirSync(join(profileDir("acme"), "threat-model.md"), { recursive: true });
    const unreadable = engine().profileValidate();
    if (!("check" in unreadable)) throw new Error("expected a check");
    expect(unreadable.check.ok).toBe(false);
    if (!unreadable.check.ok)
      expect(unreadable.check.errors.join("\n")).toMatch(/cannot read .*threat-model\.md/);
  });

  // MUTATION: apply the family overlays over `parseConfig("")` again instead
  // of the live config — this fails.
  it("the family overlays run over the LIVE config: a profile that clashes with config.toml's [security] does not validate, nor stage", () => {
    write(
      join(home(), "config.toml"),
      'dry_run = true\n\n[review]\nprofile = "acme"\n\n[security]\nonly = true\n',
    );
    write(
      join(profileDir("acme"), "profile.toml"),
      'extends = "default"\n[state_machines]\nonly = true\n',
    );
    const r = engine().profileValidate();
    if (!("check" in r)) throw new Error("expected a check");
    expect(r.check.ok).toBe(false);
    if (!r.check.ok)
      expect(r.check.errors.join("\n")).toMatch(
        /\[security\] only and \[state_machines\] only are both true/,
      );
    // A staged write sees the same live config, not the scratch home's none.
    const staged = engine().profileApply({ priorities: { security: "critical" } });
    expect(staged.ok).toBe(false);
    if (!staged.ok)
      expect(staged.errors.join("\n")).toMatch(/\[security\] only and \[state_machines\] only/);
    // The same profile under a live config with no [security] only loads.
    liveConfig("acme");
    const fine = engine().profileValidate();
    if (!("check" in fine)) throw new Error("expected a check");
    expect(fine.check.ok).toBe(true);
  });

  it("a live config that does not load is the answer, never the shipped defaults in its place", () => {
    write(
      join(home(), "config.toml"),
      '[review]\nprofile = "acme"\n\n[ingress]\nshape = "pigeon"\n',
    );
    write(join(profileDir("acme"), "profile.toml"), 'extends = "default"\n');
    const r = engine().profileValidate();
    if (!("check" in r)) throw new Error("expected a check");
    expect(r.check.ok).toBe(false);
    if (!r.check.ok) expect(r.check.errors.join("\n")).toMatch(/config\.toml does not load/);
  });

  // MUTATION: list only `heuristics.paths` and `heuristics.addedLines` in
  // checkProfile's summary — this fails.
  it("the summary names every lens the heuristics extend, removed-line and config-line probes included", () => {
    liveConfig("acme");
    write(join(profileDir("acme"), "profile.toml"), 'extends = "default"\n');
    write(
      join(profileDir("acme"), "heuristics.toml"),
      "[pass-sec-authn-coverage]\nremoved_lines = ['@login_required']\n\n" +
        "[pass-sec-infra]\nconfig_lines = ['AuthType:\\s*NONE']\n\n" +
        "[pass-security]\npaths = ['(^|/)settings[^/]*\\.py$']\n",
    );
    const r = engine().profileValidate();
    if (!("check" in r) || !r.check.ok) throw new Error("expected a passing check");
    expect(r.check.summary.heuristics).toEqual([
      "pass-sec-authn-coverage",
      "pass-sec-infra",
      "pass-security",
    ]);
  });

  it("status says setup is owed while no profile of the install's own is in use", () => {
    liveConfig("");
    const none = engine().profileStatus();
    if (!("target" in none)) throw new Error("refused");
    expect(none.needs_setup).toBe(true);
    liveConfig("minimal");
    const ex = engine().profileStatus();
    if (!("target" in ex)) throw new Error("refused");
    expect(ex.why_setup).toMatch(/generic example/);
    liveConfig("acme");
    applied(engine().profileApply({ priorities: answers(), goals: "g", write: true }));
    const done = engine().profileStatus();
    if (!("target" in done)) throw new Error("refused");
    expect(done.needs_setup).toBe(false);
    expect(done.unanswered).toEqual([]);
    expect(done.commits).toHaveLength(1);
    expect(done.commits[0]?.result).toBeNull();
  });

  it("status never guesses: an unreadable live config or interview record reads UNKNOWN, not owed or all-unanswered", () => {
    // no live config at all: whether setup is owed is unknown
    const noConfig = engine().profileStatus();
    if (!("target" in noConfig)) throw new Error("refused");
    expect(noConfig.needs_setup).toBeNull();
    expect(noConfig.why_setup).toMatch(/cannot be read/);
    liveConfig("acme");
    write(join(dir, "state", INTERVIEW_FILE), "{ torn");
    const torn = engine().profileStatus();
    if (!("target" in torn)) throw new Error("refused");
    expect(torn.interview.state).toBe("unreadable");
    expect(torn.unanswered).toBeNull();
  });

  it("a preview never writes through a symlinked profile file or profile directory into the live target", () => {
    liveConfig("acme");
    const original = 'extends = "default"\n';
    // profile.toml is a link into the operator's dotfiles
    write(join(dir, "dotfiles", "profile.toml"), original);
    mkdirSync(profileDir("acme"), { recursive: true });
    symlinkSync(join(dir, "dotfiles", "profile.toml"), join(profileDir("acme"), "profile.toml"));
    const r = applied(engine().profileApply({ priorities: { security: "critical" } }));
    expect(r.written).toBe(false);
    expect(readFileSync(join(dir, "dotfiles", "profile.toml"), "utf8")).toBe(original);
    // the whole profile directory is a link (a relative one)
    rmSync(profileDir("acme"), { recursive: true, force: true });
    write(join(dir, "dotfiles", "acme", "profile.toml"), original);
    symlinkSync(
      relative(dirname(profileDir("acme")), join(dir, "dotfiles", "acme")),
      profileDir("acme"),
    );
    expect(readFileSync(join(profileDir("acme"), "profile.toml"), "utf8")).toBe(original);
    applied(engine().profileApply({ priorities: { security: "critical" } }));
    expect(readFileSync(join(dir, "dotfiles", "acme", "profile.toml"), "utf8")).toBe(original);
  });

  it("a dangling link or a link loop elsewhere under profiles/ does not break a preview", () => {
    liveConfig("acme");
    mkdirSync(profileDir("other"), { recursive: true });
    symlinkSync(join(dir, "nowhere"), join(profileDir("other"), ".#profile.toml")); // an editor lock file
    symlinkSync("..", join(profileDir("other"), "loop"));
    const r = applied(engine().profileApply({ priorities: { security: "critical" } }));
    expect(r.written).toBe(false);
  });

  // MUTATION: drop the re-pointing walk from copyTree (a bare cpSync) — this fails.
  it("staging an unrelated edit keeps a style guide linked inside its own profile: the link resolves in the scratch copy", () => {
    liveConfig("acme");
    const guided = 'extends = "default"\n\n[lenses.pass-style]\nguide = "style-guide.md"\n';
    const guide = "# House style\n\nKeep functions short.\n";
    // a relative link, and an absolute one, to a guide kept in a subdirectory
    for (const target of [
      join("guides", "house.md"),
      join(profileDir("acme"), "guides", "house.md"),
    ]) {
      rmSync(profileDir("acme"), { recursive: true, force: true });
      write(join(profileDir("acme"), "guides", "house.md"), guide);
      write(join(profileDir("acme"), "profile.toml"), guided);
      symlinkSync(target, join(profileDir("acme"), "style-guide.md"));
      const live = engine().profileValidate();
      if (!("check" in live)) throw new Error("expected a check");
      expect(live.check.ok, target).toBe(true);
      const r = applied(engine().profileApply({ priorities: { security: "critical" } }));
      expect(r.summary.lenses["pass-style"]).toMatchObject({ guide: "style-guide.md" });
    }
    // the whole profile directory linked into dotfiles, its guide linked inside it
    rmSync(profileDir("acme"), { recursive: true, force: true });
    write(join(dir, "dotfiles", "acme", "guides", "house.md"), guide);
    write(join(dir, "dotfiles", "acme", "profile.toml"), guided);
    symlinkSync(join("guides", "house.md"), join(dir, "dotfiles", "acme", "style-guide.md"));
    symlinkSync(join(dir, "dotfiles", "acme"), profileDir("acme"));
    applied(engine().profileApply({ priorities: { security: "critical" } }));
    expect(readFileSync(join(dir, "dotfiles", "acme", "profile.toml"), "utf8")).toBe(guided);
  });

  it("two changing writes in the same instant ask for two commits, never one reused id", () => {
    liveConfig("acme");
    const a = applied(
      engine().profileApply({
        priorities: answers({ security: "critical" }),
        goals: "g",
        write: true,
      }),
    );
    const b = applied(
      engine().profileApply({ priorities: { security: "important" }, write: true }),
    );
    expect(a.commit).not.toBeNull();
    expect(b.commit).not.toBeNull();
    expect(b.commit!.id).not.toBe(a.commit!.id);
    const names = readdirSync(join(dir, "state", "setup", "commits"))
      .filter((n) => n.endsWith(".request.json"))
      .sort();
    expect(names).toEqual([`${a.commit!.id}.request.json`, `${b.commit!.id}.request.json`]);
    const s = engine().profileStatus();
    if (!("commits" in s)) throw new Error("refused");
    expect(s.commits.map((c) => c.id)).toEqual([a.commit!.id, b.commit!.id]);
  });

  it("a write asks for a commit of exactly the profile's files; the operator's machine carries it out", () => {
    liveConfig("acme");
    const r = applied(
      engine().profileApply({
        priorities: answers({ security: "critical" }),
        goals: "g",
        style_guide: "# s\n",
        write: true,
      }),
    );
    expect(r.commit).not.toBeNull();
    const req = JSON.parse(
      readFileSync(join(dir, "state", "setup", "commits", `${r.commit!.id}.request.json`), "utf8"),
    );
    expect(req.paths.sort()).toEqual([
      "profiles/acme/profile.toml",
      "profiles/acme/style-guide.md",
    ]);
    expect(req.message).toBe("qcr setup: tune profile acme (security critical)");
    // the same answers again change nothing, so no second commit is asked for
    const again = applied(engine().profileApply({ write: true }));
    expect(again.unchanged).toBe(true);
    expect(again.commit).toBeNull();
  });
});

describe("the commit hand-off (processProfileCommits)", () => {
  const git = (cwd: string, ...args: string[]): string =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      // A config home in a temp dir must never find this checkout's repo above it.
      env: { ...process.env, GIT_CEILING_DIRECTORIES: dir },
    });
  const identityGit: GitRun = (args, cwd, extraEnv) => {
    try {
      const stdout = extraEnv
        ? execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], {
            cwd,
            encoding: "utf8",
            env: { ...process.env, GIT_CEILING_DIRECTORIES: dir, ...extraEnv },
          })
        : git(cwd, ...args);
      return { code: 0, stdout, stderr: "" };
    } catch (err) {
      const e = err as { status?: number; stdout?: string; stderr?: string };
      return { code: e.status ?? 1, stdout: e.stdout ?? "", stderr: e.stderr ?? "" };
    }
  };

  function requestOne(): string {
    liveConfig("acme");
    return applied(
      engine().profileApply({
        priorities: answers({ security: "critical" }),
        goals: "g",
        write: true,
      }),
    ).commit!.id;
  }

  it("does not commit a newer profile version under an earlier pending request message", () => {
    requestOne();
    applied(engine().profileApply({ priorities: { security: "important" }, write: true }));
    git(home(), "init", "-q");
    const results = processProfileCommits({
      stateHome: join(dir, "state"),
      configHome: home(),
      git: identityGit,
    });
    expect(results.map((r) => r.state)).toEqual(["refused", "committed"]);
    expect(git(home(), "log", "-1", "--format=%s")).toContain("security important");
  });

  it("a path a later request wrote again is left to it — the request's still-current paths are committed", () => {
    const stateHome = join(dir, "state");
    const commits = join(stateHome, "setup", "commits");
    const toml = "profiles/acme/profile.toml";
    const guide = "profiles/acme/style-guide.md";
    // Request 1 wrote both files; request 2 wrote the profile again, and its
    // profile names the guide only request 1 wrote.
    write(join(home(), toml), "v2 — see style-guide.md\n");
    write(join(home(), guide), "guide v1\n");
    const request = (id: string, message: string, files: Record<string, string>) =>
      write(
        join(commits, `${id}.request.json`),
        JSON.stringify({
          id,
          message,
          paths: Object.keys(files),
          hashes: Object.fromEntries(
            Object.entries(files).map(([p, t]) => [p, profileContentHash(t)]),
          ),
        }),
      );
    request("1", "first", { [toml]: "v1\n", [guide]: "guide v1\n" });
    request("2", "second", { [toml]: "v2 — see style-guide.md\n" });
    git(home(), "init", "-q");
    const results = processProfileCommits({ stateHome, configHome: home(), git: identityGit });
    expect(results.map((r) => [r.id, r.state])).toEqual([
      ["1", "committed"],
      ["2", "committed"],
    ]);
    expect(results[0]!.detail).toContain(`left out ${toml}`);
    expect(git(home(), "show", "--name-only", "--format=%s", "HEAD~1").trim().split("\n")).toEqual([
      "first",
      "",
      guide,
    ]);
    expect(git(home(), "show", `HEAD:${guide}`)).toBe("guide v1\n");
    expect(git(home(), "show", `HEAD:${toml}`)).toBe("v2 — see style-guide.md\n");
    expect(git(home(), "status", "--porcelain", "--", "profiles").trim()).toBe("");
  });

  it("the real index is refreshed even when the scratch dir is on another filesystem than the home's .git", () => {
    const id = requestOne();
    git(home(), "init", "-q");
    crossDevice.on = true;
    const [res] = (() => {
      try {
        return processProfileCommits({
          stateHome: join(dir, "state"),
          configHome: home(),
          git: identityGit,
        });
      } finally {
        crossDevice.on = false;
      }
    })();
    expect(res).toMatchObject({ id, state: "committed" });
    expect(res!.detail).not.toMatch(/index could not be refreshed/);
    // The commit is the index too: nothing is left staged against it — the
    // operator's next commit would otherwise take the profile back out.
    expect(git(home(), "diff", "--cached", "--name-only").trim()).toBe("");
    expect(git(home(), "status", "--porcelain", "--", "profiles").trim()).toBe("");
    expect(existsSync(join(home(), ".git", "index.lock"))).toBe(false);
  });

  it("commits the requested bytes even when the worktree changes during git staging", () => {
    requestOne();
    git(home(), "init", "-q");
    const file = join(home(), "profiles/acme/profile.toml");
    const requested = readFileSync(file, "utf8");
    let changed = false;
    const racing: GitRun = (args, cwd, env) => {
      if (!changed && ["add", "commit", "commit-tree"].includes(args[0]!)) {
        changed = true;
        writeFileSync(file, requested + "\n# a later profile version\n");
      }
      return identityGit(args, cwd, env);
    };
    expect(
      processProfileCommits({ stateHome: join(dir, "state"), configHome: home(), git: racing })[0],
    ).toMatchObject({ state: "committed" });
    expect(changed).toBe(true);
    expect(git(home(), "show", "HEAD:profiles/acme/profile.toml")).toBe(requested);
    expect(readFileSync(file, "utf8")).toContain("a later profile version");
  });

  it("recovers a committed request's SHA when its result receipt was lost", () => {
    const id = requestOne();
    git(home(), "init", "-q");
    const opts = { stateHome: join(dir, "state"), configHome: home(), git: identityGit };
    const first = processProfileCommits(opts)[0]!;
    rmSync(join(dir, "state", `setup/commits/${id}.result.json`));
    expect(processProfileCommits(opts)[0]).toMatchObject({ state: "committed", sha: first.sha });
    expect(git(home(), "rev-list", "--count", "HEAD").trim()).toBe("1");
  });

  // MUTATION: drop the `git reset` in commitOne's receipt recovery
  // (src/setup/configcommit.ts) — the index keeps the profile staged against
  // the commit it made, and this fails.
  it("a recovered request also refreshes the index its interrupted run never got to", () => {
    const id = requestOne();
    git(home(), "init", "-q");
    const opts = { stateHome: join(dir, "state"), configHome: home(), git: identityGit };
    processProfileCommits(opts);
    // The run died after the ref moved, before the index was refreshed: the
    // profile shows as staged for deletion against the commit.
    git(home(), "rm", "-q", "--cached", "profiles/acme/profile.toml");
    expect(git(home(), "diff", "--cached", "--name-only").trim()).not.toBe("");
    rmSync(join(dir, "state", `setup/commits/${id}.result.json`));
    expect(processProfileCommits(opts)[0]).toMatchObject({ state: "committed" });
    expect(git(home(), "diff", "--cached", "--name-only").trim()).toBe("");
  });

  // MUTATION: record every snapshot path as 100644 again (the `link` branch in
  // commitSnapshot) — the tree holds a regular file, and this fails.
  it("a symlink in a request is committed as a symlink, as git add records it", () => {
    const stateHome = join(dir, "state");
    const guide = "profiles/acme/style-guide.md";
    write(join(home(), "profiles/acme/real.md"), "guide\n");
    symlinkSync("real.md", join(home(), guide));
    write(
      join(stateHome, "setup", "commits", "s.request.json"),
      JSON.stringify({
        id: "s",
        message: "link",
        paths: [guide],
        hashes: { [guide]: profileContentHash("guide\n") },
      }),
    );
    git(home(), "init", "-q");
    const [res] = processProfileCommits({ stateHome, configHome: home(), git: identityGit });
    expect(res).toMatchObject({ state: "committed" });
    expect(git(home(), "ls-tree", "HEAD", guide)).toMatch(/^120000 blob /);
    expect(git(home(), "show", `HEAD:${guide}`)).toBe("real.md");
    expect(git(home(), "status", "--porcelain", "--", guide).trim()).toBe("");
  });

  it("commits the profile's paths alone in a config home that is its own repo — never a staged secret", () => {
    const id = requestOne();
    git(home(), "init", "-q");
    write(join(home(), "secrets", "app.pem"), "KEY\n");
    git(home(), "add", "secrets/app.pem");
    const [res] = processProfileCommits({
      stateHome: join(dir, "state"),
      configHome: home(),
      git: identityGit,
      clock: () => now,
    });
    expect(res).toMatchObject({ id, state: "committed" });
    expect(git(home(), "show", "--name-only", "--format=%s", "HEAD").trim().split("\n")).toEqual([
      "qcr setup: tune profile acme (security critical)",
      "",
      "profiles/acme/profile.toml",
    ]);
    expect(git(home(), "diff", "--cached", "--name-only").trim()).toBe("secrets/app.pem");
    // answered once: the status reads the result, a second pass does nothing
    expect(
      processProfileCommits({
        stateHome: join(dir, "state"),
        configHome: home(),
        git: identityGit,
      }),
    ).toEqual([]);
    const s = engine().profileStatus();
    if (!("commits" in s)) throw new Error("refused");
    expect(s.commits[0]?.result).toMatchObject({ state: "committed" });
  });

  it("a config home that is no repo, or only sits inside one, is reported and not committed into", () => {
    requestOne();
    const [plain] = processProfileCommits({
      stateHome: join(dir, "state"),
      configHome: home(),
      git: identityGit,
    });
    expect(plain?.state).toBe("not-a-repo");
    rmSync(join(dir, "state", "setup", "commits"), { recursive: true, force: true });
    requestOne2();
    git(join(dir, "xdg-config"), "init", "-q");
    const [inner] = processProfileCommits({
      stateHome: join(dir, "state"),
      configHome: home(),
      git: identityGit,
    });
    expect(inner?.state).toBe("not-a-repo");
    expect(inner?.detail).toMatch(/not in a repository of its own/);
  });

  function requestOne2(): void {
    now = new Date("2026-09-29T11:00:00Z");
    applied(engine().profileApply({ priorities: { security: "important" }, write: true }));
  }

  it("two host processors never both answer one request: a pass that holds the lock is left alone, a result another wrote is kept", () => {
    const stateHome = join(dir, "state");
    const commits = join(stateHome, "setup", "commits");
    write(
      join(commits, "a.request.json"),
      JSON.stringify({ id: "a", message: "m", paths: ["profiles/acme/profile.toml"] }),
    );
    write(
      join(commits, "b.request.json"),
      JSON.stringify({ id: "b", message: "m", paths: ["profiles/acme/profile.toml"] }),
    );
    const theirs = { id: "b", at: "t", state: "committed", sha: "abc", detail: "theirs" };
    // while A is being processed, another processor answers B
    const racing: GitRun = (args) => {
      if (args[0] === "add" && !existsSync(join(commits, "b.result.json")))
        write(join(commits, "b.result.json"), JSON.stringify(theirs));
      if (args[0] === "rev-parse" && args[1] === "--show-toplevel")
        return { code: 0, stdout: home(), stderr: "" };
      if (args[0] === "diff") return { code: 1, stdout: "", stderr: "" };
      return { code: 0, stdout: "sha1\n", stderr: "" };
    };
    mkdirSync(home(), { recursive: true });
    const done = processProfileCommits({ stateHome, configHome: home(), git: racing });
    expect(done.map((r) => r.id)).toEqual(["a"]);
    expect(JSON.parse(readFileSync(join(commits, "b.result.json"), "utf8"))).toEqual(theirs);

    // a live lock held by another pass: this one does nothing
    write(
      join(commits, "c.request.json"),
      JSON.stringify({ id: "c", message: "m", paths: ["profiles/acme/profile.toml"] }),
    );
    write(join(commits, ".processing.lock"), "other\n");
    const calls: string[][] = [];
    const counting: GitRun = (args, cwd) => (calls.push(args), racing(args, cwd));
    expect(processProfileCommits({ stateHome, configHome: home(), git: counting })).toEqual([]);
    expect(calls).toEqual([]);
    // a stale lock (its holder died) is taken over
    const old = new Date(Date.now() - 60 * 60 * 1000);
    utimesSync(join(commits, ".processing.lock"), old, old);
    expect(
      processProfileCommits({ stateHome, configHome: home(), git: counting }).map((r) => r.id),
    ).toEqual(["c"]);
    expect(existsSync(join(commits, ".processing.lock"))).toBe(false);
  });

  it("a repository probe failure carries its cause and can be retried", () => {
    const stateHome = join(dir, "state");
    write(
      join(stateHome, "setup", "commits", "a.request.json"),
      JSON.stringify({ id: "a", message: "m", paths: ["profiles/acme/profile.toml"] }),
    );
    mkdirSync(home(), { recursive: true });
    let denied = true;
    const git: GitRun = (args) => {
      if (args[0] === "rev-parse" && args[1] === "--show-toplevel")
        return denied
          ? { code: 128, stdout: "", stderr: "fatal: dubious ownership" }
          : { code: 0, stdout: home(), stderr: "" };
      if (args[0] === "diff") return { code: 0, stdout: "", stderr: "" };
      return { code: 0, stdout: "", stderr: "" };
    };
    expect(processProfileCommits({ stateHome, configHome: home(), git })).toEqual([
      expect.objectContaining({
        state: "failed",
        detail: expect.stringContaining("dubious ownership"),
      }),
    ]);
    denied = false;
    expect(
      processProfileCommits({ stateHome, configHome: home(), git, retryFailed: true }),
    ).toEqual([expect.objectContaining({ state: "nothing-to-commit" })]);
  });

  it("a commit whose git step failed is not re-run by the timer, and is by the operator's retry", () => {
    const stateHome = join(dir, "state");
    const commits = join(stateHome, "setup", "commits");
    write(
      join(commits, "a.request.json"),
      JSON.stringify({ id: "a", message: "m", paths: ["profiles/acme/profile.toml"] }),
    );
    mkdirSync(home(), { recursive: true });
    let locked = true;
    const flaky: GitRun = (args) => {
      if (args[0] === "rev-parse" && args[1] === "--show-toplevel")
        return { code: 0, stdout: home(), stderr: "" };
      if (args[0] === "add" && locked)
        return {
          code: 128,
          stdout: "",
          stderr: "fatal: Unable to create 'index.lock': File exists.",
        };
      if (args[0] === "diff") return { code: 1, stdout: "", stderr: "" };
      return { code: 0, stdout: "sha1\n", stderr: "" };
    };
    expect(processProfileCommits({ stateHome, configHome: home(), git: flaky })).toEqual([
      expect.objectContaining({ id: "a", state: "failed" }),
    ]);
    locked = false;
    // The timer's pass leaves a standing failure alone.
    expect(processProfileCommits({ stateHome, configHome: home(), git: flaky })).toEqual([]);
    // The operator's pass, once the lock is gone, completes it — and only it.
    expect(
      processProfileCommits({ stateHome, configHome: home(), git: flaky, retryFailed: true }),
    ).toEqual([expect.objectContaining({ id: "a", state: "committed" })]);
    expect(JSON.parse(readFileSync(join(commits, "a.result.json"), "utf8")).state).toBe(
      "committed",
    );
    expect(
      processProfileCommits({ stateHome, configHome: home(), git: flaky, retryFailed: true }),
    ).toEqual([]);
  });

  it("a request that cannot be read is answered failed, not skipped on every pass", () => {
    const stateHome = join(dir, "state");
    const commits = join(stateHome, "setup", "commits");
    // A directory where the request file should be: readFileSync throws EISDIR.
    mkdirSync(join(commits, "a.request.json"), { recursive: true });
    mkdirSync(home(), { recursive: true });
    const git: GitRun = () => ({ code: 0, stdout: "", stderr: "" });
    expect(processProfileCommits({ stateHome, configHome: home(), git })).toEqual([
      expect.objectContaining({ id: "a", state: "failed" }),
    ]);
    expect(JSON.parse(readFileSync(join(commits, "a.result.json"), "utf8")).state).toBe("failed");
  });

  it("a request naming anything outside profiles/ is refused before git sees it", () => {
    expect(refusePath("profiles/acme/profile.toml")).toBeNull();
    expect(refusePath("secrets/app.pem")).toMatch(/outside profiles/);
    expect(refusePath("profiles/../secrets/app.pem")).toMatch(/plain relative/);
    expect(refusePath("/etc/passwd")).toMatch(/plain relative/);
    write(
      join(dir, "state", "setup", "commits", "x.request.json"),
      JSON.stringify({ id: "x", message: "m", paths: ["secrets/app.pem"] }),
    );
    const calls: string[][] = [];
    const [r] = processProfileCommits({
      stateHome: join(dir, "state"),
      configHome: home(),
      git: (a) => (calls.push(a), { code: 0, stdout: "", stderr: "" }),
    });
    expect(r).toMatchObject({ id: "x", state: "refused" });
    expect(calls).toEqual([]);
  });
});

// ---- the surgical edit -------------------------------------------------------------------------

describe("describeSummary", () => {
  const base = {
    name: "acme",
    chain: [{ name: "acme" }, { name: "default" }],
    ecosystem: "none",
    addenda: [],
    lenses: {},
    heuristics: [],
    scan: {},
    posting: {},
  } as unknown as Parameters<typeof describeSummary>[0];

  it("renders the profile's [posting] keys when it sets any, and nothing when it sets none", () => {
    expect(describeSummary(base)).not.toMatch(/\[posting\]/);
    const set = { ...base, posting: { max_comments: 5 } } as unknown as typeof base;
    expect(describeSummary(set)).toMatch(/ {2}\[posting\]: \{"max_comments":5\}/);
  });
});

describe("editLensTables", () => {
  it("refuses a [lenses] it cannot edit without losing something", () => {
    const inline = 'extends = "default"\nlenses = { "pass-ui" = { enabled = false } }\n';
    const r = editLensTables(inline, { "pass-ui": { enabled: true } });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(/edit|shape/);
  });

  it("appends a new lens and removes an emptied one", () => {
    const r = editLensTables('extends = "default"\n\n[lenses.pass-ui]\nenabled = false\n', {
      "pass-ui": { enabled: null },
      "pass-security": { effort: "high" },
    });
    expect(r.ok && r.text).toBe('extends = "default"\n\n[lenses.pass-security]\neffort = "high"\n');
  });
});

// ---- pin proposals -----------------------------------------------------------------------------

describe("pin proposals go to the operator", () => {
  const entry = (id: string, text: string, pinned = false): MemoryEntry => ({
    id,
    ts: "2026-09-29 09:00:00",
    day: "2026-09-29",
    block: 0,
    text,
    tags: ["survey"],
    links: [],
    pinned,
    hash: `h-${id}`,
  });

  it("refuses to replace a prior proposals file it cannot read", async () => {
    const mem = fakeMemory([entry("a", "#survey Views are thin.")]);
    const real = stateHomeFs(join(dir, "state"));
    const writes: string[] = [];
    const state = {
      ...real,
      read: (rel: string) => {
        if (rel === PIN_PROPOSALS_FILE) throw new Error("EACCES");
        return real.read(rel);
      },
      write: (rel: string, text: string) => (writes.push(rel), real.write(rel, text)),
    };
    const r = await engine(mem, state).proposePins([
      { id: "a", ts: "2026-09-29 09:00:00", block: 0, why: "every view PR trips on this" },
    ]);
    expect(r.ok).toBe(false);
    expect(writes).toEqual([]);
  });

  it("records live, unpinned entries with a reason — and pins nothing", async () => {
    const applied: MemoryOp[] = [];
    const mem = fakeMemory([
      entry("a", "#survey Views are thin."),
      entry("b", "#survey Money in cents.", false),
      entry("c", "pinned one", true),
    ]);
    mem.apply = async (op) => (applied.push(op), { ok: true, message: "" });
    const r = await engine(mem).proposePins([
      { id: "a", ts: "2026-09-29 09:00:00", block: 0, why: "every view PR trips on this" },
      { id: "b", ts: "2026-09-29 09:00:00", block: "0", why: "the money rule" },
    ]);
    if (!r.ok) throw new Error(r.errors.join("; "));
    expect(r.proposed.map((p) => p.id)).toEqual(["a", "b"]);
    // The head as delivered: the pinned texts joined by one blank line —
    // each proposal as pinning writes it, `#pinned` at its front.
    expect(r.pinned_chars).toBe("pinned one".length);
    expect(r.projected_chars).toBe(
      ["pinned one", "#pinned #survey Views are thin.", "#pinned #survey Money in cents."].join(
        "\n\n",
      ).length,
    );
    expect(r.budget_unknown).toBeNull();
    expect(applied).toEqual([]);
    const file = JSON.parse(readFileSync(join(dir, "state", PIN_PROPOSALS_FILE), "utf8"));
    expect(file.entries[0]).toMatchObject({
      id: "a",
      hash: "h-a",
      why: "every view PR trips on this",
    });
    // What it wrote reads back whole; one proposal short of a field makes the
    // file unreadable, never a shorter list.
    const text = readFileSync(join(dir, "state", PIN_PROPOSALS_FILE), "utf8");
    expect(parsePinProposals(text)).toMatchObject({ state: "ok", file: { entries: file.entries } });
    const { hash: _dropped, ...hashless } = file.entries[1];
    expect(
      parsePinProposals(JSON.stringify({ ...file, entries: [file.entries[0], hashless] })),
    ).toMatchObject({ state: "unreadable", error: expect.stringMatching(/entries\[1\]/) });
  });

  // MUTATION: price the projection with `{ ...e, pinned: true }` (the
  // entry's current text) in proposePins — this fails.
  it("prices a proposal as the longer text pinning puts in the head", async () => {
    const mem = fakeMemory([
      entry("experiences/a.md", "#survey Views are thin."),
      entry("preferences/pinned/c.md", "pinned one", true),
    ]);
    const r = await engine(mem).proposePins([
      { id: "experiences/a.md", ts: "2026-09-29 09:00:00", block: 0, why: "every view PR" },
    ]);
    if (!r.ok) throw new Error(r.errors.join("; "));
    // The pin moves it out of experiences/: `from=` says where an unpin returns it.
    expect(r.projected_chars).toBe(
      ["pinned one", "#pinned #survey from=experiences Views are thin."].join("\n\n").length,
    );
  });

  // The pin's own rule for `from=` (memory/layout.ts `pinnedText`): it names
  // where the entry lives NOW — a stale one is replaced, and an entry at the
  // root carries none.
  // MUTATION: add `from=` in pinnedText only when the header lacks one, and
  // keep a root entry's text as it is — the price counts bytes the pin never
  // writes, and this fails.
  it("prices a proposal by the from= the pin writes: a stale one replaced, none at the root", async () => {
    const mem = fakeMemory([
      entry("experiences/b.md", "#survey from=cases Views are thin."),
      entry("z.md", "#survey from=cases Root note."),
    ]);
    const r = await engine(mem).proposePins([
      { id: "experiences/b.md", ts: "2026-09-29 09:00:00", block: 0, why: "every view PR" },
      { id: "z.md", ts: "2026-09-29 09:00:00", block: 0, why: "every view PR" },
    ]);
    if (!r.ok) throw new Error(r.errors.join("; "));
    expect(r.projected_chars).toBe(
      ["#pinned #survey from=experiences Views are thin.", "#pinned #survey Root note."].join(
        "\n\n",
      ).length,
    );
  });

  // MUTATION: read memory with `read()` alone in proposePins (no sweep) —
  // this fails.
  it("a memory read that skipped files leaves the pinned head's size unknown, never a number", async () => {
    const entries = [entry("a", "#survey Views are thin."), entry("c", "pinned one", true)];
    const mem = Object.assign(fakeMemory(entries), {
      sweep: async () => ({ entries, unread: ["read viking://x/preferences/pinned/d.md: 500"] }),
    });
    const r = await engine(mem).proposePins([
      { id: "a", ts: "2026-09-29 09:00:00", block: 0, why: "every view PR trips on this" },
    ]);
    if (!r.ok) throw new Error(r.errors.join("; "));
    expect(r.proposed.map((p) => p.id)).toEqual(["a"]);
    expect(r.pinned_chars).toBeNull();
    expect(r.projected_chars).toBeNull();
    expect(r.budget_unknown).toMatch(/could not be read.*pinned\/d\.md/);
  });

  // MUTATION: drop the `prior.state === "unreadable"` refusal in proposePins
  // — this fails.
  it("refuses to replace a prior proposals file that is not a proposals file", async () => {
    const mem = fakeMemory([entry("a", "#survey Views are thin.")]);
    const path = join(dir, "state", PIN_PROPOSALS_FILE);
    write(path, '{"proposed_at": "2026-09-28T10:00:00Z"}\n');
    const r = await engine(mem).proposePins([
      { id: "a", ts: "2026-09-29 09:00:00", block: 0, why: "every view PR trips on this" },
    ]);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.errors.join("\n")).toMatch(/not a proposals file.*move it aside/);
    expect(readFileSync(path, "utf8")).toBe('{"proposed_at": "2026-09-28T10:00:00Z"}\n');
  });

  it("refuses an unknown or already-pinned entry, a missing reason, and more than a handful", async () => {
    const mem = fakeMemory([entry("a", "x"), entry("c", "y", true)]);
    const r = await engine(mem).proposePins([
      { id: "zz", ts: "2026-09-29 09:00:00", block: 0, why: "w" },
      { id: "c", ts: "2026-09-29 09:00:00", block: 0, why: "w" },
      { id: "a", ts: "2026-09-29 09:00:00", block: 0, why: "" },
    ]);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.errors).toHaveLength(3);
    const twoLines = await engine(mem).proposePins([
      { id: "a", ts: "2026-09-29 09:00:00", block: 0, why: "one\ntwo" },
    ]);
    expect(twoLines.ok).toBe(false);
    const many = Array.from({ length: 9 }, () => ({
      id: "a",
      ts: "2026-09-29 09:00:00",
      block: 0,
      why: "w",
    }));
    const capped = await engine(mem).proposePins(many);
    expect(capped.ok).toBe(false);
    expect(readdirSync(dir)).not.toContain("state");
    expect((await engine(null).proposePins([{ id: "a" }])).ok).toBe(false);
  });
});

it("recovers a profile write's commit request after a handoff write failed", () => {
  liveConfig("acme");
  const state = stateHomeFs(join(dir, "state"));
  const writeState = state.write.bind(state);
  let fail = true;
  state.write = (path, bytes) => {
    if (fail && path.endsWith(".request.json")) throw new Error("request publication failed");
    writeState(path, bytes);
  };
  const e = engine(null, state);
  const input = { priorities: answers({ security: "critical" }), goals: "g", write: true };
  try {
    e.profileApply(input);
  } catch {
    /* the simulated writer can refuse the handoff */
  }
  fail = false;
  applied(e.profileApply(input));
  const status = e.profileStatus();
  if (!("commits" in status)) throw new Error("status refused");
  expect(status.commits).toHaveLength(1);
  expect(state.read(`setup/commits/${status.commits[0]!.id}.request.json`)).not.toBeNull();
});

it("refuses a profile intent before changing files when its handoff paths are unsupported", () => {
  liveConfig("acme");
  const e = engine();
  const original = applied(e.profileApply({ priorities: answers(), goals: "g", write: true }));
  const file = join(original.dir, "profile.toml");
  const before = readFileSync(file, "utf8");
  const state = stateHomeFs(join(dir, "state"));
  state.write(
    "setup/qcr-profile-write.json",
    JSON.stringify({
      version: 1,
      profile: "acme",
      files: { "profile.toml": before + "\n# forged update\n" },
      before: { "profile.toml": before },
      state: { "../outside": "bad" },
    }),
  );
  expect(e.profileApply({ write: true })).toMatchObject({ ok: false });
  expect(readFileSync(file, "utf8")).toBe(before);
});

it("keeps a later operator edit when recovering a partially completed profile write", () => {
  liveConfig("acme");
  const state = stateHomeFs(join(dir, "state"));
  const writeState = state.write.bind(state);
  let fail = true;
  state.write = (path, bytes) => {
    if (fail && path.endsWith(".request.json")) throw new Error("handoff unavailable");
    writeState(path, bytes);
  };
  const e = engine(null, state);
  const input = { priorities: answers({ security: "critical" }), goals: "g", write: true };
  e.profileApply(input);
  const file = join(home(), "profiles/acme/profile.toml");
  const changed = readFileSync(file, "utf8") + "\n# later operator edit\n";
  writeFileSync(file, changed);
  fail = false;
  expect(e.profileApply(input)).toMatchObject({
    ok: false,
    errors: [expect.stringContaining("changed after the pending write")],
  });
  expect(readFileSync(file, "utf8")).toBe(changed);
});
