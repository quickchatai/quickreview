// Legacy-acceptance belts — permanent, not cleanup candidates.
//
// The tier split (owner_legacy → owner + system) and the command rename
// (flag-owner-legacy → flag-owner) follow the codebase's established pattern for
// retired spellings (ESCALATE → NEEDS_HUMAN in normalizeVerdict): the old
// string is accepted on input forever and folded to the current vocabulary at
// parse time, and the new spelling is the only one ever emitted. Live state
// makes the input side non-negotiable: origin records written before the
// rename sit on disk, slack_events rows sit in state.db, and frozen prompts
// (rule 6 — a correcting reseed is the owner's to ratify) plus long-lived
// overseer sessions keep emitting `flag-owner-legacy`.
//
// Every fold lives here, in one file, so a "dead code" sweep cannot remove
// one silently: deleting a fold breaks this file by name, and this header is
// the explanation the deleter must argue with. If you are here to clean up —
// don't. Removing an entry needs proof that no pre-rename state and no
// old-prompt session can still reach the daemon, which in practice means
// the owner's explicit call, recorded in the tracker.
//
// The folds:
//   1. tier string  "owner_legacy"      → "owner"      (foldSlackTier, src/state.ts;
//      applied by parseOriginRecord in src/slack/origin.ts and by
//      StateStore.slackEvent in src/state.ts)
//   2. command name "flag-owner-legacy" → "flag-owner" (LEGACY_COMMAND_NAMES,
//      validateCommand in src/commands.ts)
//   3. /qcr-review's retired arguments (parseReviewCommand,
//      packages/pi-plugin/src/plugin/args.ts): "--full" → the full preset,
//      "--branch" → the bare command's branch, "--to LIST" → accepted, its
//      "json" still the JSON result. Skills and saved prompts still type them;
//      ADR 0001's exception covers the command names, never these.
//   4. pass tier names: the ladder has two spellings ("terra-med" / "sol-med" /
//      "sol-high" and "light" / "standard" / "deep"), one emitted, both read
//      (foldTier and foldAgentName, packages/pi-plugin/src/types.ts). A
//      config.toml, a profile committed in someone else's repository, a bench
//      plan's `--config` lever, a stored round or ledger row and, longest of
//      all, a sticky PR session's transcript keep the name they were written
//      with, so the session goes on calling `pass-x--sol-high` and writing
//      `tier: "sol-high"` for as long as its pull request lives.
//   5. the [models] keys: `conversation` and `default` are the review's
//      `model` (parseModels, packages/pi-plugin/src/reviewconfig.ts; as
//      `--config` levers, applyConfigOverrides in engine/context.ts), and
//      `[models.pricing]` is a table a file may carry. Every config.toml
//      written before `model` existed names its models this way, and so does
//      every recorded bench plan.
//   6. the model credential's older spellings: the single key file
//      `<secrets>/openai_api_key` is still read, as the variable it always
//      was (modelEnvFrom, src/modelenv.ts; the newer spelling is one file per
//      variable under `model-env/`), and the two choices an older wizard
//      recorded for its model step, `llm_auth_route` and `llm_model_prefix`,
//      load under any value and are read by nothing
//      (src/onboard/choices.ts). Every install set up before the model step
//      stopped asking carries the keys in its checklist, and every install
//      that pasted a key carries the file.
//   7. the local review's shared state file: a build that kept one state per
//      target saved every profile's rounds under the target's own key, and
//      a profile with no file of its own yet still builds on that file when
//      its last round was saved under the same profile (loadProfileState,
//      packages/pi-plugin/src/reviewstate.ts). Every repo reviewed under a
//      named profile before states were kept per profile has that file.
//      Retired for a named profile, by design: a shared round with no
//      recorded coverage (saved before 1.5.0). `--profile NAME` one-off runs
//      were saved there too, so such a round's profile is unknown, and a
//      named profile reviews that target in full once rather than take
//      another profile's round as its own. `covers` keeps taking a
//      no-coverage round for the profile whose own file it is.
//   8. a companion-inbox item that names no anomaly: the TUI reads the kind
//      from its `ANOMALY (<kind>)` header line, ` — PR #<n>` for a PR's
//      (bridgedAnomalyCause, src/tui/alerts.ts), to file its alert under the
//      cause the same incident's status.json bridge uses. A daemon built
//      before items carried their `anomaly` writes every item this way, and
//      the inbox keeps an item until a TUI pulls it.
//   9. a feedback receipt's unscoped comment episode: before episodes named
//      the GitHub object, a [feedback] top-level comment and a review body
//      were both `episode=comment-<id>`, and the companion wrote its
//      #adjudication / #feedback-review / #feedback-action receipts under
//      that name. They are `issue-comment-<id>` and `review-body-<id>` now
//      (`comment-<id>` is the review comment's alone), and an old receipt
//      still settles its signal while no other signal on the PR claims the
//      old name (feedbackPresentation, src/tui/feedbacktab.ts). The receipts
//      live in reviewer memory for good.
//  10. the PR timeline's merge: an older daemon's `qcr metrics --pr` named a
//      merged close kind `close`, labelled "merged"; the current one names it
//      `merge`. The TUI may read either build's payload, so `close` +
//      "merged" is drawn as a merge (timelineKind, src/tui/metricstab.ts).
//  11. a companion-inbox item's inject file under its older name: a TUI
//      before inject names led with the operations day wrote
//      `<UTC stamp>-inbox-<id>.md`. An item it delivered and never acked
//      is pulled again by the next build, which finds that name, pending in
//      the companion's inject dir or consumed in its `.done/`, and delivers
//      nothing twice (legacyInboxInjectName, src/tui/inboxpull.ts). The bot
//      keeps an item until a pull acks it.
//  12. a PR's local review state under the repository as it was spelled:
//      a PR's state key names the repository in lower case (prTargetKey,
//      packages/pi-plugin/src/reviewstate.ts), as GitHub names one
//      repository in any case. A build before that kept the spelling the
//      person gave, `pr:Owner/Repo#5`; a review of that spelling still
//      builds on it when the folded key has no state (legacyPrTargetKeys,
//      loadTargetState), and the home's Reviewed list reads a state of any
//      spelling (reviewsPort.latest, src/home/reviews.ts). Every PR reviewed
//      from a checkout before the fold has that file.
//  13. a detached review's target claim as an older build made it: one file,
//      `locks/<hash>.json`, naming its run. A claim is a directory now (its
//      one entry named after the run, so it is freed by ownership; `start`
//      in src/reviewdetach.ts). A run an older qcr started keeps running
//      across an update, and the older file still holds its target while
//      that run is running: a start of it is refused, never a second review
//      beside it. The older build's own run frees the file.
//  14. a [feedback] reply's older where-label: an inline reply's memory entry
//      read `reply to bot comment <id>` whatever the parent's author was. It
//      reads `reply to comment <id>` now (whereLabel, src/feedback.ts), and
//      both readers take either: the pump's legacy match (legacyFeedbackEntry,
//      src/feedback.ts) and the feedback tab (feedbackCommentRef,
//      src/tui/feedbacktab.ts). The entries live in reviewer memory for good.
// Not a fold: regression.ts's Recommendation "ask-owner-legacy" → "ask-owner" —
// that value is produced and rendered only, never parsed back, so there is no
// input side to keep.
// Not a fold, by ruling: the pi plugin's unprefixed commands /review, /scan
// and /selfimprove are dropped with no alias (docs/adr/0001-plugin-and-app-nest.md,
// the one recorded exception to this file's rule). pi's command namespace is
// shared with every other extension, so an alias would keep the collision the
// rename removes. They are /qcr-review and /qcr-scan, and /selfimprove is the
// app's own pi's; the last block below holds that no alias creeps back.
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  authorizeCommand,
  CommandWatcher,
  executeCommand,
  validateCommand,
  type CommandDeps,
} from "../src/commands.js";
import { whyJson } from "../src/cli.js";
import { legacyFeedbackEntry, memoryEntryFor } from "../src/feedback.js";
import type { MemoryEntry } from "../src/memory/store.js";
import { parseConfig, TUI_DEFAULTS } from "../src/config.js";
import {
  LEGACY_MODEL_KEY_ENV,
  LEGACY_MODEL_KEY_FILE,
  MODEL_ENV_DIR,
  modelEnvFrom,
} from "../src/modelenv.js";
import {
  OnboardingEngine,
  checklistPath,
  readChecklist,
  type ChecklistFile,
  type OnboardAdapters,
  type ProcessResult,
} from "../src/onboard/engine.js";
import { LLM_AUTH_STEP_ID, MODEL_QUERY, llmAuthStep } from "../src/onboard/steps/llmauth.js";
import { OriginStore, parseOriginRecord } from "../src/slack/origin.js";
import { buildStatusSnapshot, foldSlackTier, StateStore } from "../src/state.js";
import { parseInboxItem } from "../src/companioninbox.js";
import { App } from "../src/tui/app.js";
import { detailLines } from "../src/tui/board.js";
import { feedbackInbox, feedbackPresentation } from "../src/tui/feedbacktab.js";
import { inboxAlert, pullCompanionInbox } from "../src/tui/inboxpull.js";
import { timelineKind } from "../src/tui/metricstab.js";
import { stripAnsi } from "../src/tui/paint.js";
import type { SshRunner } from "../src/tui/remote.js";
import { VerdictWatcher, type VerdictAdapter } from "../src/verdicts.js";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createQuickReview } from "@quickchatai/pi-quickreview/extensions/quickreview.js";
import { applyConfigOverrides } from "@quickchatai/pi-quickreview/src/engine/context.js";
import { loadBuiltAgents } from "@quickchatai/pi-quickreview/src/engine/lens/registry.js";
import type { GateResult } from "@quickchatai/pi-quickreview/src/gate.js";
import {
  buildAgents,
  configAddenda,
  identityVars,
  PASS_ADDENDA,
} from "@quickchatai/pi-quickreview/src/include.js";
import {
  lensTuningAddenda,
  parseLensTable,
  roundAgentModels,
} from "@quickchatai/pi-quickreview/src/lenstuning.js";
import { ALL_PASSES } from "@quickchatai/pi-quickreview/src/passes.js";
import { parseReviewCommand } from "@quickchatai/pi-quickreview/src/plugin/args.js";
import { postingPolicyAddenda } from "@quickchatai/pi-quickreview/src/postingpolicy.js";
import {
  parseCoreConfig,
  parseModels,
  parseReviewSection,
  parseScan,
  parseScanTable,
  presetOf,
} from "@quickchatai/pi-quickreview/src/reviewconfig.js";
import {
  foldUnitKey,
  planLaunch,
} from "@quickchatai/pi-quickreview/src/engine/lens/launch-plan.js";
import { lensForAgent } from "@quickchatai/pi-quickreview/src/round-progress.js";
import {
  measuredRate,
  sameTier,
  type LedgerEntry,
} from "@quickchatai/pi-quickreview/src/scan/ledger.js";
import { sdkCaseRunner } from "@quickchatai/pi-quickreview/src/scan/scanleaves.js";
import {
  planStage2,
  priceStage2Row,
  type Stage2PlanInput,
} from "@quickchatai/pi-quickreview/src/scan/stage2.js";
import { STAGE2_FILE } from "@quickchatai/pi-quickreview/src/scan/stage2request.js";
import {
  foldAgentName,
  foldTier,
  LEGACY_TIER_NAMES,
  PASS_TIER_ORDER,
  type PassPlanEntry,
  type SessionHooks,
} from "@quickchatai/pi-quickreview/src/types.js";
import {
  legacyPrTargetKeys,
  loadProfileState,
  loadTargetState,
  prTargetKey,
  profileStateKey,
  type ReviewState,
} from "@quickchatai/pi-quickreview/src/reviewstate.js";
import { reviewsPort, type ReviewsPortDeps } from "../src/home/reviews.js";
import { runDetachedVerb, type DetachDeps } from "../src/reviewdetach.js";
import { HEAVY_TIMEOUT_MS } from "./helpers/suite-timeouts.js";
import { fakeStreams, installScanRig, okSsh } from "./helpers/tui-rig.js";

