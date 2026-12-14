// Daily rollover, opening-context assembly, and the
// Warsaw-day alert-policy memory. No docker, no pi, no clock dependence —
// every seam is injected and every path is a temp dir.
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { COMPANION_DEFAULTS, type CompanionConfig } from "../src/config.js";
import { injectMarker } from "../src/session-bridge.js";
import type { StatusSnapshot } from "../src/state.js";
import {
  AlertPolicy,
  filePolicyStore,
  readPolicyState,
  type AlertRecord,
} from "../src/tui/alerts.js";
import { CONTAINER, type DockerResult, type DockerRunner } from "../src/tui/companion.js";
import { nativeRunner, toHostProse } from "../src/tui/nativecompanion.js";
import {
  CompanionRollover,
  CONVERSATION_READ_BYTES,
  ROLLOVER_LOCK_STALE_MS,
  alertKnobs,
  compactConversation,
  conversationTail,
  decideRollover,
  digestLine,
  firstRunFileName,
  interviewDue,
  newestSessionScript,
  openAlerts,
  parseConversation,
  readFirstRunMarker,
  readRolloverState,
  readRolloverStateFile,
  renderDayOpen,
  renderFirstRun,
  snapshotSummary,
  todayDate,
  writeRolloverState,
  SUMMARY_MAX_CHARS,
  type RolloverState,
  type RolloverStateRead,
  type Turn,
} from "../src/tui/rollover.js";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const TEMPLATE = readFileSync(join(repoRoot, "prompts", "companion-day-open.md"), "utf8");

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "qcr-rollover-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function cfg(overrides: Partial<CompanionConfig> = {}): CompanionConfig {
  return {
    ...COMPANION_DEFAULTS,
    repo_dir: join(dir, "repo"),
    tracker_dir: join(dir, "tracker"),
    feed_dir: join(dir, "feed"),
    alerts_dir: join(dir, "alerts"),
    ssh_dir: join(dir, "ssh"),
    ...overrides,
  };
}

const OK = (stdout = ""): DockerResult => ({ ok: true, stdout, stderr: "", code: 0 });

/** Records argv, answers `ls`/`tail` from a table, OK for everything else. */
function fakeDocker(answers: Record<string, string> = {}): {
  runner: DockerRunner;
  calls: string[][];
} {
  const calls: string[][] = [];
  const runner: DockerRunner = async (argv) => {
    calls.push(argv);
    const script = argv[argv.length - 1] ?? "";
    for (const [needle, out] of Object.entries(answers)) {
      if (script.includes(needle)) return OK(out);
    }
    return OK();
  };
  return { runner, calls };
}

function rollover(
  runner: DockerRunner,
  opts: {
    now?: () => Date;
    env?: NodeJS.ProcessEnv;
    config?: CompanionConfig;
    /** Wire the first-run interview (template + marker path). */
    firstRun?: boolean;
    firstRunTemplatePath?: string;
    ownerName?: string;
    timeZone?: string;
    snapshot?: () => StatusSnapshot | undefined;
  } = {},
): CompanionRollover {
  return new CompanionRollover(opts.config ?? cfg(), runner, {
    statePath: join(dir, "state", "rollover.json"),
    policyStatePath: join(dir, "state", "alert-policy.json"),
    templatePath: join(repoRoot, "prompts", "companion-day-open.md"),
    injectDir: join(dir, "repo", "inject", "companion"),
    ...(opts.firstRun || opts.firstRunTemplatePath
      ? {
          firstRunTemplatePath:
            opts.firstRunTemplatePath ?? join(repoRoot, "prompts", "companion-first-run.md"),
          firstRunMarkerPath: join(dir, "state", "companion", "first-run.json"),
        }
      : {}),
    ...(opts.ownerName !== undefined ? { ownerName: opts.ownerName } : {}),
    ...(opts.timeZone !== undefined ? { timeZone: opts.timeZone } : {}),
    ...(opts.snapshot !== undefined ? { snapshot: opts.snapshot } : {}),
    now: opts.now ?? (() => new Date("2026-08-14T09:00:00Z")),
    env: opts.env ?? {},
  });
}

// ---------------------------------------------------------------------------

describe("the newest-conversation listing, run by a real shell", () => {
  const run = (script: string): { status: number | null; stdout: string } => {
    const r = spawnSync("sh", ["-c", script], { encoding: "utf8" });
    return { status: r.status, stdout: r.stdout };
  };

  it("a dir that is not there or holds no conversation is an empty answer; the newest file wins", () => {
    const sessions = join(dir, "sessions");
    expect(run(newestSessionScript(sessions))).toEqual({ status: 0, stdout: "" });
    mkdirSync(sessions);
    writeFileSync(join(sessions, "notes.txt"), "x");
    expect(run(newestSessionScript(sessions))).toEqual({ status: 0, stdout: "" });
    writeFileSync(join(sessions, "old.jsonl"), "{}");
    utimesSync(join(sessions, "old.jsonl"), 1_000, 1_000);
    writeFileSync(join(sessions, "new.jsonl"), "{}");
    expect(run(newestSessionScript(sessions))).toEqual({
      status: 0,
      stdout: `${join(sessions, "new.jsonl")}\n`,
    });
  });

  it.skipIf(process.getuid?.() === 0)(
    "a dir that cannot be listed FAILS — never the empty answer that rolls the day over without yesterday",
    () => {
      const sessions = join(dir, "locked");
      mkdirSync(sessions);
      writeFileSync(join(sessions, "a.jsonl"), "{}");
      chmodSync(sessions, 0o000);
      try {
        expect(run(newestSessionScript(sessions)).status).not.toBe(0);
      } finally {
        chmodSync(sessions, 0o755);
      }
    },
  );
});

// The native companion runs the rollover's scripts on the host, its container
// paths rewritten to host paths — and a host path may hold an apostrophe
// (a home named o'brien). MUTATION: substitute the host path verbatim in
// nativeRunner's `sh -c` rewrite, or interpolate a path into the rollover's
// scripts as '${path}' — the listing, the copy or the read breaks and this fails.
describe("the native rollover over a host path with an apostrophe, run by a real shell", () => {
  it("lists, archives and reads the conversation", async () => {
    const pi = join(dir, "o'brien home", ".pi");
    const sessions = join(pi, "agent", "sessions", "companion");
    mkdirSync(sessions, { recursive: true });
    writeFileSync(join(sessions, "abc.jsonl"), '{"role":"user","content":"hi"}\n');
    const runner = nativeRunner(
      "qcr-companion",
      [
        [`${CONTAINER.piHome}/agent`, join(pi, "agent")],
        [CONTAINER.piHome, pi],
      ],
      {
        run: async (bin, argv) => {
          const r = spawnSync(bin, argv, { encoding: "utf8" });
          return { ok: r.status === 0, stdout: r.stdout, stderr: r.stderr, code: r.status };
        },
      },
    );
    const ro = rollover(runner);
    const found = await ro.newestSessionFile();
    expect(found).toEqual({ state: "found", file: join(sessions, "abc.jsonl") });
    const file = (found as { file: string }).file;
    expect((await ro.archive(file, "2026-08-13")).ok).toBe(true);
    expect(
      readFileSync(join(pi, "archive", "companion", "2026-08-13", "session.jsonl"), "utf8"),
    ).toBe('{"role":"user","content":"hi"}\n');
    expect(await ro.readConversation(file)).toEqual({
      state: "read",
      text: '{"role":"user","content":"hi"}\n',
      partial: false,
    });
  });
});