// ---- fold 1: the tier string --------------------------------------------

describe("tier fold: 'owner_legacy' → 'owner'", () => {
  it("foldSlackTier folds the retired spelling and passes the current vocabulary through", () => {
    expect(foldSlackTier("owner_legacy")).toBe("owner");
    for (const t of ["anyone", "author", "owner", "system", "ignored"] as const) {
      expect(foldSlackTier(t)).toBe(t);
    }
    // Unknown strings still grant nothing — the fold is not a wildcard.
    expect(foldSlackTier("root")).toBeNull();
    expect(foldSlackTier("")).toBeNull();
    expect(foldSlackTier(undefined)).toBeNull();
  });

  it("a pre-rename origin record on disk parses as tier 'owner' with its rights intact", () => {
    const rec = parseOriginRecord({
      source: "slack",
      event_id: "EvOLD",
      slack_user: "U0MAT",
      tier: "owner_legacy",
      authorized_prs: [1234],
      expires_at: new Date(Date.now() + 60_000).toISOString(),
    });
    expect(rec).not.toBeNull();
    expect(rec?.tier).toBe("owner");
    // …and the folded record carries the old top-tier rights end to end.
    expect(authorizeCommand({ command: "restart-session", pr: 12 }, rec!).ok).toBe(true);
  });

  it("OriginStore reads a legacy record file straight off disk into the new vocabulary", () => {
    const dir = mkdtempSync(join(tmpdir(), "qcr-legacy-origin-"));
    try {
      writeFileSync(
        join(dir, "old-wake.json"),
        JSON.stringify({
          source: "local",
          event_id: "local:eod-sweep",
          slack_user: "",
          tier: "owner_legacy",
          authorized_prs: [],
          expires_at: new Date(Date.now() + 60_000).toISOString(),
        }),
      );
      const origins = new OriginStore(dir);
      // The audit view reads it in the new vocabulary. (A record read off disk
      // is never authority — only the records this process wrote are — so the
      // fold is pinned here, on the read path that still consumes old files.)
      expect(origins.onDisk()[0]).toMatchObject({ tier: "owner", source: "local" });
      expect(origins.latest()).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("writeLocal stamps 'system' — the legacy spelling is never emitted", () => {
    const dir = mkdtempSync(join(tmpdir(), "qcr-legacy-writelocal-"));
    try {
      const origins = new OriginStore(dir);
      expect(origins.writeLocal("eod-sweep").tier).toBe("system");
      // The bytes on disk, not just the return value: nothing writes "owner_legacy".
      for (const name of readdirSync(dir)) {
        expect(readFileSync(join(dir, name), "utf8")).not.toContain("owner_legacy");
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("a pre-rename slack_events row reads back as tier 'owner'", () => {
    const store = new StateStore(":memory:");
    try {
      // Simulate a row written before the rename — raw SQL, the shape such
      // rows have in a live state.db.
      store.db
        .prepare(
          `INSERT INTO slack_events (event_id, channel, ts, thread_ts, slack_user, tier, disposition, received_at, injected_at)
           VALUES ('EvLEGACY', 'C1', '1.1', NULL, 'U0MAT', 'owner_legacy', 'injected', '2026-08-01T00:00:00Z', NULL)`,
        )
        .run();
      expect(store.slackEvent("EvLEGACY")?.tier).toBe("owner");
    } finally {
      store.close();
    }
  });
});

// ---- fold 2: the command name -------------------------------------------

describe("command fold: 'flag-owner-legacy' → 'flag-owner'", () => {
  it("validates as the CURRENT name — accepted on input, never emitted", () => {
    const res = validateCommand({ command: "flag-owner-legacy", message: "look at this" });
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.command).toEqual({ command: "flag-owner", message: "look at this" });
  });

  it("the alias inherits the exact strict schema, not a looser one", () => {
    expect(validateCommand({ command: "flag-owner-legacy", reason: "x" })).toEqual({
      ok: false,
      reason: "unknown field(s): reason",
    });
    expect(validateCommand({ command: "flag-owner-legacy", message: "  " }).ok).toBe(false);
  });

  it("stays tier-free under the old spelling — the safety valve never regresses", () => {
    const res = validateCommand({ command: "flag-owner-legacy", message: "help" });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    const anyone = {
      source: "slack" as const,
      event_id: "Ev",
      slack_user: "U0GUEST",
      tier: "anyone" as const,
      authorized_prs: [],
      expires_at: new Date(Date.now() + 60_000).toISOString(),
    };
    expect(authorizeCommand(res.command, anyone).ok).toBe(true);
  });

  it("routes to the flagOwner handler", async () => {
    const deps = { flagOwner: vi.fn(async () => undefined) } as unknown as CommandDeps;
    const res = validateCommand({ command: "flag-owner-legacy", message: "m" });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(await executeCommand(res.command, deps)).toEqual({ ok: true });
    expect(deps.flagOwner).toHaveBeenCalledWith("m");
  });

  it("the retired-command hint (mark-escalation-worthy) names the current command", () => {
    const res = validateCommand({ command: "mark-escalation-worthy", pr: 1, reason: "x" });
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.reason).toContain("flag-owner");
    // …and still points a session running an old prompt at the spelling it knows.
    expect(res.reason).toContain("flag-owner-legacy");
  });

  describe("end to end through the CommandWatcher", () => {
    let dir: string;
    let store: StateStore;
    beforeEach(() => {
      dir = mkdtempSync(join(tmpdir(), "qcr-legacy-watcher-"));
      mkdirSync(join(dir, "commands"), { recursive: true });
      store = new StateStore(":memory:");
    });
    afterEach(() => {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    });

    it("an old-prompt session's flag-owner-legacy file executes, and the result records flag-owner", async () => {
      const cmdDir = join(dir, "commands");
      writeFileSync(
        join(cmdDir, "old-session.json"),
        JSON.stringify({ command: "flag-owner-legacy", message: "hi" }),
      );
      const flagOwner = vi.fn(async () => undefined);
      const deps = { flagOwner } as unknown as CommandDeps;
      await new CommandWatcher({
        dir: cmdDir,
        deps,
        store,
        log: () => {},
        parseAttempts: 2,
        parseRetryMs: 1,
      }).sweep();
      expect(flagOwner).toHaveBeenCalledWith("hi");
      // Everything we emit — the result file and the event ledger — carries
      // the current name; the legacy spelling exists only on the input side.
      const result = JSON.parse(
        readFileSync(join(cmdDir, "results", "old-session.result.json"), "utf8"),
      );
      expect(result).toMatchObject({ ok: true, command: "flag-owner", file: "old-session.json" });
      const events = store.eventsOn(new Date().toISOString().slice(0, 10));
      const executed = events.find((e) => e.kind === "command_executed");
      expect(JSON.stringify(executed)).toContain("flag-owner");
      expect(JSON.stringify(executed)).not.toContain("flag-owner-legacy");
    });
  });
});

// ---- fold 3: /qcr-review's retired arguments ------------------------------

describe("/qcr-review argument folds: --full, --branch, --to", () => {
  // MUTATION: delete the "--full" case from parseReviewCommand — this fails.
  it("--full is the full preset", () => {
    expect(parseReviewCommand("--full")).toMatchObject({
      preset: "full",
      target: { kind: "branch", uncommitted: true },
    });
    expect(parseReviewCommand("12 --full", "quick")).toMatchObject({
      preset: "full",
      target: { kind: "pr", pr: "12" },
    });
    expect(parseReviewCommand("full --full")).toMatchObject({ preset: "full" });
  });

  // MUTATION: delete the "--branch" case — this fails.
  it("--branch is the bare command's branch, with --base as before", () => {
    expect(parseReviewCommand("--branch")).toEqual(parseReviewCommand(""));
    expect(parseReviewCommand("--branch --base dev")).toEqual(parseReviewCommand("--base dev"));
  });

  // MUTATION: delete the "--to" case — this fails.
  it("--to takes the old destinations; json still means the JSON result", () => {
    expect(parseReviewCommand("12 --to pr")).toEqual(parseReviewCommand("12"));
    expect(parseReviewCommand("--to terminal,file")).toEqual(parseReviewCommand(""));
    expect(parseReviewCommand("--to json")).toMatchObject({ json: true });
    expect(parseReviewCommand("--to nowhere")).toHaveProperty("error");
  });

  it("the usage names only the current spellings", () => {
    const usage = (parseReviewCommand("--wat") as { error: string }).error;
    for (const old of ["--full", "--branch", "--to"]) expect(usage).not.toContain(old);
  });
});

// ---- fold 4: pass tier names ----------------------------------------------

describe("pass tiers: the older names are read forever", () => {
  // Every case holds under either ladder: whichever spelling PASS_TIER_ORDER
  // emits, the other one is read on every input, so each case names its
  // expectation by rung (PASS_TIER_ORDER[i]) and feeds both spellings.
  //
  // MUTATION: delete "sol-high" from LEGACY_TIER_NAMES — the tier block
  // fails. (While the ladder itself still spells its rungs that way the map
  // holds the other three: delete "deep".)
  const SPELLINGS = [
    ["terra-med", "light"],
    ["sol-med", "standard"],
    ["sol-high", "deep"],
  ] as const;
  const OLDER: readonly string[] = SPELLINGS.map(([older]) => older);
  const NEWER: readonly string[] = SPELLINGS.map(([, newer]) => newer);
  const [BASE, ADD, RISK] = PASS_TIER_ORDER;
  /** Rung `i` under each of its two names. */
  const bothAt = (i: number): readonly string[] => SPELLINGS[i]!;
  const FIXTURE = readFileSync(join(import.meta.dirname, "fixtures", "config.toml"), "utf8");
  /** The fixture config with `[models.tiers]` holding exactly `tiers`. */
  const configToml = (tiers: Record<string, string>): string => {
    const without = FIXTURE.replace(/^\[models\.tiers\]\n(?:(?!\[).*\n)*/m, "");
    expect(without).not.toContain("[models.tiers]");
    const rows = Object.entries(tiers).map(([k, v]) => `"${k}" = "${v}"`);
    return `${without}\n[models.tiers]\n${rows.join("\n")}\n`;
  };
  const models = (over: Record<string, unknown>) =>
    parseModels({ default: "prov/m", conversation: "prov/m", ...over });

  it("the ladder is one of the two spellings and the alias map holds the other", () => {
    const ladder: readonly string[] = PASS_TIER_ORDER;
    expect([OLDER, NEWER]).toContainEqual(ladder);
    const other = ladder[0] === OLDER[0] ? NEWER : OLDER;
    expect(Object.keys(LEGACY_TIER_NAMES).sort()).toEqual([...other].sort());
    SPELLINGS.forEach((names, i) => {
      for (const name of names) expect(foldTier(name)).toBe(PASS_TIER_ORDER[i]);
    });
    // The fold is not a wildcard: no near miss, no object key, no other case.
    for (const not of ["", "sol-low", "sol-max", "Deep", "constructor", "toString"])
      expect(foldTier(not)).toBeUndefined();
  });

  it("an agent name folds its tier suffix and nothing else", () => {
    SPELLINGS.forEach((names, i) => {
      for (const name of names)
        expect(foldAgentName(`pass-x--${name}`)).toBe(`pass-x--${PASS_TIER_ORDER[i]}`);
    });
    for (const same of ["pass-x", "pass-x--sol-low", "deep", "pass-deep", "pass-x--deep--y"])
      expect(foldAgentName(same)).toBe(same);
  });

  it("config.toml [models.tiers] keys: either spelling sets its rung", () => {
    for (const names of [OLDER, NEWER]) {
      const cfg = parseCoreConfig(
        configToml({
          [names[0]!]: "prov/a:medium",
          [names[1]!]: "prov/b:medium",
          [names[2]!]: "prov/c:high",
        }),
      );
      expect(cfg.models.tiers).toEqual({
        [BASE]: "prov/a:medium",
        [ADD]: "prov/b:medium",
        [RISK]: "prov/c:high",
      });
    }
  });

  it("config.toml [models.tiers]: both spellings of one rung must agree", () => {
    const [a, b] = bothAt(2) as [string, string];
    expect(models({ tiers: { [a]: "prov/c:high", [b]: "prov/c:high" } }).tiers[RISK]).toBe(
      "prov/c:high",
    );
    expect(() => models({ tiers: { [a]: "prov/c:high", [b]: "prov/d:high" } })).toThrow(
      /\[models\.tiers\] sets .* and its older name .* to different models/,
    );
  });

  it("config.toml [models.tiers]: a key that is no tier loads, is left out, and is named once", () => {
    const warned: string[] = [];
    const cfg = parseCoreConfig(configToml({ [OLDER[2]!]: "prov/c:high", "sol-ultra": "prov/z" }), {
      warn: (line) => warned.push(line),
    });
    expect(cfg.models.tiers[RISK]).toBe("prov/c:high");
    expect(Object.keys(cfg.models.tiers).sort()).toEqual([...PASS_TIER_ORDER].sort());
    const named = warned.filter((line) => line.includes("[models.tiers]"));
    expect(named).toHaveLength(1);
    expect(named[0]).toContain('"sol-ultra" is not a tier');
    for (const name of [...OLDER, ...NEWER]) expect(named[0]).toContain(name);
    // The app's parser hears the same line and loads the same tiers.
    const lines: string[] = [];
    const spy = vi.spyOn(console, "warn").mockImplementation((line) => void lines.push(line));
    try {
      const app = parseConfig(configToml({ [NEWER[2]!]: "prov/c:high", "sol-ultra": "prov/z" }));
      expect(app.models.tiers[RISK]).toBe("prov/c:high");
    } finally {
      spy.mockRestore();
    }
    expect(lines.filter((line) => line.includes('"sol-ultra" is not a tier'))).toHaveLength(1);
  });

  it("validate_tier and [models.pass_tiers] values: either spelling", () => {
    for (const name of bothAt(0)) {
      const m = models({ validate_tier: name, pass_tiers: { "pass-baseline": name } });
      expect(m.validate_tier).toBe(BASE);
      expect(m.pass_tiers["pass-baseline"]).toBe(BASE);
    }
    // A name that is no tier is still refused, naming the ladder.
    expect(() =>
      parseCoreConfig(FIXTURE.replace(/^validate_tier = .*$/m, 'validate_tier = "sol-ultra"')),
    ).toThrow(`unknown tier "sol-ultra" (one of ${PASS_TIER_ORDER.join(", ")})`);
  });

  it("[review] sweep_light_tier: either spelling, and off stays off", () => {
    const review = (v: string) =>
      parseReviewSection({ review: { sweep_light_tier: v } }, presetOf({})).sweep_light_tier;
    for (const name of bothAt(0)) expect(review(name)).toBe(BASE);
    expect(review("")).toBe("");
  });

  it("[scan] tier, in config.toml and in a profile: either spelling", () => {
    for (const name of bothAt(1)) {
      expect(parseScan({ tier: name }).tier).toBe(ADD);
      expect(parseScanTable("profile x", { tier: name }, ["tier"]).tier).toBe(ADD);
    }
    expect(() => parseScan({ tier: "sol-ultra" })).toThrow(
      `must be one of ${PASS_TIER_ORDER.join(", ")}`,
    );
  });

  it("a profile's [lenses.<pass>] min_tier: either spelling", () => {
    for (const name of bothAt(2)) {
      const table = parseLensTable(
        "profile x",
        { "pass-baseline": { min_tier: name } },
        ALL_PASSES,
      );
      expect(table["pass-baseline"]?.min_tier).toBe(RISK);
    }
    expect(() =>
      parseLensTable("profile x", { "pass-baseline": { min_tier: "sol-ultra" } }, ALL_PASSES),
    ).toThrow(`min_tier must be one of ${PASS_TIER_ORDER.join(", ")}`);
  });

  it("a --config lever: the models.tiers key and every tier value, either spelling", () => {
    const base = parseCoreConfig(FIXTURE);
    for (const names of [OLDER, NEWER]) {
      const out = applyConfigOverrides(
        base,
        [
          `models.tiers.${names[2]}=prov/levered:high`,
          `models.validate_tier=${names[1]}`,
          `models.pass_tiers.pass-sweep=${names[0]}`,
          `review.sweep_light_tier=${names[0]}`,
          `scan.tier=${names[2]}`,
        ].join(","),
      );
      expect(out.models.tiers[RISK]).toBe("prov/levered:high");
      expect(Object.keys(out.models.tiers).sort()).toEqual([...PASS_TIER_ORDER].sort());
      expect(out.models.validate_tier).toBe(ADD);
      expect(out.models.pass_tiers["pass-sweep"]).toBe(BASE);
      expect(out.review.sweep_light_tier).toBe(BASE);
      expect(out.scan.tier).toBe(RISK);
    }
    // A key that is no tier is still a typo, never a new table entry.
    expect(() => applyConfigOverrides(base, "models.tiers.sol-ultra=prov/m")).toThrow(
      'no key "models.tiers.sol-ultra"',
    );
  });

  describe("a verdict's tiers against the round's recorded plan", () => {
    class Adapter implements VerdictAdapter {
      async addLabel(): Promise<GateResult> {
        return { executed: false, dryRunFile: "d" };
      }
      async removeLabel(): Promise<GateResult> {
        return { executed: false, dryRunFile: "d" };
      }
    }
    const hooks: SessionHooks = {
      async dispatchRound() {},
      async inject() {},
      async archiveAndClose() {},
    };
    const cfg = parseConfig(FIXTURE);
    let dir: string;
    let store: StateStore;
    beforeEach(() => {
      dir = mkdtempSync(join(tmpdir(), "qcr-legacy-tier-verdict-"));
      store = new StateStore(":memory:");
    });
    afterEach(() => {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    });

    /** A round whose plan names its tiers in `plan`'s spelling, answered by
     * a verdict that names them in `said`'s; `baseline` is the rung the
     * verdict says pass-baseline ran at. Returns the mismatch payloads. */
    async function mismatches(
      pr: number,
      plan: readonly string[],
      said: readonly string[],
      baseline: number,
    ): Promise<Array<Record<string, unknown>>> {
      store.upsertPr({
        number: pr,
        state: "reviewing",
        head_sha: "abc123",
        title: `PR ${pr}`,
        author: "alice",
        trigger_ts: null,
        stale_recheck: 0,
        migration_gate: 0,
      });
      store.startRound(pr, "first", ["pass-baseline", "pass-validate"], 75, {
        pass_plan: [
          {
            lens: "pass-baseline",
            agent: `pass-baseline--${plan[1]}`,
            tier: plan[1],
            raisable_to: [`pass-baseline--${plan[2]}`],
          },
          {
            lens: "pass-validate",
            agent: `pass-validate--${plan[2]}`,
            tier: plan[2],
            raisable_to: [],
          },
        ] as unknown as PassPlanEntry[],
        addable_passes: [{ lens: "pass-concurrency", tier: plan[1]! }],
      });
      const name = `pr-${pr}-round-1.json`;
      writeFileSync(
        join(dir, name),
        JSON.stringify({
          pr,
          round_no: 1,
          verdict: "REQUEST_CHANGES",
          head_sha: "abc123",
          spend_usd: 1,
          finished_at: "2026-08-13T12:00:00Z",
          passes: [
            { name: "pass-baseline", tier: said[baseline], findings: 0 },
            { name: "pass-concurrency", tier: said[1], reason: "added: a race", findings: 0 },
            { name: "pass-validate", tier: said[2], findings: 0 },
          ],
        }),
      );
      await new VerdictWatcher({
        cfg,
        store,
        adapter: new Adapter(),
        hooks,
        verdictDir: dir,
        root: dir,
        usage: {},
        partialWrite: { windowMs: 0 },
      }).handleFile(name);
      return (
        store.db
          .prepare("SELECT payload FROM events WHERE kind = 'pass_plan_mismatch' AND pr = ?")
          .all(pr) as Array<{ payload: string }>
      ).map((row) => JSON.parse(row.payload) as Record<string, unknown>);
    }

    it("a verdict in the older names conforms to a plan in the newer ones, and the reverse", async () => {
      // pass-baseline raised to the top rung (its row allows the raise by
      // agent name), a reasoned addition at its tier, the validator at its own.
      expect(await mismatches(301, NEWER, OLDER, 2)).toEqual([]);
      expect(await mismatches(302, OLDER, NEWER, 2)).toEqual([]);
      const additions = (
        store.db
          .prepare("SELECT payload FROM events WHERE kind = 'pass_plan_conformant_addition'")
          .all() as Array<{ payload: string }>
      ).map((row) => (JSON.parse(row.payload) as { additions: unknown[] }).additions);
      // What is recorded names the tier one way: the ladder's.
      expect(additions).toEqual([
        [{ name: "pass-concurrency", tier: ADD, reason: "added: a race" }],
        [{ name: "pass-concurrency", tier: ADD, reason: "added: a race" }],
      ]);
    });

    it("the fold is not a wildcard: a rung the plan does not allow is still the wrong tier", async () => {
      // pass-baseline BELOW its planned rung, across the two spellings.
      const [payload] = await mismatches(303, NEWER, OLDER, 0);
      expect(payload).toMatchObject({ wrong_tier: ["pass-baseline"] });
    });
  });

  describe("a stored round's validator tier, on every surface that shows it", () => {
    // A row keeps the name it was written with (nothing migrates it), so each
    // reader folds on its own: three readers, three folds, a case for each.
    let store: StateStore;
    beforeEach(() => {
      store = new StateStore(":memory:");
      store.upsertPr({
        number: 311,
        state: "reviewing",
        head_sha: "abc123",
        title: "PR 311",
        author: "alice",
        trigger_ts: null,
        stale_recheck: 0,
        migration_gate: 0,
      });
    });
    afterEach(() => store.close());
    /** A running round whose row holds `stored` as its validator's tier. */
    const running = (stored: string): number =>
      store.startRound(311, "first", ["pass-baseline", "pass-validate"], 75, {
        validate_tier: stored,
      });
    const snapshotRow = () => buildStatusSnapshot(store, true).prs[0]!;

    // MUTATION: return `stored` unfolded from shownTier (src/state.ts) — this
    // fails.
    it("status.json: the running round names its rung, whichever spelling was stored", () => {
      SPELLINGS.forEach((names, i) => {
        for (const name of names) {
          const id = running(name);
          expect(snapshotRow().current_round?.validate_tier, name).toBe(PASS_TIER_ORDER[i]);
          store.finishRound(id, "APPROVE", null);
        }
      });
      // A name that is no tier is shown as stored, and no tier stays none.
      const custom = running("custom");
      expect(snapshotRow().current_round?.validate_tier).toBe("custom");
      store.finishRound(custom, "APPROVE", null);
      store.startRound(311, "first", ["pass-baseline"], 75);
      expect(snapshotRow().current_round?.validate_tier).toBeNull();
    });

    // MUTATION: in whyJson (src/cli.ts) emit `validate_tier: r.validate_tier ??
    // null` — this fails.
    it("qcr why --json: every round names its rung, whichever spelling was stored", () => {
      const expected: Array<string | null> = [];
      SPELLINGS.forEach((names, i) => {
        for (const name of names) {
          store.finishRound(running(name), "APPROVE", null);
          expected.push(PASS_TIER_ORDER[i]!);
        }
      });
      store.finishRound(running("custom"), "APPROVE", null);
      store.finishRound(store.startRound(311, "first", ["pass-baseline"], 75), "APPROVE", null);
      expect(
        whyJson(store, 311, "/nonexistent-archive").rounds.map((r) => r.validate_tier),
      ).toEqual([...expected, "custom", null]);
    });

    // The board reads status.json and `why --json` from a daemon that may be
    // older than it is, so a row can still reach it under the other name.
    // MUTATION: in currentProgressLines (src/tui/board.ts) render
    // `round.validate_tier` unfolded — this fails.
    it("the board's validator row names the rung, whichever spelling the row it was handed holds", () => {
      running(PASS_TIER_ORDER[0]);
      const row = snapshotRow();
      const why = whyJson(store, 311, "/nonexistent-archive");
      const validatorRow = (pr: typeof row, detail = why): string | undefined =>
        detailLines(detail, pr, 100, new Date("2026-08-13T12:00:00Z"))
          .map(stripAnsi)
          .find((line) => line.includes("pass-validate"));
      SPELLINGS.forEach((names, i) => {
        for (const name of names) {
          // From status.json's row…
          expect(
            validatorRow({ ...row, current_round: { ...row.current_round!, validate_tier: name } }),
            name,
          ).toBe(`  ? pass-validate · unknown · ${PASS_TIER_ORDER[i]}`);
          // …and, with no current round there, from the cached `why` payload.
          const { current_round: _none, ...bare } = row;
          expect(
            validatorRow(bare, {
              ...why,
              rounds: why.rounds.map((r) => ({ ...r, validate_tier: name })),
            }),
            name,
          ).toBe(`  ? pass-validate · unknown · ${PASS_TIER_ORDER[i]}`);
        }
      });
    });
  });

  it("lensForAgent strips the tier suffix in either spelling", () => {
    for (const name of [...OLDER, ...NEWER])
      expect(lensForAgent(`pass-x--${name}`), name).toBe("pass-x");
    expect(lensForAgent("pass-x--sol-med")).toBe("pass-x");
  });

  describe("the built agent a name finds", () => {
    let dir: string;
    beforeEach(() => {
      dir = mkdtempSync(join(tmpdir(), "qcr-legacy-tier-agents-"));
    });
    afterEach(() => rmSync(dir, { recursive: true, force: true }));
    const build = (name: string): void =>
      writeFileSync(
        join(dir, `${name}.md`),
        `---\nname: ${name}\ndescription: a lens\n---\n\nRead the diff.\n`,
      );

    it("the lens tool's lookup: pass-x--sol-high finds the top rung's built agent", () => {
      build(`pass-x--${RISK}`);
      const registry = loadBuiltAgents(dir);
      for (const name of ["sol-high", ...bothAt(2)])
        expect(registry.get(`pass-x--${name}`)?.name, name).toBe(`pass-x--${RISK}`);
      // Another rung has no built agent here, under either name.
      for (const name of bothAt(1)) expect(registry.get(`pass-x--${name}`)).toBeUndefined();
      // Only the ladder's names are built and listed.
      expect(registry.names()).toEqual([`pass-x--${RISK}`]);
    });

    it("a scan case: an agent named in either spelling finds the built file", async () => {
      build(`pass-scan--${ADD}`);
      const runner = sdkCaseRunner({
        agentsDir: dir,
        cwd: dir,
        env: {},
        home: dir,
        runtime: () => {
          throw new Error("no runtime here: the agent was found");
        },
      });
      const run = (agent: string) =>
        runner.run(
          { id: "c1", unit: "u", agent, files: [], prompt: "p" },
          new AbortController().signal,
        );
      // Found: the case gets as far as its session. (The built file names no
      // model, which is a leaf on the run's route, not a refusal.)
      for (const name of bothAt(1))
        expect(await run(`pass-scan--${name}`)).toMatchObject({
          ok: false,
          reason: expect.stringContaining("no runtime here: the agent was found"),
        });
      // Not found: a rung with no built file, under either name.
      for (const name of bothAt(2))
        expect(await run(`pass-scan--${name}`)).toMatchObject({
          ok: false,
          reason: expect.stringContaining("no agent pass-scan--"),
        });
    });
  });

  // A sticky session's transcript keeps the agent names it started with, so
  // it goes on naming `pass-x--sol-high` in a launch's `skip` and `extra`
  // after the round's task files are written as `pass-x--deep`; and a round
  // planned before the rename still has its files under the older names.
  // MUTATION: match a row key by `unitKeys(u).includes(key)` again
  // (launch-plan.ts) — a key in the other spelling answers to no row, and
  // this fails.
  describe("a launch's skip and extra keys against the round's task files", () => {
    let root: string;
    let tasks: string;
    beforeEach(() => {
      root = mkdtempSync(join(tmpdir(), "qcr-legacy-launch-"));
      tasks = join(root, "state", "pr-7-round-2-passes", "tasks");
      mkdirSync(tasks, { recursive: true });
    });
    afterEach(() => rmSync(root, { recursive: true, force: true }));
    const write = (file: string): void => writeFileSync(join(tasks, file), `# task ${file}\n`);
    const plan = (params: Record<string, unknown>) =>
      planLaunch({ dirs: [tasks], ...params }, { QCR_SANDBOX_ROOT: root });

    // Each direction: the files in one spelling of the top rung, the keys in
    // the other (and in the same one, which always matched).
    for (const [filed, said] of [
      [bothAt(2)[1], bothAt(2)[0]],
      [bothAt(2)[0], bothAt(2)[1]],
      [bothAt(2)[1], bothAt(2)[1]],
    ] as const) {
      it(`files named --${filed}, keys named --${said}`, () => {
        write(`01-pass-x--${filed}.md`);
        write(`02-pass-y--${filed}@delta.md`);
        write(`03-pass-z--${bothAt(1)[1]}.md`);
        // skip: by agent, by file name with and without `.md`, by agent@strategy.
        for (const key of [`pass-x--${said}`, `01-pass-x--${said}`, `01-pass-x--${said}.md`]) {
          const p = plan({ skip: [key] });
          expect(p.ok && p.skipped.map((u) => u.file), key).toEqual([`01-pass-x--${filed}.md`]);
          expect(p.ok && p.units.map((u) => u.row), key).toEqual([2, 3]);
        }
        const strategy = plan({ skip: [`pass-y--${said}@delta`] });
        expect(strategy.ok && strategy.skipped.map((u) => u.row)).toEqual([2]);
        // extra: the text lands on the row the key names, and only there.
        const extra = plan({ extra: { [`pass-x--${said}`]: "PRIOR FINDINGS" } });
        if (!extra.ok) throw new Error(extra.error);
        expect(extra.units.map((u) => u.task.includes("PRIOR FINDINGS"))).toEqual([
          true,
          false,
          false,
        ]);
        // The unit keeps the name its file carries: the fold is the match only.
        expect(extra.units[0]!.agent).toBe(`pass-x--${filed}`);
      });
    }

    it("a key for another rung, or no row at all, still answers to nothing", () => {
      write(`01-pass-x--${bothAt(2)[1]}.md`);
      for (const name of bothAt(1)) {
        expect(plan({ skip: [`pass-x--${name}`] })).toEqual({
          ok: false,
          error: `skip: no row answers to "pass-x--${name}"`,
        });
        expect(plan({ extra: { [`pass-x--${name}`]: "t" } })).toMatchObject({ ok: false });
      }
      expect(plan({ skip: ["pass-nope--sol-high"] })).toMatchObject({ ok: false });
    });

    it("foldUnitKey folds the agent in every key shape and leaves the rest", () => {
      const [older, newer] = bothAt(2);
      expect(foldUnitKey(`pass-x--${older}`)).toBe(`pass-x--${newer}`);
      expect(foldUnitKey(`04-pass-x--${older}.md`)).toBe(`04-pass-x--${newer}.md`);
      expect(foldUnitKey(`04-pass-x--${older}`)).toBe(`04-pass-x--${newer}`);
      expect(foldUnitKey(`pass-x--${older}@delta`)).toBe(`pass-x--${newer}@delta`);
      expect(foldUnitKey(`04-pass-x--${older}@delta.md`)).toBe(`04-pass-x--${newer}@delta.md`);
      for (const same of ["3", "sweep:3", "plan:*", "*", "pass-x", `pass-x--${newer}`])
        expect(foldUnitKey(same)).toBe(same);
    });
  });

  it("a scan ledger row keyed sol-med still prices its rung, under either name", () => {
    const row = (tier: string): LedgerEntry => ({
      path: "src/a.ts",
      blob: "b1",
      lens: "pass-scan",
      tier,
      effort: "low",
      validator: true,
      sha: "1".repeat(40),
      lines: 1000,
      cost_usd: 2,
      run: "r1",
      case: "u",
      at: "2026-08-13T12:00:00Z",
    });
    const key = (tier: string) => ({ lens: "pass-scan", tier, effort: "low", validator: true });
    for (const stored of ["sol-med", ...bothAt(1)])
      for (const asked of bothAt(1))
        expect(measuredRate([row(stored)], key(asked))?.usd_per_kline, `${stored}/${asked}`).toBe(
          2,
        );
    // Another rung's row prices nothing here.
    for (const asked of bothAt(2)) expect(measuredRate([row("sol-med")], key(asked))).toBeNull();
    // A name that is no tier is only itself.
    expect(sameTier("custom", "custom")).toBe(true);
    expect(sameTier("custom", bothAt(1)[0]!)).toBe(false);
  });

  // MUTATION: in priceFrom's borrowed-rate filter (packages/pi-plugin/src/scan/
  // stage2.ts, `deepAt`) compare `e.tier === tier` — this fails.
  it("a deep lens's measured rate, stored under either name, is still borrowed at its rung", () => {
    const row = (tier: string): LedgerEntry => ({
      path: "src/a.ts",
      blob: "b1",
      lens: "pass-security",
      tier,
      effort: "tier",
      validator: true,
      sha: "1".repeat(40),
      lines: 1000,
      cost_usd: 3,
      run: "r1",
      case: "u",
      at: "2026-08-13T12:00:00Z",
    });
    const cfg = { tier: ADD, effort: "low", validator: true, unmeasured_rate_factor: 4 };
    // pass-concurrency has no reading of its own: it borrows pass-security's.
    const price = (stored: string, asked: string) =>
      priceStage2Row([row(stored)], cfg, "pass-concurrency", asked, "tier");
    for (const stored of ["sol-high", ...bothAt(2)])
      for (const asked of bothAt(2))
        expect(price(stored, asked), `${stored}/${asked}`).toMatchObject({
          basis: "borrowed",
          from: "pass-security",
          rate: { usd_per_kline: 3 },
        });
    // Another rung borrows nothing from that row, under either name.
    for (const asked of bothAt(1)) expect(price("sol-high", asked), asked).toBeNull();
  });

  // MUTATION: in planRows (src/tui/scantab.ts) render `r.tier` unfolded — this
  // fails.
  it("the scan tab's plan pane names a stored row's rung, whichever spelling the proposal holds", () => {
    const streams = fakeStreams(150, 40);
    const app = new App(TUI_DEFAULTS, okSsh, streams.out, streams.input);
    const rig = installScanRig(app, { running: false });
    rig.state.pane = "plan";
    const file = join(rig.home, STAGE2_FILE);
    const stored = JSON.parse(readFileSync(file, "utf8")) as {
      proposal: { rows: Array<{ id: string; tier: string }> };
    };
    const planPane = (tier: string): string => {
      for (const r of stored.proposal.rows) r.tier = tier;
      writeFileSync(file, JSON.stringify(stored));
      rig.store.reload();
      return app.hooks.tabs.scan!.screen(app, 150, 40).lines.map(stripAnsi).join("\n");
    };
    SPELLINGS.forEach((names, i) => {
      for (const name of names)
        expect(planPane(name), name).toContain(
          `[✓] row-1 security  ${PASS_TIER_ORDER[i]}  billing (1 files)`,
        );
    });
    // A name that is no tier is shown as stored.
    expect(planPane("custom")).toContain("[✓] row-1 security  custom  billing (1 files)");
  });

  it("a stage-2 request row may name its tier in either spelling", () => {
    const plan = (tier: string) => {
      const input: Stage2PlanInput = {
        rows: [{ lens: "pass-security", files: ["pkg/foo.ts"], reason: "auth", tier }],
        cut: { units: [{ name: "pkg", roots: ["pkg"], kind: "directory", note: "" }], ignored: [] },
        files: [{ path: "pkg/foo.ts", blob: "b1" }],
        linesOf: () => 5,
        exclude: [],
        budget: { maxFiles: 30, maxLines: 3000 },
        riskPasses: [],
        defaultTier: ADD,
        covered: () => new Set(),
        price: () => ({
          rate: { usd_per_kline: 1, cases: 1, lines: 1000, cost_usd: 1 },
          basis: "measured",
          from: "x",
        }),
        budgetUsd: null,
      };
      return planStage2(input);
    };
    for (const name of bothAt(2)) {
      const p = plan(name);
      expect(p.ok && p.rows[0]?.tier, name).toBe(RISK);
    }
    const bad = plan("sol-ultra");
    expect(!bad.ok && bad.errors.join("; ")).toContain('cannot run at "sol-ultra" here');
  });

  it("the posting route's Python mirror strips both spellings", () => {
    // tests/required-passes.test.ts runs the script; this holds the list.
    const src = readFileSync(
      join(import.meta.dirname, "..", "scripts", "required-passes.py"),
      "utf8",
    );
    const alt = /TIER_SUFFIX = re\.compile\(r"--\(\?:([^)]*)\)\$"\)/.exec(src)?.[1]?.split("|");
    expect(alt?.sort()).toEqual([...OLDER, ...NEWER].sort());
  });
});

// ---- fold 5: the [models] keys ---------------------------------------------

describe("models: the older keys are read forever", () => {
  // MUTATION: make parseModels require "model" (`String(req(raw, "model"))`
  // in place of the fold) — the models block fails: no config written before
  // the key existed loads.
  const ROOT = join(import.meta.dirname, "..");
  const FIXTURE = readFileSync(join(import.meta.dirname, "fixtures", "config.toml"), "utf8");
  /** What the fixture's `conversation` says. */
  const WRITTEN = /^conversation = "(.*)"$/m.exec(FIXTURE)?.[1];
  /** The lines a parse said about `[models]`, with the config it gave. */
  const heard = (toml: string) => {
    const lines: string[] = [];
    const cfg = parseCoreConfig(toml, { warn: (line) => lines.push(line) });
    return { cfg, lines: lines.filter((line) => line.includes("[models]")) };
  };

  it("the fixture every test parses is written in the older keys", () => {
    // Were it rewritten to `model`, the cases below would hold with the fold gone.
    expect(WRITTEN).toMatch(/^[\w-]+\/[\w.-]+$/);
    expect(FIXTURE).toMatch(/^default = "/m);
    expect(FIXTURE).not.toMatch(/^model = /m);
  });

  it("conversation is the model, then default; model wins over both", () => {
    expect(parseModels({ conversation: "prov/c:high", default: "prov/d" }).model).toBe(
      "prov/c:high",
    );
    expect(parseModels({ default: "prov/d" }).model).toBe("prov/d");
    expect(parseModels({ model: "prov/m", conversation: "prov/c", default: "prov/d" }).model).toBe(
      "prov/m",
    );
    // "Pin nothing" is the newer key speaking too.
    expect(parseModels({ model: "", conversation: "prov/c" }).model).toBe("");
    // An older key is taken as written, as it always was: a bare id is pi's
    // to resolve, and only `model` is held to "provider/model".
    expect(parseModels({ conversation: "bare-id" }).model).toBe("bare-id");
    expect(() => parseModels({ model: "bare-id" })).toThrow(/\[models\] model must be/);
    // The pin is held once: neither older name is a field of the parsed config.
    const folded = parseModels({ conversation: "prov/c", default: "prov/d" });
    expect(folded).not.toHaveProperty("conversation");
    expect(folded).not.toHaveProperty("default");
  });

  it("both parsers fold the fixture, and say nothing about it", () => {
    const core = heard(FIXTURE);
    expect(core.cfg.models.model).toBe(WRITTEN);
    // A folded key stays accepted for good, so no line is owed for one.
    expect(core.lines).toEqual([]);
    const lines: string[] = [];
    const spy = vi.spyOn(console, "warn").mockImplementation((line) => void lines.push(line));
    try {
      expect(parseConfig(FIXTURE).models.model).toBe(WRITTEN);
    } finally {
      spy.mockRestore();
    }
    expect(lines.filter((line) => String(line).includes("[models]"))).toEqual([]);
  });

  // A config.toml that sets only some keys runs over the shipped defaults
  // (packages/pi-plugin/src/shippedconfig.ts); the older keys it writes are
  // read as before, never shadowed by a shipped current spelling.
  // MUTATION: drop the `[models] model` group from FILLED_TOGETHER and add
  // `model = "prov/new"` under [models] in config.example.toml — the shipped
  // model wins over the written `conversation` and this fails.
  it("a partial config in the older keys folds them, in both parsers", () => {
    const partial =
      '[models]\nconversation = "prov/old:high"\n\n[models.tiers]\nsol-high = "prov/x:high"\n';
    for (const parse of [parseConfig, parseCoreConfig]) {
      const m = parse(partial).models;
      expect(m.model).toBe("prov/old:high");
      expect(m.tiers.deep).toBe("prov/x:high");
    }
  });

  // MUTATION: drop the model/conversation line from configDeprecations
  // (packages/pi-plugin/src/reviewconfig.ts) — this fails.
  it("a model beside a different conversation: model is used, and the file is told once", () => {
    const both = FIXTURE.replace(
      /^conversation = .*$/m,
      'model = "prov/new:high"\nconversation = "prov/old"',
    );
    const { cfg, lines } = heard(both);
    expect(cfg.models.model).toBe("prov/new:high");
    expect(lines).toEqual([
      "[quickreviewd] config.toml [models]: model = prov/new:high is used; conversation = prov/old is the older key",
    ]);
    // The same model under both keys is a file half-way through the rename: nothing to say.
    const same = FIXTURE.replace(/^conversation = (.*)$/m, "model = $1\nconversation = $1");
    expect(heard(same)).toMatchObject({ cfg: { models: { model: WRITTEN } }, lines: [] });
  });

  it("[models.pricing] loads and changes nothing else", () => {
    expect(FIXTURE).toContain("[models.pricing]");
    const table = { "gpt-x": { input_per_mtok: 1.25, output_per_mtok: 10 } };
    const { pricing: _with, ...withTable } = parseModels({ model: "prov/m", pricing: table });
    const { pricing: _without, ...without } = parseModels({ model: "prov/m" });
    expect(withTable).toEqual(without);
    const filled = FIXTURE.replace(
      "[models.pricing]",
      '[models.pricing]\n"gpt-x" = { input_per_mtok = 1.25, output_per_mtok = 10.0 }',
    );
    const { pricing: _a, ...a } = parseCoreConfig(filled).models;
    const { pricing: _b, ...b } = parseCoreConfig(FIXTURE).models;
    expect(a).toEqual(b);
  });

  // MUTATION: drop "models.conversation" from MODEL_LEVER_KEYS
  // (packages/pi-plugin/src/engine/context.ts) — the lever is `no key
  // "models.conversation"` and this fails.
  it("a --config lever in an older key sets the model; the strongest key of one set wins", () => {
    const base = parseCoreConfig(FIXTURE);
    const model = (levers: string) => applyConfigOverrides(base, levers).models.model;
    expect(model("models.conversation=prov/levered:high")).toBe("prov/levered:high");
    expect(model("models.default=prov/levered")).toBe("prov/levered");
    // model > conversation > default, wherever each stands in the set.
    expect(model("models.default=prov/d,models.conversation=prov/c")).toBe("prov/c");
    expect(model("models.conversation=prov/c,models.model=prov/m,models.default=prov/d")).toBe(
      "prov/m",
    );
    // A recorded bench plan: five strings, in the keys and tier names of its day.
    const plan = applyConfigOverrides(
      base,
      [
        "models.default=prov/x",
        "models.conversation=prov/x",
        "models.tiers.terra-med=prov/x:medium",
        "models.tiers.sol-med=prov/x:medium",
        "models.tiers.sol-high=prov/x:high",
      ].join(","),
    );
    expect(plan.models.model).toBe("prov/x");
    expect(plan.models.tiers).toEqual({
      [PASS_TIER_ORDER[0]]: "prov/x:medium",
      [PASS_TIER_ORDER[1]]: "prov/x:medium",
      [PASS_TIER_ORDER[2]]: "prov/x:high",
    });
    expect(plan.models).not.toHaveProperty("conversation");
    expect(plan.models).not.toHaveProperty("default");
    // The input config is untouched.
    expect(base.models.model).toBe(WRITTEN);
  });

  describe("the agents a config in the older keys builds", () => {
    let dir: string;
    beforeEach(() => {
      dir = mkdtempSync(join(tmpdir(), "qcr-legacy-models-agents-"));
    });
    afterEach(() => rmSync(dir, { recursive: true, force: true }));
    /** sha256 of every agent file the daemon's build writes for `toml`, as
     * tests/built-agents-golden.test.ts takes it. */
    const built = (toml: string): Record<string, string> => {
      const cfg = parseConfig(toml);
      buildAgents(join(ROOT, "agents"), dir, {
        root: ROOT,
        tiers: cfg.models.tiers,
        riskPasses: cfg.models.risk_passes,
        validateTier: cfg.models.validate_tier,
        vars: identityVars(cfg),
        models: roundAgentModels(cfg),
        addenda: [
          ...PASS_ADDENDA,
          ...configAddenda(cfg.review),
          ...lensTuningAddenda(cfg.lenses),
          ...postingPolicyAddenda(cfg.posting),
        ],
      });
      return Object.fromEntries(
        readdirSync(dir)
          .sort()
          .map((f) => [
            f,
            createHash("sha256")
              .update(readFileSync(join(dir, f)))
              .digest("hex"),
          ]),
      );
    };

    it(
      "five explicit strings build what they built before the key existed, in either spelling",
      { timeout: HEAVY_TIMEOUT_MS },
      () => {
        const golden = (
          JSON.parse(
            readFileSync(join(import.meta.dirname, "fixtures", "built-agents-golden.json"), "utf8"),
          ) as { vm: Record<string, string> }
        ).vm;
        expect(Object.keys(golden).length).toBeGreaterThan(20);
        // The golden was recorded from this fixture while `default` and
        // `conversation` were the fields.
        expect(built(FIXTURE)).toEqual(golden);
        // The same five strings under the newer key build the same bytes.
        const newer = FIXTURE.replace(/^default = .*\n/m, "").replace(
          /^conversation = (.*)$/m,
          "model = $1",
        );
        expect(newer).toMatch(/^model = "/m);
        expect(newer).not.toMatch(/^(default|conversation) = /m);
        expect(built(newer)).toEqual(golden);
      },
    );
  });
});

// ---- fold 6: the model credential's older spellings -------------------------

describe("the model credential: the older key file and the older checklist keys are read forever", () => {
  /** A value that stays in its file. Not shaped like any real key. */
  const VALUE = "model-key-value-that-stays-in-its-file";
  /** The node and cli.js the wizard's model step is told to ask this machine's pi with. */
  const NODE = "/opt/node/bin/node";
  const CLI = "/opt/qcr/dist/src/cli.js";
  /** What `qcr model --json` prints for a route (src/modelcli.ts), on a provider no code names. */
  const ROUTE = JSON.stringify({
    ok: true,
    route: {
      provider: "prov",
      modelId: "model-1",
      providerName: "Prov",
      spec: "prov/model-1",
      thinking: null,
      source: "only-credential",
      pick: "newest",
      piDefaultId: null,
      custom: false,
      movedFrom: null,
      credential: { kind: "api_key", origin: "env-key", label: "PROV_KEY", subscription: false },
      priced: true,
      ask: false,
      alternatives: [],
      notices: [],
    },
    choice: null,
    config_pin: null,
    skipped: [],
  });

  let root: string;
  let stateDir: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "qcr-legacy-model-"));
    stateDir = join(root, "state");
    mkdirSync(stateDir, { recursive: true });
    // A scratch home: a path the step derives from $HOME is never the one of
    // the person running the suite.
    vi.stubEnv("HOME", join(root, "home"));
    vi.stubEnv("QC_SECRETS_DIR", undefined);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });

  /** This machine's pi answers with a route, and no stack is up. */
  const adapters = (): OnboardAdapters => ({
    fetch: (() => {
      throw new Error("no network in tests");
    }) as unknown as typeof fetch,
    runner: {
      run: async (cmd, args): Promise<ProcessResult> => {
        if (cmd === NODE && args.join(" ") === [CLI, ...MODEL_QUERY].join(" "))
          return { code: 0, stdout: `${ROUTE}\n`, stderr: "" };
        if (cmd !== "docker") return { code: 127, stdout: "", stderr: `${cmd}: command not found` };
        // docker is there and no stack is up: the listing is empty.
        if (args[0] === "compose" && args.includes("ps"))
          return { code: 0, stdout: "[]", stderr: "" };
        return { code: 1, stdout: "", stderr: `unexpected docker: ${args.join(" ")}` };
      },
    },
    clock: () => new Date("2026-08-30T12:00:00Z"),
    host: { nodeVersion: "v22.19.0", uid: 1000 },
    paths: { stateDir, configPath: join(root, "config.toml") },
  });
  const engine = (): OnboardingEngine =>
    new OnboardingEngine([llmAuthStep({ nodePath: NODE, cliPath: CLI })], adapters());

  // MUTATION: drop the LEGACY_MODEL_KEY_FILE read from modelEnvFrom
  // (src/modelenv.ts) — this fails: an install whose only model credential is
  // that file has none.
  it("<secrets>/openai_api_key is still a provider's key, under the variable it always was", () => {
    const secrets = join(root, "secrets");
    mkdirSync(secrets, { recursive: true });
    // The names are spelled out: a rename of either constant is a rename of
    // what installs have on disk.
    expect(LEGACY_MODEL_KEY_FILE).toBe("openai_api_key");
    expect(LEGACY_MODEL_KEY_ENV).toBe("OPENAI_API_KEY");
    writeFileSync(join(secrets, "openai_api_key"), `${VALUE}\n`);
    expect(modelEnvFrom(secrets)).toEqual({ OPENAI_API_KEY: VALUE });
    // Beside the newer spelling both are read…
    mkdirSync(join(secrets, MODEL_ENV_DIR));
    writeFileSync(join(secrets, MODEL_ENV_DIR, "PROV_API_KEY"), "another-value\n");
    expect(modelEnvFrom(secrets)).toEqual({ OPENAI_API_KEY: VALUE, PROV_API_KEY: "another-value" });
    // …and a file that names the same variable there is the one that counts.
    writeFileSync(join(secrets, MODEL_ENV_DIR, "OPENAI_API_KEY"), "the-newer-value\n");
    expect(modelEnvFrom(secrets)["OPENAI_API_KEY"]).toBe("the-newer-value");
  });

  // MUTATION: read `llm_auth_route` in src/onboard/steps/llmauth.ts and refuse
  // a value it does not know — a value below demotes the step and this fails.
  // Drop an unknown choice key when the checklist is read
  // (packages/pi-plugin/src/setupchecklist.ts) — the "left as it was"
  // assertion fails.
  it("a checklist that carries llm_auth_route and llm_model_prefix, under any value, loads and verifies", async () => {
    const baseline = await engine().runStep(LLM_AUTH_STEP_ID);
    expect(baseline.failures).toEqual([]);
    rmSync(checklistPath(stateDir));
    for (const [route, prefix] of [
      ["oauth", "openai-codex/"],
      ["api", "openai/"],
      ["", ""],
      ["no-such-route", "no-such-prefix/"],
      [7, null],
      [{ nested: true }, ["a"]],
    ] as const) {
      const legacy = { llm_auth_route: route, llm_model_prefix: prefix };
      const file: ChecklistFile = {
        version: 1,
        created_at: "2026-08-01T00:00:00Z",
        updated_at: "2026-08-01T00:00:00Z",
        completed_at: null,
        choices: legacy,
        steps: {
          [LLM_AUTH_STEP_ID]: {
            status: "done",
            completed_at: "2026-08-01T00:00:00Z",
            verified_at: null,
            note: null,
            data: { route, prefix },
          },
        },
      };
      mkdirSync(dirname(checklistPath(stateDir)), { recursive: true });
      writeFileSync(checklistPath(stateDir), JSON.stringify(file));
      // The file is a checklist, not a fresh start…
      expect(readChecklist(stateDir)?.choices, JSON.stringify(legacy)).toEqual(legacy);
      // …a resumed session finds its model step done and still true…
      const resumed = engine();
      const report = await resumed.reconcile();
      expect(report.verified, JSON.stringify(legacy)).toEqual([LLM_AUTH_STEP_ID]);
      expect(report.demoted).toEqual([]);
      // …and a run gives the checks of a checklist that never had the keys.
      expect((await resumed.runStep(LLM_AUTH_STEP_ID)).checks).toEqual(baseline.checks);
      // The older values are left as they were: nothing rewrote or dropped them.
      const choices = readChecklist(stateDir)!.choices;
      expect(choices["llm_auth_route"]).toEqual(route);
      expect(choices["llm_model_prefix"]).toEqual(prefix);
      rmSync(checklistPath(stateDir));
    }
  });
});

// ---- fold 7: the local review's shared state file -------------------------

describe("a profile's review state: the shared file of a build before per-profile states", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "legacy-profile-state-"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));
  const target = "branch:o/r@feature";
  const stateAt = (head: string, profile?: string): ReviewState => ({
    version: 1,
    target,
    rounds: [
      {
        round_no: 1,
        head_sha: head,
        base_sha: "b",
        merge_base: "m",
        reviewed_at: "2026-11-01T00:00:00Z",
        verdict: null,
        scope: "full",
        cost_usd: null,
        ...(profile !== undefined ? { coverage: { profile, lenses: ["pass-validate"] } } : {}),
      },
    ],
    rows: [],
    checks: [],
  });
  const write = (name: string, s: ReviewState): string => {
    const path = join(dir, name);
    writeFileSync(path, JSON.stringify(s));
    return path;
  };

  it("no profile keeps the target's own key; a named profile keys its own file", () => {
    expect(profileStateKey(target, "")).toBe(target);
    expect(profileStateKey(target, "security")).not.toBe(target);
    expect(profileStateKey(target, "security")).not.toBe(profileStateKey(target, "state-machines"));
  });

  // MUTATION: return `own` from loadProfileState without reading the shared
  // file — the profile's saved round is lost and this fails.
  it("a named profile with no file of its own builds on the shared file's round of its own profile", () => {
    const shared = write("shared.json", stateAt("aaa", "security"));
    const got = loadProfileState(join(dir, "own.json"), shared, target, "security");
    expect(got?.rounds[0]?.head_sha).toBe("aaa");
  });

  // MUTATION: drop the profile comparison in loadProfileState — a round of
  // another profile is taken and this fails.
  it("never takes the shared file's round of another profile", () => {
    for (const s of [stateAt("aaa", ""), stateAt("aaa", "state-machines")]) {
      const shared = write("shared.json", s);
      expect(loadProfileState(join(dir, "own.json"), shared, target, "security")).toBeNull();
    }
  });

  // Retired for a named profile, on purpose (the fold-7 header): a shared
  // round with no recorded coverage may have been a one-off `--profile` run,
  // so a named profile reviews that target in full once instead.
  // MUTATION: take a no-coverage shared round as `covers` does
  // (`c === undefined || c.profile === profile`) — this fails.
  it("never takes the shared file's round of no recorded profile for a named profile", () => {
    const shared = write("shared.json", stateAt("aaa"));
    expect(loadProfileState(join(dir, "own.json"), shared, target, "security")).toBeNull();
  });

  // The no-coverage spelling is still read where the file is the profile's
  // own: no profile keeps the target's key, so its own path is the shared one.
  // MUTATION: make loadState refuse a last round with no coverage — this fails.
  it("still reads a no-coverage round from the profile's own file", () => {
    const own = write("own.json", stateAt("aaa"));
    expect(loadProfileState(own, own, target, "")?.rounds[0]?.head_sha).toBe("aaa");
  });

  it("a profile's own file wins over the shared one", () => {
    const shared = write("shared.json", stateAt("aaa", "security"));
    const own = write("own.json", stateAt("bbb", "security"));
    expect(loadProfileState(own, shared, target, "security")?.rounds[0]?.head_sha).toBe("bbb");
  });
});

// ---- fold 8: an inbox item that names no anomaly -------------------------

describe("an inbox item an older daemon wrote: its ANOMALY header names the kind", () => {
  const legacy = (text: string): string =>
    JSON.stringify({
      id: "anomaly-0123456789abcdef",
      class: "anomaly",
      text,
      created_at: "2026-10-19T10:00:00.000Z",
    });
  const causeOf = (text: string): unknown => inboxAlert(parseInboxItem(legacy(text))!)["cause"];

  // MUTATION: return undefined from bridgedAnomalyCause for an item that
  // names no anomaly — this fails.
  it("a park, a drain and a route change file under their bridge's cause", () => {
    expect(causeOf("ANOMALY (worker_crash_loop) — PR #9\n2 consecutive worker failures")).toBe(
      "worker-crash-loop",
    );
    expect(causeOf("ANOMALY (worker_crash_loop)\nworkers failed for 3 PRs")).toBe(
      "worker-failures-drain",
    );
    expect(causeOf("ANOMALY (model_route_changed)\nreviews now run on prov-b/m")).toBe(
      "model-route-changed",
    );
  });

  it("any other header keeps the item's own cause", () => {
    for (const text of [
      "ANOMALY (malformed) — PR #42\nx",
      "MEMORY DOWN — no answer",
      "ANOMALY (constructor)",
    ])
      expect(causeOf(text)).toBe("inbox:anomaly-0123456789abcdef");
  });
});

describe("an inbox item's inject file under its older name: never delivered twice", () => {
  const item = {
    id: "anomaly-0123456789abcdef",
    class: "anomaly",
    text: "[anomaly] delivered by an older TUI",
    created_at: "2026-10-19T22:30:00.000Z",
  };
  // The older spelling, written out: the pin is the name, not a helper's.
  const OLDER = "2026-10-19T22-30-00-000Z-inbox-anomaly-0123456789abcdef.md";

  // MUTATION: drop the older name from the pull's dedupe
  // (src/tui/inboxpull.ts `pullCompanionInbox`) — both cases fail.
  it.each([
    ["pending", ""],
    ["consumed", ".done"],
  ])("an item %s under the older name is acked and not delivered again", async (_how, sub) => {
    const dir = mkdtempSync(join(tmpdir(), "qcr-legacy-inbox-"));
    try {
      const injectDir = join(dir, "inject");
      mkdirSync(join(injectDir, sub), { recursive: true });
      writeFileSync(join(injectDir, sub, OLDER), "delivered");
      const acks: string[][] = [];
      const ssh: SshRunner = async (_host, argv) => {
        const ack = argv.some((a) => a.includes("rm -f"));
        if (ack) acks.push(argv);
        return { ok: true, stdout: ack ? "" : `${JSON.stringify(item)}\n`, stderr: "", code: 0 };
      };
      const res = await pullCompanionInbox({
        cfg: TUI_DEFAULTS,
        ssh,
        injectDir,
        alertsDir: join(dir, "alerts"),
        timeZone: "Europe/Warsaw",
      });
      expect(res.delivered.map((i) => i.id)).toEqual([item.id]);
      expect(acks).toHaveLength(1);
      expect(readdirSync(join(injectDir, sub)).filter((f) => f.endsWith(".md"))).toEqual([OLDER]);
      if (sub !== "") expect(readdirSync(injectDir).filter((f) => f.endsWith(".md"))).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

// ---- not a fold: the plugin's dropped command names (ADR 0001) ------------

describe("the pi plugin's unprefixed commands are dropped, not folded", () => {
  // MUTATION: register "review" as an alias of "qcr-review" — this fails.
  it("registers /qcr-review and /qcr-scan, and no /review, /scan or /selfimprove", () => {
    const names: string[] = [];
    const pi = {
      registerCommand: (name: string) => names.push(name),
      registerTool: () => {},
      on: () => () => {},
      sendMessage: () => {},
      sendUserMessage: () => {},
      getSettings: () => ({}),
    } as unknown as ExtensionAPI;
    createQuickReview({
      env: {},
      home: tmpdir(),
      runner: { which: () => null, run: async () => ({ code: 127, stdout: "", stderr: "" }) },
      print: () => {},
      piVersion: "1.4.0",
      range: "^1.4.0",
    })(pi);
    expect(names).toEqual(expect.arrayContaining(["qcr-review", "qcr-scan"]));
    for (const gone of ["review", "scan", "selfimprove"]) expect(names).not.toContain(gone);
  });
});

// ---- fold 9: a feedback receipt's unscoped comment episode ---------------

describe("feedback receipts: an unscoped comment-<id> episode is read forever", () => {
  const entry = (text: string, ts: string): MemoryEntry => ({
    id: `entry-${ts}`,
    ts,
    day: ts.slice(0, 10),
    block: 0,
    text,
    tags: [],
    links: [],
    pinned: false,
    hash: `hash-${ts}`,
  });
  const signal = (scope: "issue_comment" | "review" | "review_comment", ts: string): MemoryEntry =>
    entry(
      memoryEntryFor(
        {
          kind: "feedback_comment",
          pr: 5372,
          comment_id: 77,
          in_reply_to_id: null,
          author: "pmercier",
          body: "[feedback] this is wrong",
          scope,
        },
        "2026-08-25",
      ),
      ts,
    );
  const oldReceipt = entry(
    "#feedback-action #feedback pr=5372 episode=comment-77 action=landed acted=2026-08-25\nResult: noted.",
    "2026-08-25 12:00:00",
  );

  // MUTATION: drop the legacy episode from feedbackPresentation's
  // dispositionFor call — this fails.
  it("an old receipt still archives the top-level comment or review body it was written for", () => {
    for (const scope of ["issue_comment", "review"] as const) {
      const s = signal(scope, "2026-08-25 09:00:00");
      expect(feedbackPresentation(s, [s, oldReceipt])?.status).toBe("acted-on");
      expect(feedbackInbox([s, oldReceipt])).toEqual([]);
    }
  });

  it("…but not when another signal on the PR claims the same old name", () => {
    const top = signal("issue_comment", "2026-08-25 09:00:00");
    const inline = signal("review_comment", "2026-08-25 10:00:00");
    // The review comment owns comment-77 now; whose the old receipt was cannot be told.
    expect(feedbackPresentation(inline, [top, inline, oldReceipt])?.status).toBe("acted-on");
    expect(feedbackPresentation(top, [top, inline, oldReceipt])?.status).toBe("unprocessed");
  });
});

describe("an inbox item's inject file under its older name: never delivered twice", () => {
  const item = {
    id: "anomaly-0123456789abcdef",
    class: "anomaly",
    text: "[anomaly] delivered by an older TUI",
    created_at: "2026-10-19T22:30:00.000Z",
  };
  // The older spelling, written out: the pin is the name, not a helper's.
  const OLDER = "2026-10-19T22-30-00-000Z-inbox-anomaly-0123456789abcdef.md";

  // MUTATION: drop the older name from the pull's dedupe
  // (src/tui/inboxpull.ts `pullCompanionInbox`) — both cases fail.
  it.each([
    ["pending", ""],
    ["consumed", ".done"],
  ])("an item %s under the older name is acked and not delivered again", async (_how, sub) => {
    const dir = mkdtempSync(join(tmpdir(), "qcr-legacy-inbox-"));
    try {
      const injectDir = join(dir, "inject");
      mkdirSync(join(injectDir, sub), { recursive: true });
      writeFileSync(join(injectDir, sub, OLDER), "delivered");
      const acks: string[][] = [];
      const ssh: SshRunner = async (_host, argv) => {
        const ack = argv.some((a) => a.includes("rm -f"));
        if (ack) acks.push(argv);
        return { ok: true, stdout: ack ? "" : `${JSON.stringify(item)}\n`, stderr: "", code: 0 };
      };
      const res = await pullCompanionInbox({
        cfg: TUI_DEFAULTS,
        ssh,
        injectDir,
        alertsDir: join(dir, "alerts"),
        timeZone: "Europe/Warsaw",
      });
      expect(res.delivered.map((i) => i.id)).toEqual([item.id]);
      expect(acks).toHaveLength(1);
      expect(readdirSync(join(injectDir, sub)).filter((f) => f.endsWith(".md"))).toEqual([OLDER]);
      if (sub !== "") expect(readdirSync(injectDir).filter((f) => f.endsWith(".md"))).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

// ---- not a fold: the plugin's dropped command names (ADR 0001) ------------

describe("the pi plugin's unprefixed commands are dropped, not folded", () => {
  // MUTATION: register "review" as an alias of "qcr-review" — this fails.
  it("registers /qcr-review and /qcr-scan, and no /review, /scan or /selfimprove", () => {
    const names: string[] = [];
    const pi = {
      registerCommand: (name: string) => names.push(name),
      registerTool: () => {},
      on: () => () => {},
      sendMessage: () => {},
      sendUserMessage: () => {},
      getSettings: () => ({}),
    } as unknown as ExtensionAPI;
    createQuickReview({
      env: {},
      home: tmpdir(),
      runner: { which: () => null, run: async () => ({ code: 127, stdout: "", stderr: "" }) },
      print: () => {},
      piVersion: "1.4.0",
      range: "^1.4.0",
    })(pi);
    expect(names).toEqual(expect.arrayContaining(["qcr-review", "qcr-scan"]));
    for (const gone of ["review", "scan", "selfimprove"]) expect(names).not.toContain(gone);
  });
});

// ---- fold 10: the PR timeline's merged close --------------------------------

describe("an older daemon's merged close is drawn as a merge", () => {
  // MUTATION: make timelineKind return item.kind unchanged — this fails.
  it("folds kind close + label merged to merge, and leaves a plain close alone", () => {
    expect(timelineKind({ kind: "close", label: "merged" })).toBe("merge");
    expect(timelineKind({ kind: "merge", label: "merged" })).toBe("merge");
    expect(timelineKind({ kind: "close", label: "closed" })).toBe("close");
  });
});

describe("an inbox item's inject file under its older name: never delivered twice", () => {
  const item = {
    id: "anomaly-0123456789abcdef",
    class: "anomaly",
    text: "[anomaly] delivered by an older TUI",
    created_at: "2026-10-19T22:30:00.000Z",
  };
  // The older spelling, written out: the pin is the name, not a helper's.
  const OLDER = "2026-10-19T22-30-00-000Z-inbox-anomaly-0123456789abcdef.md";

  // MUTATION: drop the older name from the pull's dedupe
  // (src/tui/inboxpull.ts `pullCompanionInbox`) — both cases fail.
  it.each([
    ["pending", ""],
    ["consumed", ".done"],
  ])("an item %s under the older name is acked and not delivered again", async (_how, sub) => {
    const dir = mkdtempSync(join(tmpdir(), "qcr-legacy-inbox-"));
    try {
      const injectDir = join(dir, "inject");
      mkdirSync(join(injectDir, sub), { recursive: true });
      writeFileSync(join(injectDir, sub, OLDER), "delivered");
      const acks: string[][] = [];
      const ssh: SshRunner = async (_host, argv) => {
        const ack = argv.some((a) => a.includes("rm -f"));
        if (ack) acks.push(argv);
        return { ok: true, stdout: ack ? "" : `${JSON.stringify(item)}\n`, stderr: "", code: 0 };
      };
      const res = await pullCompanionInbox({
        cfg: TUI_DEFAULTS,
        ssh,
        injectDir,
        alertsDir: join(dir, "alerts"),
        timeZone: "Europe/Warsaw",
      });
      expect(res.delivered.map((i) => i.id)).toEqual([item.id]);
      expect(acks).toHaveLength(1);
      expect(readdirSync(join(injectDir, sub)).filter((f) => f.endsWith(".md"))).toEqual([OLDER]);
      if (sub !== "") expect(readdirSync(injectDir).filter((f) => f.endsWith(".md"))).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

// ---- fold 12: a PR's review state under the repository as it was spelled ----

describe("a PR's review state kept under the repository as the person spelled it", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "legacy-pr-state-"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));
  const pathOf = (key: string): string =>
    join(dir, `${createHash("sha256").update(key).digest("hex").slice(0, 20)}.json`);
  const stateAt = (target: string, head: string): ReviewState => ({
    version: 1,
    target,
    rounds: [
      {
        round_no: 1,
        head_sha: head,
        base_sha: "b",
        merge_base: "m",
        reviewed_at: "2026-11-01T00:00:00Z",
        verdict: null,
        scope: "full",
        cost_usd: 0.5,
      },
    ],
    rows: [],
    checks: [],
  });
  const save = (s: ReviewState, profile = ""): void =>
    writeFileSync(pathOf(profileStateKey(s.target, profile)), JSON.stringify(s));

  // MUTATION: read only the folded key in loadTargetState — this fails.
  it("a state an older build kept under `Acme/Widgets` is still built on, as the folded key's", () => {
    save(stateAt("pr:Acme/Widgets#5", "aaa"));
    const key = prTargetKey("Acme/Widgets", 5);
    expect(key).toBe("pr:acme/widgets#5");
    expect(legacyPrTargetKeys("Acme/Widgets", 5)).toEqual(["pr:Acme/Widgets#5"]);
    const got = loadTargetState(pathOf, key, legacyPrTargetKeys("Acme/Widgets", 5), "");
    expect(got?.rounds[0]?.head_sha).toBe("aaa");
    // re-keyed: the run's save keeps it under the key it is read by now
    expect(got?.target).toBe(key);
    // a named profile reads the older spelling's own file by the same rule
    save(stateAt("pr:Acme/Widgets#5", "bbb"), "security");
    expect(
      loadTargetState(pathOf, key, legacyPrTargetKeys("Acme/Widgets", 5), "security")?.rounds[0]
        ?.head_sha,
    ).toBe("bbb");
  });

  it("the folded key's own state wins over the older spelling's; a folded spelling has no older key", () => {
    save(stateAt("pr:Acme/Widgets#5", "aaa"));
    save(stateAt("pr:acme/widgets#5", "ccc"));
    const key = prTargetKey("Acme/Widgets", 5);
    expect(
      loadTargetState(pathOf, key, legacyPrTargetKeys("Acme/Widgets", 5), "")?.rounds[0]?.head_sha,
    ).toBe("ccc");
    expect(legacyPrTargetKeys("acme/widgets", 5)).toEqual([]);
  });

  // MUTATION: match the `pr:<repo>#` prefix case-sensitively in reviewsPort's
  // `latest` (src/home/reviews.ts) — this fails.
  it("the home's Reviewed list reads a PR's state under any spelling of the repository", async () => {
    const state = join(dir, "review", "acme--widgets--abc", "state");
    mkdirSync(state, { recursive: true });
    writeFileSync(join(state, "older.json"), JSON.stringify(stateAt("pr:Acme/Widgets#5", "aaa")));
    writeFileSync(join(state, "folded.json"), JSON.stringify(stateAt("pr:acme/widgets#6", "bbb")));
    const deps = {
      registry: join(dir, "review", "detached"),
      reportsDir: join(dir, "home", "reviews"),
      reviewHome: join(dir, "review"),
      detach: { alive: () => false },
      now: () => Date.parse("2026-11-02T00:00:00Z"),
    } as unknown as ReviewsPortDeps;
    for (const repo of ["acme/widgets", "Acme/Widgets"]) {
      const got = await reviewsPort(deps).latest(repo);
      expect(got.kind).toBe("known");
      if (got.kind === "known") expect([...got.value.keys()].sort()).toEqual([5, 6]);
    }
  });
});

// ---- fold 13: a detached review's claim as an older build made it ------------

describe("a detached review's target claim an older build made: one file naming its run", () => {
  // MUTATION: drop the older claim's read from `start` (src/reviewdetach.ts)
  // — a second review of the target starts beside the older build's, and
  // this fails.
  it("holds the target while its run is running, and not after", async () => {
    const home = mkdtempSync(join(tmpdir(), "legacy-detached-claim-"));
    try {
      const key = "branch:o/r@feature";
      const alive = new Set([4242]);
      const lines: string[] = [];
      const launched: string[] = [];
      const deps: DetachDeps = {
        home,
        out: (l) => lines.push(l),
        now: () => 1_000_000,
        sleep: async () => {},
        newId: () => `new${launched.length}`,
        alive: (p) => alive.has(p),
        kill: () => {},
        identify: () => ({ ok: true, key, label: "feature" }),
        launch: (l) => {
          launched.push(l.runId);
          return { ok: true, pid: 5000 + launched.length };
        },
      };
      // what an older build left: its run's record and the one-file claim
      mkdirSync(join(home, "runs", "older"), { recursive: true });
      writeFileSync(
        join(home, "runs", "older", "run.json"),
        JSON.stringify({
          run_id: "older",
          key,
          label: "feature",
          argv: [],
          pid: 4242,
          started_at: 900_000,
        }),
      );
      mkdirSync(join(home, "locks"), { recursive: true });
      writeFileSync(
        join(home, "locks", `${createHash("sha256").update(key).digest("hex").slice(0, 20)}.json`),
        JSON.stringify({ run_id: "older", at: 900_000 }),
      );
      expect(await runDetachedVerb("start", [], true, deps)).toBe(1);
      expect(JSON.parse(lines.at(-1)!).errors[0]).toMatch(/already running \(run older\)/);
      expect(launched).toEqual([]);
      // its run is over: the older file holds nothing
      alive.clear();
      expect(await runDetachedVerb("start", [], true, deps)).toBe(0);
      expect(launched).toEqual(["new0"]);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

// ---- fold 14: a [feedback] reply's older where-label -----------------------

describe("a [feedback] reply's entry under its older label: `reply to bot comment <id>`", () => {
  // Written before the label stopped naming the parent's author. The memory
  // entries live in reviewer memory for good, read back by the pump's legacy
  // match and by the TUI's feedback tab.
  const OLDER =
    '#feedback kind=feedback pr=7 day=2026-09-02 signal=feedback_comment human [feedback] by bob on PR #7 (reply to bot comment 44, comment 55): "too picky" — a review comment judged wrong';
  const older: MemoryEntry = {
    id: "experiences/older.md",
    ts: "2026-09-02 09:00:00",
    day: "2026-09-02",
    block: 0,
    text: OLDER,
    tags: ["feedback"],
    links: [],
    pinned: false,
    hash: "hash-older",
  };

  // MUTATION: drop `(?:bot )?` from FEEDBACK_WHERE_LABEL
  // (src/memory/eventtags.ts) — this fails: the pump would write the signal
  // a second time.
  it("the pump's legacy match still finds it for its inline signal", () => {
    const state = new StateStore(":memory:");
    try {
      const row = state.recordFeedbackSignalRow({
        kind: "feedback_comment",
        pr: 7,
        comment_id: 55,
        in_reply_to_id: 44,
        scope: "review_comment",
        author: "bob",
        body: "[feedback] too picky",
        day: "2026-09-02",
      })!;
      expect(legacyFeedbackEntry(row, [older])?.id).toBe(older.id);
    } finally {
      state.close();
    }
  });

  // The tab reads it through the label or, failing that, its unlabelled
  // fallback; either way the inline comment's episode is `comment-<id>`.
  // MUTATION: drop both from feedbackCommentRef (src/tui/feedbacktab.ts) —
  // this fails.
  it("the feedback tab still reads its comment and settles it by its receipt", () => {
    const receipt: MemoryEntry = {
      ...older,
      id: "experiences/receipt.md",
      ts: "2026-09-02 12:00:00",
      text: "#adjudication #feedback pr=7 episode=comment-55 attribution=review-defect changed=no adjudicated=2026-09-02\nAttribution: review-defect",
      tags: ["adjudication", "feedback"],
    };
    expect(feedbackPresentation(older, [older, receipt])).toMatchObject({
      processed: true,
      status: "settled",
    });
  });
});

// ---- not a fold: the plugin's dropped command names (ADR 0001) ------------

describe("the pi plugin's unprefixed commands are dropped, not folded", () => {
  // MUTATION: register "review" as an alias of "qcr-review" — this fails.
  it("registers /qcr-review and /qcr-scan, and no /review, /scan or /selfimprove", () => {
    const names: string[] = [];
    const pi = {
      registerCommand: (name: string) => names.push(name),
      registerTool: () => {},
      on: () => () => {},
      sendMessage: () => {},
      sendUserMessage: () => {},
      getSettings: () => ({}),
    } as unknown as ExtensionAPI;
    createQuickReview({
      env: {},
      home: tmpdir(),
      runner: { which: () => null, run: async () => ({ code: 127, stdout: "", stderr: "" }) },
      print: () => {},
      piVersion: "1.4.0",
      range: "^1.4.0",
    })(pi);
    expect(names).toEqual(expect.arrayContaining(["qcr-review", "qcr-scan"]));
    for (const gone of ["review", "scan", "selfimprove"]) expect(names).not.toContain(gone);
  });
});