// On the native companion there is no container: what the rollover reports
// and what it delivers must name the host's paths, or the companion is sent
// to a /workspace that does not exist and the operator told an archive path
// they cannot open. MUTATION: write the inject text, or report `archivedTo`,
// without `hostText` in CompanionRollover — red.
describe("the native rollover says host paths, in what it delivers and what it reports", () => {
  const MAP: Array<[string, string]> = [
    [`${CONTAINER.piHome}/archive`, "/host/state/companion-native/archive"],
    [CONTAINER.reviewedRepo, "/host/reviewed"],
    [CONTAINER.workspace, "/host/checkout"],
  ];
  const hostText = (text: string): string => toHostProse(text, MAP);

  it("a new day's archive is reported where it is on the host", async () => {
    writeRolloverState(join(dir, "state", "rollover.json"), {
      last_open_date: "2026-08-13",
      updated_at: "",
    });
    const { runner } = fakeDocker({
      "ls -1t": "/host/state/companion-native/sessions/companion/abc.jsonl\n",
      "tail -c": JSON.stringify({ role: "user", content: "morning" }),
    });
    const ro = new CompanionRollover(cfg(), runner, {
      statePath: join(dir, "state", "rollover.json"),
      policyStatePath: join(dir, "state", "alert-policy.json"),
      templatePath: join(repoRoot, "prompts", "companion-day-open.md"),
      injectDir: join(dir, "repo", "inject", "companion"),
      now: () => new Date("2026-08-14T09:00:00Z"),
      env: {},
      hostText,
    });
    const report = await ro.run();
    expect(report.archivedTo).toBe(
      "/host/state/companion-native/archive/companion/2026-08-13/session.jsonl",
    );
    expect(report.steps.join("\n")).not.toContain(CONTAINER.piHome);
    expect(readRolloverState(join(dir, "state", "rollover.json"))?.last_archive).toBe(
      report.archivedTo,
    );
  });

  it("the first-run interview names the host's checkout and reviewed repo", async () => {
    const { runner } = fakeDocker();
    const ro = new CompanionRollover(cfg(), runner, {
      statePath: join(dir, "state", "rollover.json"),
      policyStatePath: join(dir, "state", "alert-policy.json"),
      templatePath: join(repoRoot, "prompts", "companion-day-open.md"),
      injectDir: join(dir, "repo", "inject", "companion"),
      firstRunTemplatePath: join(repoRoot, "prompts", "companion-first-run.md"),
      firstRunMarkerPath: join(dir, "state", "companion", "first-run.json"),
      now: () => new Date("2026-08-14T09:00:00Z"),
      env: {},
      hostText,
    });
    const report = await ro.run();
    const delivered = readFileSync(report.interviewFile!, "utf8");
    expect(delivered).toContain("/host/checkout");
    expect(delivered).toContain("/host/reviewed");
    expect(delivered).not.toMatch(/(^|[\s`(])\/workspace\b/m);
    expect(delivered).not.toMatch(/(^|[\s`(])\/reviewed-repo\b/m);
    expect(report.interview).toBe(delivered); // the report says what was delivered
  });

  it("without a translator (the container) the text is delivered as written", async () => {
    const { runner } = fakeDocker();
    const report = await rollover(runner, { firstRun: true }).run();
    expect(readFileSync(report.interviewFile!, "utf8")).toContain("`/workspace`");
  });
});

describe("ops-day derivation", () => {
  // The zone is threaded from config; these pin the derivation for a
  // concrete zone (Europe/Warsaw) including both DST edges.
  const TZ = "Europe/Warsaw";

  it("uses the configured zone's calendar date, not UTC's", () => {
    // 22:30Z in summer (CEST, +02:00) is already tomorrow in Warsaw.
    expect(todayDate(new Date("2026-08-13T22:30:00Z"), {}, TZ)).toBe("2026-08-14");
    // 22:30Z in winter (CET, +01:00) is 23:30 local — still the same day.
    expect(todayDate(new Date("2026-01-13T22:30:00Z"), {}, TZ)).toBe("2026-01-13");
    // A different configured zone gives a different day for the same instant.
    expect(todayDate(new Date("2026-08-13T22:30:00Z"), {}, "America/New_York")).toBe("2026-08-13");
  });

  it("is correct across both DST transitions (offset flips, no date skew)", () => {
    // Spring forward: 2026-03-29 02:00 CET → 03:00 CEST.
    expect(todayDate(new Date("2026-03-28T23:30:00Z"), {}, TZ)).toBe("2026-03-29"); // 00:30 CET
    expect(todayDate(new Date("2026-03-29T01:30:00Z"), {}, TZ)).toBe("2026-03-29"); // 03:30 CEST
    expect(todayDate(new Date("2026-03-29T22:30:00Z"), {}, TZ)).toBe("2026-03-30"); // 00:30 CEST
    // Fall back: 2026-10-25 03:00 CEST → 02:00 CET (the repeated hour).
    expect(todayDate(new Date("2026-10-24T22:30:00Z"), {}, TZ)).toBe("2026-10-25"); // 00:30 CEST
    expect(todayDate(new Date("2026-10-25T00:30:00Z"), {}, TZ)).toBe("2026-10-25"); // 02:30 CEST
    expect(todayDate(new Date("2026-10-25T01:30:00Z"), {}, TZ)).toBe("2026-10-25"); // 02:30 CET (again)
    expect(todayDate(new Date("2026-10-25T23:30:00Z"), {}, TZ)).toBe("2026-10-26"); // 00:30 CET
  });

  it("honours QCR_FAKE_TODAY (the smoke script's only lever) and ignores junk", () => {
    expect(todayDate(new Date("2026-08-14T09:00:00Z"), { QCR_FAKE_TODAY: "1999-12-31" })).toBe(
      "1999-12-31",
    );
    expect(todayDate(new Date("2026-08-14T09:00:00Z"), { QCR_FAKE_TODAY: "yesterday" })).toBe(
      "2026-08-14",
    );
  });
});

describe("rollover decision", () => {
  const stored = (value: RolloverState): RolloverStateRead => ({ state: "state", value });

  it("first run records the day without touching the conversation", () => {
    expect(decideRollover("2026-08-14", { state: "absent" })).toEqual({
      kind: "first-run",
      today: "2026-08-14",
    });
  });

  it("same day is a no-op, and a backwards clock never rotates", () => {
    expect(
      decideRollover("2026-08-14", stored({ last_open_date: "2026-08-14", updated_at: "" })).kind,
    ).toBe("same-day");
    expect(
      decideRollover("2026-08-13", stored({ last_open_date: "2026-08-14", updated_at: "" })).kind,
    ).toBe("same-day");
  });

  it("an earlier recorded day rolls over and names the previous day", () => {
    expect(
      decideRollover("2026-08-14", stored({ last_open_date: "2026-08-13", updated_at: "" })),
    ).toEqual({
      kind: "rollover",
      today: "2026-08-14",
      previous: "2026-08-13",
    });
  });

  // An unreadable state file is not a fresh installation. Deciding
  // `first-run` would record today over it — so nothing would roll over,
  // nothing would be deferred, and the retry could never happen.
  it("an unreadable state file decides NOTHING — it is not a first run", () => {
    expect(decideRollover("2026-08-14", { state: "unreadable", reason: "torn" })).toEqual({
      kind: "unknown",
      today: "2026-08-14",
      reason: "torn",
    });
  });

  it("round-trips its state file, and keeps absent apart from unreadable", () => {
    const p = join(dir, "state", "rollover.json");
    expect(readRolloverStateFile(p)).toEqual({ state: "absent" }); // nothing written yet
    writeRolloverState(p, { last_open_date: "2026-08-13", updated_at: "x", last_archive: "/a" });
    expect(readRolloverState(p)?.last_open_date).toBe("2026-08-13");
    expect(readRolloverStateFile(p).state).toBe("state");

    writeFileSync(p, "{not json");
    expect(readRolloverState(p)).toBeUndefined(); // the display collapse still collapses
    expect(readRolloverStateFile(p).state).toBe("unreadable");

    // Valid JSON with no usable date is unreadable too, never absent.
    writeFileSync(p, JSON.stringify({ updated_at: "x" }));
    expect(readRolloverStateFile(p)).toEqual({
      state: "unreadable",
      reason: "no usable last_open_date",
    });

    // Valid JSON that is not an object at all is unreadable too — never a
    // TypeError past the parse catch that takes the companion down.
    for (const text of ["null", "42", '"2026-08-13"', "[]"]) {
      writeFileSync(p, text);
      expect(readRolloverStateFile(p).state).toBe("unreadable");
    }
  });
});

describe("conversation parsing and compaction", () => {
  const lines = [
    JSON.stringify({ role: "user", content: "how is the board" }),
    JSON.stringify({
      type: "message",
      message: { role: "assistant", content: [{ type: "text", text: "quiet" }] },
    }),
    JSON.stringify({ entry: { role: "user", content: [{ type: "text", text: "thanks" }] } }),
    JSON.stringify({ role: "tool", content: "ignored" }),
    "{{ torn line",
  ].join("\n");

  it("accepts all three session-file shapes and skips what it cannot read", () => {
    expect(parseConversation(lines)).toEqual([
      { role: "user", text: "how is the board" },
      { role: "assistant", text: "quiet" },
      { role: "user", text: "thanks" },
    ]);
  });

  it("summarises head + tail with an elision marker, inside the budget", () => {
    const turns: Turn[] = Array.from({ length: 60 }, (_, i) => ({
      role: i % 2 === 0 ? "user" : "assistant",
      text: `turn ${i} ${"x".repeat(900)}`,
    }));
    const summary = compactConversation(turns);
    expect(summary.length).toBeLessThanOrEqual(SUMMARY_MAX_CHARS);
    expect(summary).toContain("60 turns");
    expect(summary).toContain("How it opened");
    expect(summary).toContain("How it ended");
    expect(summary).toMatch(/…\d+ turns elided…/);
    expect(summary).toContain("…"); // per-turn truncation too
  });

  it("labels user turns with the configured owner name, or the neutral role", () => {
    const turns: Turn[] = [
      { role: "user", text: "hello" },
      { role: "assistant", text: "hi" },
    ];
    const named = compactConversation(turns, undefined, "Casey");
    expect(named).toContain("from Casey");
    expect(named).toContain("- **Casey**: hello");
    const bare = compactConversation(turns);
    expect(bare).toContain("from the operator");
    expect(bare).toContain("- **the operator**: hello");
    expect(bare).not.toContain("Casey");
  });

  it("is empty for an empty conversation, and the tail is bounded", () => {
    expect(compactConversation([])).toBe("");
    expect(conversationTail([])).toBe("");
    const tail = conversationTail(
      Array.from({ length: 40 }, () => ({ role: "user" as const, text: "y".repeat(500) })),
    );
    expect(tail.length).toBeLessThanOrEqual(2000);
    expect(tail.split("\n").length).toBeLessThanOrEqual(6);
  });

  it("keeps the newest turns of the ending when the budget runs out", () => {
    const turns: Turn[] = Array.from({ length: 6 }, (_, i) => ({
      role: "user" as const,
      text: `${i}`.repeat(400),
    }));
    const tail = conversationTail(turns);
    expect(tail.length).toBeLessThanOrEqual(2000);
    expect(tail).toContain("5".repeat(50));
    expect(tail).not.toContain("0".repeat(50));
    const lines = tail.split("\n");
    expect(lines.at(-1)).toContain("5".repeat(50));
    expect(lines[0]).not.toContain("5".repeat(50));

    const long: Turn[] = Array.from({ length: 30 }, (_, i) => ({
      role: "assistant" as const,
      text: `t${String(i).padStart(2, "0")} `.repeat(100),
    }));
    const summary = compactConversation(long);
    const ended = summary.slice(summary.indexOf("**How it ended**"));
    expect(ended).toContain("t29");
    expect(ended).not.toContain("t18");
    const opened = summary.slice(0, summary.indexOf("**How it ended**"));
    expect(opened).toContain("t00");
  });
});

describe("carry items", () => {
  const snap: StatusSnapshot = {
    written_at: "2026-08-14T06:00:00Z",
    dry_run: true,
    prs: [
      {
        number: 5012,
        state: "reviewing",
        title: "add retries",
        head_sha: "a",
        stale_recheck: 0,
        rounds: 2,
        last_verdict: "changes",
      },
      {
        number: 5013,
        state: "awaiting_author",
        title: "docs",
        head_sha: "b",
        stale_recheck: 0,
        paused: 1,
      },
    ],
    running_rounds: 1,
    total_spend_usd: 12.5,
    today_spend_usd: 1.25,
    digest_headline: "3 PRs reviewed, 1 escalation",
    heartbeat: "2026-08-14T06:00:00Z",
  };

  it("summarises the board snapshot by state, mode and spend", () => {
    const text = snapshotSummary(snap);
    expect(text).toContain("2 tracked PRs");
    expect(text).toContain("1 awaiting_author, 1 reviewing");
    expect(text).toContain("mode dry-run");
    expect(text).toContain("$12.50 total / $1.25 today");
    expect(text).toContain("#5013 awaiting_author [paused]");
  });

  it("degrades to empty (→ '—') with no snapshot and no digest", () => {
    expect(snapshotSummary(undefined)).toBe("");
    expect(digestLine(undefined, undefined)).toBe("");
    expect(digestLine(undefined, "local headline")).toBe("local headline");
    expect(digestLine(snap, "local headline")).toBe("3 PRs reviewed, 1 escalation");
  });

  it("lists unread alert files and alert-tier causes carried over from a past day", () => {
    const alertsDir = join(dir, "alerts");
    mkdirSync(alertsDir, { recursive: true });
    writeFileSync(
      join(alertsDir, "2026-08-14T05-00-00Z-overdue.json"),
      JSON.stringify({
        tier: "alert",
        cause: "round-overdue",
        pr: "5012",
        title: "round overdue",
        body: "",
      }),
    );
    writeFileSync(join(alertsDir, "2026-08-14T05-01-00Z-bad.json"), "{oops");
    const policyPath = join(dir, "state", "alert-policy.json");
    mkdirSync(dirname(policyPath), { recursive: true });
    writeFileSync(
      policyPath,
      JSON.stringify({
        day: "2026-08-13",
        causes: {
          "daemon-stale": {
            day: "2026-08-13",
            lastAt: 1,
            lastTier: "alert",
            folds: 2,
            bypassed: false,
          },
          chatter: { day: "2026-08-13", lastAt: 1, lastTier: "notice", folds: 0, bypassed: false },
        },
      }),
    );
    const text = openAlerts(alertsDir, policyPath, "2026-08-14");
    expect(text).toContain("[alert] round overdue (PR #5012)");
    expect(text).toContain("[malformed]");
    expect(text).toContain("cause `daemon-stale` last raised 2026-08-13");
    expect(text).toContain("+2 folded repeats");
    expect(text).not.toContain("chatter"); // notice tier is not "unresolved"
  });

  // A cause that routed again after its window restarted its window's
  // `folds`; the day's repeats are `folded`. MUTATION: print `folds` — red.
  it("carries over the day's folded repeats, not only the last window's", () => {
    const policyPath = join(dir, "state", "alert-policy.json");
    mkdirSync(dirname(policyPath), { recursive: true });
    writeFileSync(
      policyPath,
      JSON.stringify({
        day: "2026-08-13",
        causes: {
          "daemon-stale": {
            day: "2026-08-13",
            lastAt: 1,
            lastTier: "alert",
            folds: 0,
            bypassed: false,
            routed: 2,
            folded: 3,
          },
        },
      }),
    );
    expect(openAlerts(join(dir, "no-alerts"), policyPath, "2026-08-14")).toContain(
      "+3 folded repeats",
    );
  });

  it("quotes the alert knobs from config", () => {
    expect(alertKnobs(cfg({ cooldown_min: 20, overdue_grace_min: 30 }))).toContain(
      "per-cause cooldown: 20 min",
    );
  });
});

describe("day-open rendering", () => {
  it("fills every placeholder and leaves none behind", () => {
    const out = renderDayOpen(TEMPLATE, {
      date: "2026-08-14",
      timezone: "Asia/Tokyo",
      digest: "digest text",
      yesterday_summary: "summary text",
      yesterday_tail: "tail text",
      open_alerts: "alerts text",
      snapshot_summary: "snapshot text",
      alert_knobs: "knobs text",
    });
    expect(out).not.toMatch(/\{\{\w+\}\}/);
    for (const v of [
      "2026-08-14",
      "(Asia/Tokyo)",
      "digest text",
      "summary text",
      "tail text",
      "alerts text",
      "snapshot text",
      "knobs text",
    ]) {
      expect(out).toContain(v);
    }
  });

  it("renders an empty source as an explicit em dash, never a blank section", () => {
    const out = renderDayOpen(TEMPLATE, {
      date: "2026-08-14",
      timezone: "UTC",
      digest: "",
      yesterday_summary: "",
      yesterday_tail: "  ",
      open_alerts: "",
      snapshot_summary: "",
      alert_knobs: "",
    });
    expect(out).not.toMatch(/\{\{\w+\}\}/);
    expect(out.match(/^—$/gm)?.length).toBe(6);
  });
});

describe("the rollover sequence", () => {
  it("first start records the day and issues no docker call at all", async () => {
    const { runner, calls } = fakeDocker();
    const report = await rollover(runner).run();
    expect(report.verdict.kind).toBe("first-run");
    expect(calls).toEqual([]);
    expect(readRolloverState(join(dir, "state", "rollover.json"))?.last_open_date).toBe(
      "2026-08-14",
    );
  });

  it("a second start on the same day does nothing", async () => {
    const { runner, calls } = fakeDocker();
    await rollover(runner).run();
    const report = await rollover(runner).run();
    expect(report.verdict.kind).toBe("same-day");
    expect(report.dayOpenFile).toBeUndefined();
    expect(calls).toEqual([]);
  });

  it("a new day archives, compacts, assembles, kills and queues — in that order", async () => {
    writeRolloverState(join(dir, "state", "rollover.json"), {
      last_open_date: "2026-08-13",
      updated_at: "",
    });
    mkdirSync(join(dir, "feed"), { recursive: true });
    writeFileSync(
      join(dir, "feed", "snapshot.json"),
      JSON.stringify({
        written_at: "2026-08-14T06:00:00Z",
        dry_run: true,
        prs: [
          {
            number: 5012,
            state: "reviewing",
            title: "add retries",
            head_sha: "a",
            stale_recheck: false,
          },
        ],
        running_rounds: 1,
        total_spend_usd: 2,
        digest_headline: "yesterday: 3 PRs",
        heartbeat: "2026-08-14T06:00:00Z",
      }),
    );
    const convo = [
      JSON.stringify({ role: "user", content: "morning" }),
      JSON.stringify({ role: "assistant", content: "PR 5012 stalled overnight" }),
    ].join("\n");
    const { runner, calls } = fakeDocker({
      "ls -1t": "/home/qcr/.pi/agent/sessions/companion/abc.jsonl\n",
      "tail -c": convo,
    });

    const report = await rollover(runner).run();
    expect(report.verdict).toEqual({
      kind: "rollover",
      today: "2026-08-14",
      previous: "2026-08-13",
    });

    // Order: list → archive (stamped with YESTERDAY) → read → kill.
    const scripts = calls.map((c) => c.join(" "));
    expect(scripts[0]).toContain("ls -1t");
    expect(scripts[1]).toContain("archive/companion/2026-08-13");
    expect(scripts[1]).toContain("cp '/home/qcr/.pi/agent/sessions/companion/abc.jsonl'");
    expect(scripts[2]).toContain("tail -c");
    expect(scripts[3]).toContain("tmux kill-session -t companion");
    expect(report.archivedTo).toBe("/home/qcr/.pi/archive/companion/2026-08-13/session.jsonl");

    // All five carry items landed in the queued message.
    const queued = readFileSync(report.dayOpenFile!, "utf8");
    expect(report.dayOpenFile).toBe(
      join(dir, "repo", "inject", "companion", "2026-08-14-day-open.md"),
    );
    expect(queued).toContain("2026-08-14");
    expect(queued).toContain("yesterday: 3 PRs"); // digest
    expect(queued).toContain("PR 5012 stalled overnight"); // tail + summary
    expect(queued).toContain("1 tracked PR"); // snapshot
    expect(queued).toContain("per-cause cooldown"); // knobs
    expect(queued).not.toMatch(/\{\{\w+\}\}/);

    // And the day is recorded, so the next start is a same-day no-op.
    expect(readRolloverState(join(dir, "state", "rollover.json"))?.last_open_date).toBe(
      "2026-08-14",
    );
    expect((await rollover(runner).run()).verdict.kind).toBe("same-day");
  });

  it("rolls over cleanly when there is no previous conversation on the volume", async () => {
    writeRolloverState(join(dir, "state", "rollover.json"), {
      last_open_date: "2026-08-13",
      updated_at: "",
    });
    const { runner } = fakeDocker({ "ls -1t": "" });
    const report = await rollover(runner).run();
    expect(report.steps[0]).toBe("no previous conversation found");
    expect(report.archivedTo).toBeUndefined();
    expect(readFileSync(report.dayOpenFile!, "utf8")).toContain("Good morning");
  });

  // A lost `docker exec` is not an empty volume. Reading a failure as ""
  // would archive nothing, compact zero turns, publish "nothing happened
  // yesterday" to the companion as its opening context — and then record the
  // day, so it would never retry.
  describe("a lost docker exec defers the day instead of fabricating one", () => {
    /** Fails every exec whose script contains `failOn`; OK (from the table)
     * otherwise. The container-recreate race companion.ts documents. */
    function flakyDocker(
      failOn: string,
      answers: Record<string, string> = {},
    ): { runner: DockerRunner; calls: string[][] } {
      const calls: string[][] = [];
      const runner: DockerRunner = async (argv) => {
        calls.push(argv);
        const script = argv[argv.length - 1] ?? "";
        if (script.includes(failOn))
          return { ok: false, stdout: "", stderr: "Error: No such container: companion", code: 1 };
        for (const [needle, out] of Object.entries(answers))
          if (script.includes(needle)) return OK(out);
        return OK();
      };
      return { runner, calls };
    }

    const statePath = (): string => join(dir, "state", "rollover.json");

    it("a failed listing writes no day-open, kills nothing and leaves the day UNRECORDED", async () => {
      writeRolloverState(statePath(), { last_open_date: "2026-08-13", updated_at: "" });
      const { runner, calls } = flakyDocker("ls -1t");
      const report = await rollover(runner).run();

      expect(report.verdict.kind).toBe("rollover");
      expect(report.deferred).toMatch(/could not list the previous conversation/);
      expect(report.dayOpen).toBeUndefined();
      expect(report.dayOpenFile).toBeUndefined();
      // Nothing after the listing ran: no archive, no read, and above all no
      // kill-session — yesterday's conversation is still there to roll over.
      expect(calls.map((c) => c.join(" ")).some((s) => s.includes("kill-session"))).toBe(false);
      expect(calls).toHaveLength(1);
      // And the day is NOT recorded, so the next start retries the whole thing.
      expect(readRolloverState(statePath())?.last_open_date).toBe("2026-08-13");
      const retry = await rollover(flakyDocker("nothing-fails", { "ls -1t": "" }).runner).run();
      expect(retry.verdict.kind).toBe("rollover");
      expect(retry.deferred).toBeUndefined();
      expect(readRolloverState(statePath())?.last_open_date).toBe("2026-08-14");
    });

    it("a failed conversation read defers too — an unread conversation is not an empty one", async () => {
      writeRolloverState(statePath(), { last_open_date: "2026-08-13", updated_at: "" });
      const { runner, calls } = flakyDocker("tail -c", {
        "ls -1t": "/home/qcr/.pi/agent/sessions/companion/abc.jsonl\n",
      });
      const report = await rollover(runner).run();

      expect(report.deferred).toMatch(/could not read .*abc\.jsonl/);
      expect(report.dayOpenFile).toBeUndefined();
      expect(calls.map((c) => c.join(" ")).some((s) => s.includes("kill-session"))).toBe(false);
      expect(readRolloverState(statePath())?.last_open_date).toBe("2026-08-13");
    });

    // A kill that FAILED is not a session that was absent: queuing the
    // day-open and recording the day would hand it to yesterday's still-live
    // conversation (spawnPi adopts a running session) and never retry.
    function killFails(stderr: string): { runner: DockerRunner; calls: string[][] } {
      const calls: string[][] = [];
      const runner: DockerRunner = async (argv) => {
        calls.push(argv);
        if (argv.includes("kill-session")) return { ok: false, stdout: "", stderr, code: 1 };
        const script = argv[argv.length - 1] ?? "";
        if (script.includes("ls -1t"))
          return OK("/home/qcr/.pi/agent/sessions/companion/abc.jsonl\n");
        return OK();
      };
      return { runner, calls };
    }

    it("a failed kill-session defers: no day-open, the day stays UNRECORDED", async () => {
      writeRolloverState(statePath(), { last_open_date: "2026-08-13", updated_at: "" });
      const report = await rollover(killFails("Error response from daemon: timeout").runner).run();
      expect(report.deferred).toMatch(/could not stop the companion session/);
      expect(report.dayOpenFile).toBeUndefined();
      expect(readRolloverState(statePath())?.last_open_date).toBe("2026-08-13");
    });

    it("a kill that finds no session is the state we wanted — the rollover completes", async () => {
      for (const stderr of [
        "can't find session: companion",
        "no server running on /tmp/tmux-1000/default",
        // tmux 3.x with no socket at all (a freshly started container).
        "error connecting to /tmp/tmux-1000/default (No such file or directory)",
      ]) {
        writeRolloverState(statePath(), { last_open_date: "2026-08-13", updated_at: "" });
        const report = await rollover(killFails(stderr).runner).run();
        expect(report.deferred).toBeUndefined();
        expect(report.dayOpenFile).toBeDefined();
        expect(readRolloverState(statePath())?.last_open_date).toBe("2026-08-14");
      }
    });

    // This gates the two above: a torn rollover.json read as a fresh
    // installation would let `record()` stamp today over it, and the whole
    // sequence — docker calls, deferral, retry — would never happen.
    it("an unreadable state file defers everything, records nothing and never re-fires the interview", async () => {
      const p = statePath();
      mkdirSync(dirname(p), { recursive: true });
      const TORN = '{\n  "last_open_date": "2026-08-13"';
      writeFileSync(p, TORN);
      const { runner, calls } = fakeDocker({ "ls -1t": "/x/abc.jsonl\n" });

      const report = await rollover(runner, { firstRun: true }).run();

      expect(report.verdict.kind).toBe("unknown");
      expect(report.deferred).toMatch(/exists but cannot be read/);
      expect(calls).toEqual([]); // nothing was asked of the container
      expect(report.dayOpenFile).toBeUndefined();
      // The state file is untouched — not stamped with today, so the next
      // start still sees the problem instead of a silently "rolled over" day.
      expect(readFileSync(p, "utf8")).toBe(TORN);
      // And the first-run interview did NOT fire: interviewDue(marker,
      // undefined) is true, so continuing past the deferral would re-greet an
      // installation that was set up months ago.
      expect(report.interviewFile).toBeUndefined();

      // Repaired: the deferred rollover actually happens on the next start.
      writeRolloverState(p, { last_open_date: "2026-08-13", updated_at: "" });
      const retry = await rollover(fakeDocker({ "ls -1t": "" }).runner).run();
      expect(retry.verdict.kind).toBe("rollover");
      expect(retry.deferred).toBeUndefined();
      expect(readRolloverState(p)?.last_open_date).toBe("2026-08-14");
    });

    it("record() keeps the interview mark from the state run() already read, not a second read", async () => {
      const p = statePath();
      writeRolloverState(p, {
        last_open_date: "2026-08-13",
        updated_at: "",
        first_run_interviewed: "2026-07-01",
      });
      await rollover(fakeDocker({ "ls -1t": "" }).runner).run();
      expect(readRolloverState(p)?.first_run_interviewed).toBe("2026-07-01");
      expect(readRolloverState(p)?.last_open_date).toBe("2026-08-14");
    });

    it("an empty volume is still a real answer — it rolls over and says so", async () => {
      writeRolloverState(statePath(), { last_open_date: "2026-08-13", updated_at: "" });
      const report = await rollover(fakeDocker({ "ls -1t": "" }).runner).run();
      expect(report.deferred).toBeUndefined();
      expect(report.steps[0]).toBe("no previous conversation found");
      expect(readRolloverState(statePath())?.last_open_date).toBe("2026-08-14");
    });

    it("a failed ARCHIVE is loud but not a deferral — the day-open is still assembled from real turns", async () => {
      writeRolloverState(statePath(), { last_open_date: "2026-08-13", updated_at: "" });
      const convo = JSON.stringify({ role: "assistant", content: "PR 5012 stalled overnight" });
      const { runner } = flakyDocker("mkdir -p", { "ls -1t": "/x/abc.jsonl\n", "tail -c": convo });
      const report = await rollover(runner).run();
      expect(report.deferred).toBeUndefined();
      expect(report.archivedTo).toBeUndefined();
      expect(report.steps.some((s) => s.includes("archive FAILED"))).toBe(true);
      // The failure and its cause reach the operator, not only the step log.
      expect(report.warnings).toEqual([
        "archive FAILED — /x/abc.jsonl is unarchived (it remains on the volume): Error: No such container: companion",
      ]);
      expect(readFileSync(report.dayOpenFile!, "utf8")).toContain("PR 5012 stalled overnight");
    });

    it("a second start that finds the day already rolled over by another start kills nothing and queues nothing", async () => {
      writeRolloverState(statePath(), { last_open_date: "2026-08-13", updated_at: "" });
      const calls: string[][] = [];
      const runner: DockerRunner = async (argv) => {
        calls.push(argv);
        const script = argv[argv.length - 1] ?? "";
        if (script.includes("ls -1t")) return OK("/x/abc.jsonl\n");
        if (script.includes("tail -c")) {
          // Meanwhile the other TUI finished its rollover and spawned pi.
          writeRolloverState(statePath(), { last_open_date: "2026-08-14", updated_at: "" });
          return OK("");
        }
        return OK();
      };
      const report = await rollover(runner).run();
      expect(report.deferred).toBeUndefined();
      expect(report.dayOpenFile).toBeUndefined();
      expect(calls.some((c) => c.includes("kill-session"))).toBe(false);
      expect(report.steps.at(-1)).toMatch(/another start already rolled the day over/);
      expect(report.stoodDown).toMatch(/another start already rolled the day over/);
    });
  });

  it("QCR_FAKE_TODAY drives the whole sequence (how the smoke script fakes a day)", async () => {
    writeRolloverState(join(dir, "state", "rollover.json"), {
      last_open_date: "2026-08-14",
      updated_at: "",
    });
    const { runner } = fakeDocker({ "ls -1t": "" });
    const report = await rollover(runner, { env: { QCR_FAKE_TODAY: "2026-08-15" } }).run();
    expect(report.verdict).toEqual({
      kind: "rollover",
      today: "2026-08-15",
      previous: "2026-08-14",
    });
  });
});

describe("first-run interview", () => {
  const markerPath = (): string => join(dir, "state", "companion", "first-run.json");
  const writeMarker = (): void => {
    mkdirSync(dirname(markerPath()), { recursive: true });
    writeFileSync(markerPath(), JSON.stringify({ completed_at: "2026-08-14T08:00:00Z" }));
  };

  it("interviewDue: fallback (no state ever), marker, delivered-once, existing install", () => {
    const marker = { completed_at: "2026-08-14T08:00:00Z" };
    // No rollover state has ever existed ⇒ due, wizard or not.
    expect(interviewDue(undefined, undefined)).toBe(true);
    expect(interviewDue(marker, undefined)).toBe(true);
    // The wizard's marker on an installation with no interview on record ⇒ due.
    expect(interviewDue(marker, { last_open_date: "2026-08-14", updated_at: "" })).toBe(true);
    // Delivered once ⇒ never again, marker or not.
    expect(
      interviewDue(marker, {
        last_open_date: "2026-08-14",
        updated_at: "",
        first_run_interviewed: "2026-08-14",
      }),
    ).toBe(false);
    expect(
      interviewDue(undefined, {
        last_open_date: "2026-08-14",
        updated_at: "",
        first_run_interviewed: "2026-08-14",
      }),
    ).toBe(false);
    // An existing installation (state, no marker) never gets one.
    expect(interviewDue(undefined, { last_open_date: "2026-08-13", updated_at: "" })).toBe(false);
  });

  it("reads the wizard's marker contract and rejects junk", () => {
    writeMarker();
    expect(readFirstRunMarker(markerPath())).toEqual({ completed_at: "2026-08-14T08:00:00Z" });
    writeFileSync(markerPath(), "{oops");
    expect(readFirstRunMarker(markerPath())).toBeUndefined();
    writeFileSync(markerPath(), JSON.stringify({ completed_at: "" }));
    expect(readFirstRunMarker(markerPath())).toBeUndefined();
    expect(readFirstRunMarker(join(dir, "nope.json"))).toBeUndefined();
  });

  it("renderFirstRun fills every placeholder; an empty snapshot renders as an em dash", () => {
    const template = readFileSync(join(repoRoot, "prompts", "companion-first-run.md"), "utf8");
    const out = renderFirstRun(template, {
      date: "2026-08-14",
      owner: "Casey",
      snapshot_summary: "",
    });
    expect(out).not.toMatch(/\{\{\w+\}\}/);
    expect(out).toContain("**2026-08-14**");
    expect(out).toContain("**Casey**");
    expect(out).toContain("—");
  });

  it("fresh installation (no rollover state ever): greeting + interview fire exactly once", async () => {
    const { runner, calls } = fakeDocker();
    const report = await rollover(runner, { firstRun: true }).run();
    expect(report.verdict.kind).toBe("first-run");
    expect(calls).toEqual([]); // still no docker call — nothing to archive or kill
    expect(report.interviewFile).toBe(
      join(dir, "repo", "inject", "companion", firstRunFileName("2026-08-14")),
    );
    const queued = readFileSync(report.interviewFile!, "utf8");
    expect(queued).toContain("first-run"); // no leftover placeholders either
    expect(queued).not.toMatch(/\{\{\w+\}\}/);
    // Delivered is recorded in the rollover state, beside the day.
    const state = readRolloverState(join(dir, "state", "rollover.json"));
    expect(state?.last_open_date).toBe("2026-08-14");
    expect(state?.first_run_interviewed).toBe("2026-08-14");
    // A second start the same day: nothing at all.
    const again = await rollover(runner, { firstRun: true }).run();
    expect(again.verdict.kind).toBe("same-day");
    expect(again.interviewFile).toBeUndefined();
    expect(again.dayOpenFile).toBeUndefined();
  });

  it("later days run the normal day-open — and the delivered mark survives the rollover rewrite", async () => {
    const { runner } = fakeDocker({ "ls -1t": "" });
    await rollover(runner, { firstRun: true }).run(); // day 1: interview
    const day2 = await rollover(runner, {
      firstRun: true,
      env: { QCR_FAKE_TODAY: "2026-08-15" },
    }).run();
    expect(day2.verdict.kind).toBe("rollover");
    expect(day2.dayOpenFile).toBeDefined();
    expect(readFileSync(day2.dayOpenFile!, "utf8")).toContain("Good morning");
    expect(day2.interviewFile).toBeUndefined();
    // record() preserved the mark, so a marker landing later still never re-fires.
    expect(readRolloverState(join(dir, "state", "rollover.json"))?.first_run_interviewed).toBe(
      "2026-08-14",
    );
    writeMarker();
    const day3 = await rollover(runner, {
      firstRun: true,
      env: { QCR_FAKE_TODAY: "2026-08-16" },
    }).run();
    expect(day3.interviewFile).toBeUndefined();
  });

  it("wizard marker on an installation with prior state: interview fires once, same-day", async () => {
    // The wizard finished AFTER a first TUI start already recorded the day.
    writeRolloverState(join(dir, "state", "rollover.json"), {
      last_open_date: "2026-08-14",
      updated_at: "",
    });
    writeMarker();
    const { runner, calls } = fakeDocker();
    const report = await rollover(runner, { firstRun: true }).run();
    expect(report.verdict.kind).toBe("same-day");
    expect(report.interviewFile).toBeDefined();
    expect(calls).toEqual([]);
    // Exactly once: the next start sees the mark.
    const again = await rollover(runner, { firstRun: true }).run();
    expect(again.interviewFile).toBeUndefined();
  });

  it("an existing installation without the marker never gets the interview", async () => {
    writeRolloverState(join(dir, "state", "rollover.json"), {
      last_open_date: "2026-08-13",
      updated_at: "",
    });
    const { runner } = fakeDocker({ "ls -1t": "" });
    const report = await rollover(runner, { firstRun: true }).run();
    expect(report.verdict.kind).toBe("rollover"); // normal day-open, nothing else
    expect(report.interviewFile).toBeUndefined();
  });

  it("a missing template degrades to a step note — the start is never blocked", async () => {
    const { runner } = fakeDocker();
    const report = await rollover(runner, {
      firstRunTemplatePath: join(dir, "no-such-template.md"),
    }).run();
    expect(report.verdict.kind).toBe("first-run");
    expect(report.interviewFile).toBeUndefined();
    expect(report.steps.some((s) => s.includes("template unreadable"))).toBe(true);
    // Not marked delivered: fixing the template lets the next start deliver it
    // — on an install with no wizard marker too, where the state now exists.
    const state = readRolloverState(join(dir, "state", "rollover.json"));
    expect(state?.first_run_interviewed).toBeUndefined();
    expect(state?.first_run_owed).toBe("2026-08-14");
    const next = await rollover(fakeDocker().runner, {
      firstRun: true,
      now: () => new Date("2026-08-14T10:00:00Z"),
    }).run();
    expect(next.verdict.kind).toBe("same-day");
    expect(next.interviewFile).toBeDefined();
    const after = readRolloverState(join(dir, "state", "rollover.json"));
    expect(after?.first_run_interviewed).toBe("2026-08-14");
    expect(after?.first_run_owed).toBeUndefined();
    // Delivered once: a later start does not deliver it again.
    const third = await rollover(fakeDocker().runner, { firstRun: true }).run();
    expect(third.interviewFile).toBeUndefined();
  });

  it("without the first-run wiring the rollover behaves exactly as before", async () => {
    const { runner } = fakeDocker();
    const report = await rollover(runner).run();
    expect(report.verdict.kind).toBe("first-run");
    expect(report.interviewFile).toBeUndefined();
  });
});

describe("alert-policy persistence and the Warsaw day boundary", () => {
  const alert = (cause: string, tier: "notice" | "alert" = "notice"): AlertRecord => ({
    tier,
    cause,
    pr: null,
    title: cause,
    body: "",
    ts: "2026-08-14T09:00:00Z",
    file: `${cause}.json`,
  });

  it("survives a TUI restart inside the same day — the fold memory is not re-armed", () => {
    const path = join(dir, "state", "alert-policy.json");
    const now = () => new Date("2026-08-14T09:00:00Z");
    const first = new AlertPolicy(20, now, filePolicyStore(path));
    expect(first.decide(alert("daemon-stale")).action).toBe("route");
    expect(readPolicyState(path)?.day).toBe("2026-08-14");

    // A fresh process, same day: the cause is still inside its cooldown.
    const second = new AlertPolicy(20, now, filePolicyStore(path));
    const d = second.decide(alert("daemon-stale"));
    expect(d).toEqual({ action: "fold", count: 1 });
    expect(second.totalFolds()).toBe(1);
    expect(readPolicyState(path)?.causes["daemon-stale"]?.folds).toBe(1);
  });

  it("resets on a new ops day (configured zone), including the once-a-day escalation bypass", () => {
    const path = join(dir, "state", "alert-policy.json");
    // 21:30Z on 2026-08-13 is 23:30 Warsaw; 22:30Z is already the 14th.
    let clock = new Date("2026-08-13T21:30:00Z");
    const policy = new AlertPolicy(120, () => clock, filePolicyStore(path), "Europe/Warsaw");
    expect(policy.decide(alert("daemon-stale")).action).toBe("route");
    clock = new Date("2026-08-13T21:40:00Z");
    expect(policy.decide(alert("daemon-stale")).action).toBe("fold");
    // Cross the zone's midnight — still inside the 120-minute cooldown by wall time.
    clock = new Date("2026-08-13T22:30:00Z");
    expect(policy.decide(alert("daemon-stale")).action).toBe("route");
    expect(readPolicyState(path)?.day).toBe("2026-08-14");
    expect(policy.totalFolds()).toBe(0);
  });

  it("discards a state file from an earlier day rather than importing it", () => {
    const path = join(dir, "state", "alert-policy.json");
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(
      path,
      JSON.stringify({
        day: "2026-08-13",
        causes: {
          x: { day: "2026-08-13", lastAt: Date.now(), lastTier: "alert", folds: 9, bypassed: true },
        },
      }),
    );
    const policy = new AlertPolicy(
      20,
      () => new Date("2026-08-14T09:00:00Z"),
      filePolicyStore(path),
    );
    expect(policy.folds("x")).toBe(0);
    expect(policy.decide(alert("x")).action).toBe("route");
  });

  it("works with no store at all (the C2 constructor still type-checks)", () => {
    const policy = new AlertPolicy(20, () => new Date("2026-08-14T09:00:00Z"));
    expect(policy.decide(alert("y")).action).toBe("route");
    expect(policy.decide(alert("y")).action).toBe("fold");
  });
});

describe("who said what yesterday", () => {
  // The inject bridge delivers every wake — the day-open itself, the
  // first-run interview, the TUI's asks, the inbox's alerts — through pi's
  // USER role, marked with `<!-- qcr-inject:<file> -->`. A transcript reader
  // that trusts the role hands the owner words he never typed.
  // MUTATION: drop the marker check in parseConversation — this fails.
  it("a user-role turn carrying the inject bridge's marker is automated, never the owner's", () => {
    const jsonl = [
      JSON.stringify({
        role: "user",
        content: [
          {
            type: "text",
            text: `Good morning. It's **2026-08-13**.\n\n${injectMarker("2026-08-13-day-open.md")}`,
          },
        ],
      }),
      JSON.stringify({ role: "assistant", content: "quiet night" }),
      JSON.stringify({ role: "user", content: "thanks" }),
    ].join("\n");
    const turns = parseConversation(jsonl);
    const summary = compactConversation(turns, undefined, "Casey");
    expect(summary).toContain("3 turns (1 from Casey, 1 automated)");
    expect(summary).toContain("- **automated**: Good morning.");
    expect(summary).toContain("- **Casey**: thanks");
    expect(summary).not.toContain("**Casey**: Good morning");
    expect(summary).not.toContain("qcr-inject"); // the marker is plumbing, not content
    const tail = conversationTail(turns);
    expect(tail).toContain("- **automated**: Good morning.");
    expect(tail).not.toContain("**the operator**: Good morning");
  });
});

describe("the day-open's template is filled in one pass", () => {
  const sources = (over: Partial<Parameters<typeof renderDayOpen>[1]> = {}) => ({
    date: "2026-08-14",
    timezone: "UTC",
    digest: "d",
    yesterday_summary: "s",
    yesterday_tail: "t",
    open_alerts: "ALERT-LIST",
    snapshot_summary: "b",
    alert_knobs: "k",
    ...over,
  });

  // MUTATION: substitute key by key (a replaceAll per placeholder) — the
  // summary's literal `{{open_alerts}}` becomes the alert list.
  it("a placeholder spelled inside carried text stays literal — no later key rewrites it", () => {
    const out = renderDayOpen(
      TEMPLATE,
      sources({ yesterday_summary: "we talked about the {{open_alerts}} slot" }),
    );
    expect(out).toContain("we talked about the {{open_alerts}} slot");
    expect(out.split("ALERT-LIST")).toHaveLength(2); // its own section only
  });

  // MUTATION: pass the value as a replacement STRING — `$&`, `$$` and the
  // rest are rewritten.
  it("dollar sequences in carried text are verbatim", () => {
    const text = "spent $$5, then $& and $' and $` and $1";
    const out = renderDayOpen(TEMPLATE, sources({ yesterday_tail: text }));
    expect(out).toContain(text);
  });

  it("the first-run interview fills the same way", () => {
    const template = readFileSync(join(repoRoot, "prompts", "companion-first-run.md"), "utf8");
    const out = renderFirstRun(template, {
      date: "2026-08-14",
      owner: "Casey $& {{date}}",
      snapshot_summary: "",
    });
    expect(out).toContain("**Casey $& {{date}}**");
  });
});

describe("what the day-open says about time and the board", () => {
  const statePath = (): string => join(dir, "state", "rollover.json");
  const snapshot = (over: Partial<StatusSnapshot>): StatusSnapshot => ({
    written_at: "2026-08-14T08:00:00Z",
    dry_run: true,
    prs: [],
    running_rounds: 0,
    total_spend_usd: 10,
    today_spend_usd: 0.5,
    heartbeat: "2026-08-14T08:00:00Z",
    ...over,
  });
  const pr = (number: number): StatusSnapshot["prs"][number] => ({
    number,
    state: "reviewing",
    title: `pr ${number}`,
    head_sha: "a",
    stale_recheck: 0,
  });
  const writeFeed = (snap: StatusSnapshot): void => {
    mkdirSync(join(dir, "feed"), { recursive: true });
    writeFileSync(join(dir, "feed", "snapshot.json"), JSON.stringify(snap));
  };

  // MUTATION: put "(Europe/Warsaw)" back into the template — this fails.
  it("names the configured ops zone — UTC on a default install — never a hard-coded one", async () => {
    writeRolloverState(statePath(), { last_open_date: "2026-08-13", updated_at: "" });
    const utc = await rollover(fakeDocker({ "ls -1t": "" }).runner).run();
    expect(utc.dayOpen).toContain("It's **2026-08-14** (UTC)");
    expect(utc.dayOpen).not.toContain("Warsaw");
    writeRolloverState(statePath(), { last_open_date: "2026-08-13", updated_at: "" });
    const ny = await rollover(fakeDocker({ "ls -1t": "" }).runner, {
      timeZone: "America/New_York",
    }).run();
    expect(ny.dayOpen).toContain("It's **2026-08-14** (America/New_York)");
  });

  // The feed copy is written by the companion channels, which are wired only
  // AFTER the rollover: at the rollover it is the last session's — yesterday's.
  // MUTATION: read only the feed file in buildDayOpen — this fails.
  it("the board is the freshest snapshot the TUI holds, not the feed's copy from yesterday", async () => {
    writeRolloverState(statePath(), { last_open_date: "2026-08-13", updated_at: "" });
    writeFeed(
      snapshot({ written_at: "2026-08-13T21:00:00Z", prs: [pr(1)], today_spend_usd: 9.99 }),
    );
    const live = snapshot({ written_at: "2026-08-14T08:59:00Z", prs: [pr(1), pr(2)] });
    const report = await rollover(fakeDocker({ "ls -1t": "" }).runner, {
      snapshot: () => live,
    }).run();
    expect(report.dayOpen).toContain("2 tracked PRs");
    expect(report.dayOpen).toContain("$0.50 today");
    expect(report.dayOpen).not.toContain("$9.99");
  });

  // MUTATION: drop the stale check in snapshotSummary — yesterday's spend
  // reads as today's.
  it("a snapshot from an earlier ops day is said to be stale, and its day's spend is never 'today'", async () => {
    writeRolloverState(statePath(), { last_open_date: "2026-08-13", updated_at: "" });
    writeFeed(
      snapshot({ written_at: "2026-08-13T21:00:00Z", prs: [pr(1)], today_spend_usd: 9.99 }),
    );
    const report = await rollover(fakeDocker({ "ls -1t": "" }).runner, {
      snapshot: () => undefined, // the TUI has not polled yet
    }).run();
    expect(report.dayOpen).toMatch(/STALE — the newest board snapshot is from 2026-08-13/);
    expect(report.dayOpen).toContain("$9.99 on 2026-08-13");
    expect(report.dayOpen).not.toContain("$9.99 today");
  });

  it("the first-run interview takes the same board", async () => {
    writeFeed(snapshot({ written_at: "2026-08-13T21:00:00Z", prs: [pr(1)] }));
    const live = snapshot({ written_at: "2026-08-14T08:59:00Z", prs: [pr(1), pr(2), pr(3)] });
    const report = await rollover(fakeDocker().runner, {
      firstRun: true,
      snapshot: () => live,
    }).run();
    expect(report.interview).toContain("3 tracked PRs");
  });
});

describe("a conversation longer than the bounded read", () => {
  const statePath = (): string => join(dir, "state", "rollover.json");

  /** Answers `tail -c N` with the last N bytes of `file`, as tail does. */
  function tailDocker(file: string): DockerRunner {
    return async (argv) => {
      const script = argv[argv.length - 1] ?? "";
      if (script.includes("ls -1t")) return OK("/x/abc.jsonl\n");
      const m = /tail -c (\d+)/.exec(script);
      if (m) return OK(Buffer.from(file, "utf8").subarray(-Number(m[1])).toString("utf8"));
      return OK();
    };
  }
  const turnLine = (i: number): string =>
    JSON.stringify({
      role: i % 2 === 0 ? "user" : "assistant",
      content: `turn ${String(i).padStart(4, "0")} ${"x".repeat(900)}`,
    });

  // MUTATION: drop the partial flag from readConversation — the suffix's
  // first turns are presented as how yesterday opened.
  it("is said to be partial: its turn count and its opening are not claimed for the whole day", async () => {
    writeRolloverState(statePath(), { last_open_date: "2026-08-13", updated_at: "" });
    const big = Array.from({ length: 1000 }, (_, i) => turnLine(i)).join("\n");
    expect(Buffer.byteLength(big)).toBeGreaterThan(CONVERSATION_READ_BYTES);
    const report = await rollover(tailDocker(big)).run();
    expect(report.dayOpen).not.toContain("How it opened");
    expect(report.dayOpen).toContain("**Earliest turns read**");
    expect(report.dayOpen).toMatch(/only its last 400 KB could be read/);
    expect(report.dayOpen).not.toContain("turn 0000"); // the real opening was never read
    expect(report.dayOpen).not.toMatch(/Yesterday: \d+ turns \(/);
  });

  it("a conversation inside the bound is whole — its opening is the day's", async () => {
    writeRolloverState(statePath(), { last_open_date: "2026-08-13", updated_at: "" });
    const small = Array.from({ length: 10 }, (_, i) => turnLine(i)).join("\n");
    const report = await rollover(tailDocker(small)).run();
    expect(report.dayOpen).toContain("How it opened");
    expect(report.dayOpen).toContain("turn 0000");
    expect(report.dayOpen).toMatch(/Yesterday: 10 turns \(5 from the operator\)/);
  });
});

describe("overlapping starts on the same new day", () => {
  const statePath = (): string => join(dir, "state", "rollover.json");
  const lockPath = (): string => `${statePath()}.lock`;

  // Both starts read "yesterday" before either records today; without a
  // lock around check → kill → record, the later one passes the final check
  // and its kill ends the conversation the earlier one just spawned.
  // MUTATION: drop the lock in run() — B kills.
  it("the later start never kills while the earlier one is between its check and its record", async () => {
    writeRolloverState(statePath(), { last_open_date: "2026-08-13", updated_at: "" });
    let releaseA!: () => void;
    const gateA = new Promise<void>((r) => (releaseA = r));
    let reachedA!: () => void;
    const aAtKill = new Promise<void>((r) => (reachedA = r));
    const runnerA: DockerRunner = async (argv) => {
      if (argv.includes("kill-session")) {
        reachedA();
        await gateA;
      }
      return OK(); // no previous conversation: the listing answers empty
    };
    const a = rollover(runnerA).run();
    await aAtKill;

    const killsB: string[][] = [];
    const runnerB: DockerRunner = async (argv) => {
      if (argv.includes("kill-session")) killsB.push(argv);
      return OK();
    };
    const b = await rollover(runnerB).run();
    expect(killsB).toEqual([]);
    expect(b.dayOpenFile).toBeUndefined();
    expect(b.stoodDown).toMatch(/another start is rolling the day over/);
    expect(readRolloverState(statePath())?.last_open_date).toBe("2026-08-13");

    releaseA();
    const ra = await a;
    expect(ra.stoodDown).toBeUndefined();
    expect(ra.dayOpenFile).toBeDefined();
    expect(readRolloverState(statePath())?.last_open_date).toBe("2026-08-14");
    expect(existsSync(lockPath())).toBe(false); // released
  });

  it("the lock is released on a deferral too", async () => {
    writeRolloverState(statePath(), { last_open_date: "2026-08-13", updated_at: "" });
    const runner: DockerRunner = async (argv) =>
      argv.includes("kill-session")
        ? { ok: false, stdout: "", stderr: "Error response from daemon: timeout", code: 1 }
        : OK();
    const report = await rollover(runner).run();
    expect(report.deferred).toMatch(/could not stop the companion session/);
    expect(existsSync(lockPath())).toBe(false);
  });

  // A start that died holding the lock must not hold every later morning.
  it("a lock older than the stale bound is a dead start's: taken, and the day rolls over", async () => {
    writeRolloverState(statePath(), { last_open_date: "2026-08-13", updated_at: "" });
    writeFileSync(lockPath(), "qcr-tui 1 2026-08-14T08:00:00Z\n");
    const old = (Date.now() - ROLLOVER_LOCK_STALE_MS - 60_000) / 1000;
    utimesSync(lockPath(), old, old);
    const report = await rollover(fakeDocker({ "ls -1t": "" }).runner).run();
    expect(report.stoodDown).toBeUndefined();
    expect(report.dayOpenFile).toBeDefined();
    expect(existsSync(lockPath())).toBe(false);
  });
});
