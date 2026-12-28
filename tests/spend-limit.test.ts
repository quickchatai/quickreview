// A run with no dollar limit, and a limit that is handed out before a session
// starts.
//
// "No dollar limit" is a value of its own: a cap of null. A cap of 0 already
// means that pi has no price for the model, and Infinity is not JSON. It takes
// the stop away and nothing else: a review still asks what it asked, a scan
// still needs its key, time limits hold, and what a run spent is still counted,
// or said to be unknown. The other half is a case runner that learns what a
// case cost only when it ends (an engine that is a command of its own): nothing
// can watch it spend, so the scan hands its limit out beforehand, in parts that
// never add up to more than the limit.
//
// Everything is faked but git's own reading of a diff: trees in memory, a case
// runner that answers like the scan lens, a state home in a temp dir, a review
// whose round is a function. Nothing here starts a model or a network call.
//
// What must NOT move is held here too: the plan keys and the words of a run
// that has a limit, as recorded before a run could go without one.
import { createHash } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { engineContractRefusal } from "@quickchatai/pi-quickreview/src/contract.js";
import type { RoundSpec } from "@quickchatai/pi-quickreview/src/engine/round.js";
import { contextFrom } from "@quickchatai/pi-quickreview/src/engine/context.js";
import { PiHost } from "@quickchatai/pi-quickreview/src/engine/pisdk.js";
import type { Runtime } from "@quickchatai/pi-quickreview/src/engine/port.js";
import { reviewSdkRuntime } from "@quickchatai/pi-quickreview/src/engine/reviewsdk.js";
import { hardStopFor, reviewKey } from "@quickchatai/pi-quickreview/src/localreview.js";
import { MEASURED } from "@quickchatai/pi-quickreview/src/measured.js";
import { readModelChoice } from "@quickchatai/pi-quickreview/src/modelchoice.js";
import {
  routePicked,
  type EngineName,
  type ModelRoute,
  type ProviderInventory,
} from "@quickchatai/pi-quickreview/src/modelroute.js";
import {
  priceWords,
  scanStatusLine,
  stage0PriceWords,
} from "@quickchatai/pi-quickreview/src/plugin/scan.js";
import {
  hardStopWords,
  isUnpricedUsage,
  NO_DOLLAR_LIMIT,
  NO_PRICE_NO_STOP,
  scanRanUnpriced,
  scanSpentUsd,
  scanSpentWords,
  spendText,
} from "@quickchatai/pi-quickreview/src/pricing.js";
import {
  preview,
  review,
  type ReviewOptions,
  type ReviewRouted,
} from "@quickchatai/pi-quickreview/src/reviewapi.js";
import {
  parseCoreConfig,
  SCAN_DEFAULTS,
  type ScanConfig,
} from "@quickchatai/pi-quickreview/src/reviewconfig.js";
import { scanConfigOf } from "@quickchatai/pi-quickreview/src/scan/scanagents.js";
import { sdkCaseRunner } from "@quickchatai/pi-quickreview/src/scan/scanleaves.js";
import {
  cutOffFiles,
  hadSpent,
  handedPrice,
  type CutOffFile,
} from "@quickchatai/pi-quickreview/src/scan/handout.js";
import { untoldInLedger, type LedgerEntry } from "@quickchatai/pi-quickreview/src/scan/ledger.js";
import type {
  CaseOutcome,
  CaseRunner,
  CaseSpec,
} from "@quickchatai/pi-quickreview/src/scan/scanports.js";
import {
  CLI_VERBS,
  proposalDetails,
  renderPreview,
  renderProposal,
  renderStatus,
  renderThreatModelPreview,
  startedLine,
} from "@quickchatai/pi-quickreview/src/scan/scanrender.js";
import {
  ScanRunner,
  type ScanPreview,
  type ScanRouted,
  type ScanRun,
} from "@quickchatai/pi-quickreview/src/scan/scanrun.js";
import {
  clickStartStage2,
  proposalTotal,
} from "@quickchatai/pi-quickreview/src/scan/stage2request.js";
import {
  runScanVerb,
  SCAN_USAGE,
  type ScanVerbDeps,
} from "@quickchatai/pi-quickreview/src/scan/scanverbs.js";
import { stateHomeFs } from "../src/setup/adapters.js";
import { FindingsStore } from "../src/setup/findings.js";
import { validate } from "./helpers/json-schema-lite.js";
import { pricedFaux } from "./helpers/priced-faux.js";
import { HEAVY_TIMEOUT_MS } from "./helpers/suite-timeouts.js";

const ROOT = join(import.meta.dirname, "..");
const tmp = mkdtempSync(join(tmpdir(), "qcr-spend-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

type Json = Record<string, unknown>;
const schemaOf = (name: string): Json =>
  JSON.parse(readFileSync(join(ROOT, "schemas", `${name}.json`), "utf8")) as Json;
const REVIEW_V2 = schemaOf("review-result.v2");
const SCAN_V2 = schemaOf("scan-result.v2");
const SCAN_V1 = schemaOf("scan-result.v1");

/** An engine that is not pi, by names no product code could know. */
const ENGINE: EngineName = { id: "acme", name: "Acme Agent", version: "4.5.6" };
const CAP_NOTE = "each session gets a part of it before it starts";

const route = (over: Partial<ModelRoute> = {}): ModelRoute => ({
  provider: "acme-cli",
  modelId: "model-a",
  providerName: "Acme Agent",
  spec: "acme-cli/model-a",
  thinking: null,
  source: "only-credential",
  pick: "engine-default",
  piDefaultId: null,
  custom: false,
  movedFrom: null,
  credential: { kind: "oauth", origin: "stored", subscription: true },
  priced: true,
  ask: false,
  alternatives: [],
  notices: [],
  ...over,
});

/** A login on which every dollar is billed. */
const metered = { kind: "api_key", origin: "env-key", subscription: false } as const;

// ---- the words ---------------------------------------------------------------------

describe("no dollar limit, as every surface says it", () => {
  // MUTATION: treat null as 0 in hardStopWords (packages/pi-plugin/src/pricing.ts:
  // `(capUsd ?? 0) > 0`) — a run with no limit reads as a model with no price,
  // and this fails.
  it("null is a choice, zero is a missing price, a number is a stop", () => {
    expect(hardStopWords(null)).toBe("no dollar limit");
    expect(hardStopWords(0)).toBe("no price for this model: no dollar stop");
    expect(hardStopWords(3)).toBe("hard stop $3.00");
  });

  it("a cost of null is unpriced, whatever the tokens say; no cost recorded still says nothing", () => {
    expect(isUnpricedUsage({ cost: { total: null } })).toBe(true);
    expect(isUnpricedUsage({ input: 0, output: 0, cost: null })).toBe(true);
    expect(isUnpricedUsage({ input: 9, cost: { total: 0 } })).toBe(true);
    expect(isUnpricedUsage({ input: 0, output: 0, cost: { total: 0 } })).toBe(false);
    expect(isUnpricedUsage({ input: 9 })).toBe(false);
  });

  // MUTATION: test `!(run.cap_usd! > 0)` in scanRanUnpriced — a run with no
  // limit that has spent nothing yet reads as unpriced, and this fails.
  it("a scan with no limit is not a scan with no price", () => {
    const c = (over: Json = {}) => ({
      status: "running",
      cost_usd: null as number | null,
      estimate_usd: null as number | null,
      started_at: "t" as string | null,
      finished_at: null as string | null,
      ...over,
    });
    const run = (cap_usd: number | null, spent_usd: number, ...cases: ReturnType<typeof c>[]) => ({
      cap_usd,
      spent_usd,
      cases,
    });
    expect(scanRanUnpriced(run(null, 0, c()))).toBe(false);
    expect(scanRanUnpriced(run(0, 0, c()))).toBe(true);
    // its finished cases say it all the same
    const zero = c({ status: "done", cost_usd: 0, finished_at: "t" });
    expect(scanRanUnpriced(run(null, 0, zero))).toBe(true);
    // what it spent: never a zero that is no price, never a sum that is too low
    expect(scanSpentUsd(run(null, 0, c()))).toBe(0);
    expect(scanSpentUsd(run(null, 0, zero))).toBeNull();
    expect(scanSpentWords(run(null, 0, zero))).toBe("an unknown amount");
    const untold = c({ status: "failed", finished_at: "t" });
    const paid = c({ status: "done", cost_usd: 1.5, finished_at: "t" });
    expect(scanSpentUsd(run(null, 1.5, paid, untold))).toBeNull();
    expect(scanSpentWords(run(null, 1.5, paid, untold))).toBe("$1.50 + 1 case unknown");
    expect(scanSpentWords(run(null, 0, untold, untold))).toBe("unknown (2 cases)");
    // an estimate stands in for a cost nobody told; one of zero is no price
    expect(scanSpentUsd(run(null, 0.1, { ...untold, estimate_usd: 0.1 }))).toBe(0.1);
    expect(scanSpentUsd(run(null, 0, { ...untold, estimate_usd: 0 }))).toBeNull();
    expect(scanSpentWords(run(null, 0, { ...untold, estimate_usd: 0 }))).toBe("unknown (1 case)");
    // under a limit the sum stands: it counts such a case at what it could have cost
    expect(scanSpentUsd(run(3, 1.5, paid, untold))).toBe(1.5);
    // and a review's rounds are still rounds
    expect(spendText(1.5, 2)).toBe("$1.50 + 2 rounds unknown");
  });

  it("the model an engine picked is said to be its own default", () => {
    expect(routePicked(route())).toBe("Acme Agent's default for your account");
    expect(routePicked(route({ pick: "pinned" }))).toBeNull();
  });
});

// ---- the setting -------------------------------------------------------------------

describe("[engine] spend_limit", () => {
  it("is auto unless the person says on or none; any other value is refused with the list", () => {
    expect(parseCoreConfig("").engine.spend_limit).toBe("auto");
    for (const v of ["auto", "on", "none"])
      expect(parseCoreConfig(`[engine]\nspend_limit = "${v}"\n`).engine.spend_limit).toBe(v);
    for (const bad of ['"off"', "0", "false"])
      expect(() => parseCoreConfig(`[engine]\nspend_limit = ${bad}\n`), bad).toThrow(
        /\[engine\] spend_limit.*auto.*on.*none/s,
      );
  });

  // A repository must not lift the limit of whoever reviews or scans it.
  // MUTATION: merge a profile's `[engine]` table in scanConfigOf
  // (packages/pi-plugin/src/scan/scanagents.ts) — this fails.
  it("a profile cannot set it", () => {
    const dir = join(tmp, "profile-home", "profiles");
    mkdirSync(join(dir, "acme"), { recursive: true });
    writeFileSync(
      join(dir, "acme", "profile.toml"),
      '[engine]\nspend_limit = "none"\n\n[scan]\neffort = "high"\n',
    );
    const cfg = scanConfigOf(parseCoreConfig('[review]\nprofile = "acme"\n'), tmp, {
      homes: [{ source: "home", dir }],
    });
    // the profile was read, and only what a profile may say was taken from it
    expect(cfg.scan.effort).toBe("high");
    expect(cfg.engine.spend_limit).toBe("auto");
  });
});

// ---- the contract ------------------------------------------------------------------

describe("what an older contract is told", () => {
  // MUTATION: drop the `run.noLimit` half of engineContractRefusal
  // (packages/pi-plugin/src/contract.ts) — a reader that takes the silence for a
  // stop is handed a run without one, and this fails.
  it("an engine, and a run with no limit, need contract 3; everything else is as it was", () => {
    const engine = { name: "Acme Agent" };
    for (const contract of [1, 2]) {
      expect(engineContractRefusal(contract, "scan", { noLimit: false })).toBeNull();
      expect(engineContractRefusal(contract, "review", { engine, noLimit: false })).toBe(
        `this review would run on Acme Agent, and contract ${contract} cannot say so. ` +
          "Update the QuickReview skills (qcr plugin update), or leave out --engine.",
      );
      expect(engineContractRefusal(contract, "scan", { noLimit: true })).toBe(
        `this scan would run with no dollar limit, and contract ${contract} cannot say so. ` +
          "Update the QuickReview skills (qcr plugin update), or run it with --spend-limit on.",
      );
    }
    for (const contract of [undefined, 3])
      expect(engineContractRefusal(contract, "scan", { engine, noLimit: true })).toBeNull();
  });
});

// ---- a review ----------------------------------------------------------------------

describe("a review", () => {
  // The asset tree without the checkout's git dir and state.
  const root = join(tmp, "root");
  mkdirSync(root);
  for (const e of readdirSync(ROOT))
    if (!["wt", ".git", "state"].includes(e)) symlinkSync(join(ROOT, e), join(root, e));
  const toml = readFileSync(join(ROOT, "config.example.toml"), "utf8");
  const parsed = parseCoreConfig(toml);
  const ctx = contextFrom(root, { cfg: parsed, toml }, parsed.review.profile, "", {});

  const DIFF = [
    "diff --git a/src/a.ts b/src/a.ts",
    "index 1111111..2222222 100644",
    "--- a/src/a.ts",
    "+++ b/src/a.ts",
    "@@ -1,1 +1,2 @@",
    " export const a = 1;",
    "+export const b = 2;",
    "",
  ].join("\n");
  const target = { kind: "diff" as const, diff: async () => DIFF };

  const KEY = { kind: "api_key", origin: "env-key", subscription: false } as const;
  /** The model the shipped estimate was fitted to, on a provider of pi's. */
  const measured: ReviewRouted = {
    result: {
      ok: true,
      route: route({
        provider: "alpha",
        providerName: "ALPHA",
        modelId: MEASURED.model_id,
        spec: `alpha/${MEASURED.model_id}`,
        pick: "newest",
        credential: KEY,
      }),
    },
    inventory: [
      {
        provider: "alpha",
        name: "ALPHA",
        credential: KEY,
        models: [
          {
            provider: "alpha",
            id: MEASURED.model_id,
            api: MEASURED.apis[0],
            cost: { ...MEASURED.rates },
          },
        ],
      },
    ],
    surface: "app",
  };
  const inventory: ProviderInventory[] = [
    {
      provider: "acme-cli",
      name: "Acme Agent",
      credential: { kind: "oauth", origin: "stored", subscription: true },
      models: [
        {
          provider: "acme-cli",
          id: "model-a",
          api: "acme",
          cost: { input: 1, output: 1, cacheRead: 1 },
        },
      ],
    },
  ];
  const MODEL_LINES = [
    "model: acme-cli/model-a (Acme Agent's default for your account; --model names another for one run)",
    "engine: Acme Agent 4.5.6, signed in with your Acme subscription",
  ];
  /** The same run on an engine: nothing was measured there. */
  const onEngine = (over: Partial<ReviewRouted> = {}): ReviewRouted => ({
    result: { ok: true, route: route() },
    inventory,
    surface: "app",
    engine: ENGINE,
    modelLines: MODEL_LINES,
    ...over,
  });

  let n = 0;
  const options = (
    routed: ReviewRouted,
    limits: Partial<ReviewOptions["limits"]> = {},
  ): ReviewOptions => {
    const dir = join(tmp, `review-${++n}`);
    mkdirSync(join(dir, "repo"), { recursive: true });
    return {
      repoDir: join(dir, "repo"),
      root,
      agentDir: join(dir, "agent"),
      runsDir: join(dir, "runs"),
      dryrunDir: join(dir, "dryrun"),
      storeDir: join(dir, "store"),
      config: ctx.cfg,
      ecosystem: ctx.ecosystem,
      runtime: () => {
        throw new Error("no runtime is built");
      },
      route: async () => routed,
      limits: { timeoutMs: 60 * 60_000, ...limits },
    };
  };
  const previewOf = (r: { data: Json }): Json => r.data["preview"] as Json;
  const linesOf = (text: string): string[] =>
    text
      .split("\n")
      .filter((l) => /^ {2}(model|engine|price|list prices|--limit)/.test(l))
      .map((l) => l.trim());
  const errorsOf = (r: { data: Json }): string[] => r.data["errors"] as string[];

  // MUTATION: leave `cap = hardStopFor(price)` under `noLimit` in runPipeline
  // (packages/pi-plugin/src/reviewapi.ts) — the preview names a stop and the run
  // is held to it, and this fails.
  it(
    "with an estimate: no stop, the same question, and the estimate stays",
    { timeout: HEAVY_TIMEOUT_MS },
    async () => {
      const notes = ["--model replaces 2 pinned tier and lens models for this run"];
      const held = previewOf(await preview(target, options({ ...measured, notes })));
      const r = await preview(target, options({ ...measured, spendLimit: "none" }));
      expect(r.exitCode, r.text).toBe(0);
      expect(validate(REVIEW_V2, r.data)).toEqual([]);
      const p = previewOf(r);
      const estimate = held["estimate_usd"] as number;
      expect(held).toMatchObject({ cap_usd: hardStopFor(estimate), limit_usd: 2 });
      expect(p).toMatchObject({
        price_basis: "measured",
        estimate_usd: estimate,
        cap_usd: null,
        limit_usd: 2,
        auto: held["auto"],
        spend_limit: "none",
      });
      expect(linesOf(r.text).filter((l) => l.startsWith("price:"))).toEqual([
        `price: $${estimate.toFixed(2)} (estimate, measured on ${MEASURED.model_id}) — no dollar limit; the 60-minute limit still holds (limit without asking: $2.00)`,
      ]);
      // a key shown under a stop never starts a run without one
      expect(p["key"]).not.toBe(held["key"]);
      // with none of the new fields, none of the new keys
      for (const k of ["engine", "notes", "spend_limit", "when_billed", "cap_note"])
        expect(k in held, k).toBe(false);
    },
  );

  // MUTATION: keep `limit` at the unmeasured stop under `noLimit` — limit_usd
  // names a stop that is not there, and this fails.
  it(
    "on an unmeasured engine: the engine's own lines, no limit, and still one question a model",
    { timeout: HEAVY_TIMEOUT_MS },
    async () => {
      const opts = options(onEngine({ spendLimit: "none" }));
      const r = await preview(target, opts);
      expect(r.exitCode, r.text).toBe(0);
      expect(validate(REVIEW_V2, r.data)).toEqual([]);
      expect(previewOf(r)).toMatchObject({
        price_basis: "unmeasured",
        estimate_usd: null,
        cap_usd: null,
        limit_usd: null,
        auto: false,
        engine: ENGINE,
        spend_limit: "none",
        model: { pick: "engine-default", credential: { subscription: true } },
      });
      expect(linesOf(r.text)).toEqual([
        ...MODEL_LINES,
        "price: no estimate for acme-cli/model-a (not measured) — no dollar limit; the 60-minute limit still holds",
        "list prices: your Acme Agent plan is not billed per review",
      ]);

      // nobody to ask: refused, with the flags the start has to repeat
      const key = previewOf(r)["key"] as string;
      const flags = ["--engine", "acme", "--spend-limit", "none"];
      const again = {
        ...opts,
        route: async () => onEngine({ spendLimit: "none", startFlags: flags }),
      };
      const none = await review(target, again);
      expect(errorsOf(none)).toEqual([
        `no estimate for acme-cli/model-a and no terminal to ask: qcr review --engine acme --spend-limit none --key ${key}, or name the stop with --limit`,
      ]);
      // somebody: the question says that nothing stops it, and is asked once
      const asked: string[] = [];
      await review(target, opts, { confirm: async (q) => (asked.push(q), true) });
      expect(asked).toEqual([
        "Run on acme-cli/model-a with no estimate? There is no dollar limit; the 60-minute limit still holds. (Reviews on this model will not ask again.)",
      ]);
      expect(readModelChoice(opts.agentDir).noEstimateOk).toEqual(["acme-cli/model-a"]);
      expect(previewOf(await preview(target, opts))["auto"]).toBe(true);
    },
  );

  // MUTATION: drop `&& opts.limits.limitUsd === undefined` from `noLimit` — the
  // stop the person named for this run is dropped for a setting, and this fails.
  it(
    "a limit named for the run holds over none, and the engine says how it holds it",
    { timeout: HEAVY_TIMEOUT_MS },
    async () => {
      const r = await preview(
        target,
        options(onEngine({ spendLimit: "none", capNote: CAP_NOTE }), { limitUsd: 5 }),
      );
      expect(validate(REVIEW_V2, r.data)).toEqual([]);
      expect(previewOf(r)).toMatchObject({ cap_usd: 5, limit_usd: 5, cap_note: CAP_NOTE });
      expect("spend_limit" in previewOf(r)).toBe(false);
      expect(r.text).toContain(
        `price: no estimate for acme-cli/model-a (not measured) — the run stops at $5.00: ${CAP_NOTE}`,
      );
      // there is nothing to hold where there is no stop
      const none = await preview(
        target,
        options(onEngine({ spendLimit: "none", capNote: CAP_NOTE })),
      );
      expect("cap_note" in previewOf(none)).toBe(false);
      expect(none.text).not.toContain(CAP_NOTE);
    },
  );

  // On a plan the default has no dollar limit already, so taking "the limit" off changes
  // one thing: the run goes on, and is billed, once the plan starts to bill.
  // MUTATION: leave `billedKey` out of reviewKey's input in runPipeline
  // (packages/pi-plugin/src/reviewapi.ts): a yes to the review that stops there starts the
  // one that goes on, and this fails. MUTATION: in billedKey (plankey.ts) ask for "go"
  // alone: that yes starts one that an API key pays from its first word, with no limit.
  it(
    "on a plan a preview says what the start of billing does, and a yes to one that stops is none to one that goes on",
    { timeout: HEAVY_TIMEOUT_MS },
    async () => {
      const plan = (whenBilled?: "stop" | "go", limits = {}): ReviewOptions =>
        options(onEngine({ spendLimit: "none", ...(whenBilled ? { whenBilled } : {}) }), limits);
      const words: string[] = [];
      const [plain, stops, goes, held] = await Promise.all(
        [plan(), plan("stop"), plan("go"), plan("go", { limitUsd: 5 })].map(async (o, i) => {
          const r = await preview(target, o);
          expect(validate(REVIEW_V2, r.data)).toEqual([]);
          words[i] = linesOf(r.text).at(-1)!;
          return previewOf(r);
        }),
      );
      // MUTATION: drop `whenBilledWords` from the line on the plan in reviewapi.ts: at a
      // terminal a review that will be billed reads like one that ends there.
      const says = "list prices: your Acme Agent plan is not billed per review";
      const then = `${says}; when it starts to bill for more use, this review`;
      expect(words).toEqual([
        says,
        `${then} ends`,
        `${then} goes on and is billed`,
        `${then} goes on and is billed, up to $5.00`,
      ]);
      expect(held).toMatchObject({ when_billed: "go", cap_usd: 5 });
      expect([plain, stops, goes].map((p) => p!["when_billed"])).toEqual([undefined, "stop", "go"]);
      expect(plain!["key"]).toBe(goes!["key"]);
      const goesOn = plan("go");
      const onKey = options(
        onEngine({
          spendLimit: "none",
          result: { ok: true, route: route({ credential: metered }) },
        }),
      );
      for (const o of [goesOn, onKey]) {
        const limits = { ...o.limits, key: stops!["key"] as string };
        const refused = await review(target, { ...o, limits });
        expect(errorsOf(refused)[0]).toMatch(/^--key \w+ does not match this review/);
      }
      const taken = await review(target, {
        ...goesOn,
        limits: { ...goesOn.limits, key: goes!["key"] as string },
      });
      expect(errorsOf(taken)[0]).toMatch(/no runtime is built/);
    },
  );

  // The skills up to 1.8.1 preview without `--limit` and name the person's limit only at the
  // start, beside the preview's key. They speak contract 2, so they never run an engine,
  // where a limit has to be named to the preview too: that one's key then starts it.
  // MUTATION: compare every key that is given (reviewapi.ts, the check above `if (!auto)`):
  // their start is refused each time it is tried, and this fails.
  it(
    "a limit named only at the start starts an older skill's review on pi; on an engine the preview takes it too",
    { timeout: HEAVY_TIMEOUT_MS },
    async () => {
      const start = async (opts: ReviewOptions, key: unknown): Promise<string> => {
        const limits = { ...opts.limits, limitUsd: 5, key: key as string };
        return errorsOf(await review(target, { ...opts, limits }))[0]!;
      };
      const on = (over: Partial<ReviewRouted>, contract: number, limits = {}): ReviewOptions => ({
        ...options(
          { result: { ok: true, route: route() }, inventory, surface: "app", ...over },
          limits,
        ),
        contract,
      });
      const older = on({}, 2);
      expect(await start(older, previewOf(await preview(target, older))["key"])).toMatch(
        /no runtime is built/,
      );
      const newer = on({ engine: ENGINE }, 3);
      expect(await start(newer, previewOf(await preview(target, newer))["key"])).toMatch(
        /does not match this review .* preview again$/,
      );
      const again = on({ engine: ENGINE }, 3, { limitUsd: 5 });
      expect(await start(again, previewOf(await preview(target, again))["key"])).toMatch(
        /no runtime is built/,
      );
      expect(errorsOf(await preview(target, on({ engine: ENGINE }, 2)))[0]).toMatch(
        /contract 2 cannot say so/,
      );
    },
  );

  // MUTATION: drop `harness` from the RoundSpec runPipeline builds — the round's
  // own errors say that pi failed, and this fails.
  it("the round is told what runs it", { timeout: HEAVY_TIMEOUT_MS }, async () => {
    const specs: RoundSpec[] = [];
    const run = (routed: ReviewRouted): Promise<unknown> =>
      review(target, {
        ...options(routed, { limitUsd: 1000 }),
        debugRound: async (s) => {
          specs.push(s);
          throw new Error("the round ends here");
        },
      });
    await run(onEngine());
    await run(measured);
    expect(specs.map((s) => s.harness)).toEqual(["Acme Agent", undefined]);
    expect("harness" in specs[1]!).toBe(false);
  });

  /** A review whose session is real and whose model is a script: each reply
   * says that it is still reading, and costs nine dollars. */
  const overScript = (
    over: Partial<ReviewRouted>,
    limits: Partial<ReviewOptions["limits"]> = {},
    reply: () =>
      | ReturnType<typeof fauxAssistantMessage>
      | Promise<ReturnType<typeof fauxAssistantMessage>> = () =>
      fauxAssistantMessage("still reading"),
  ): ReviewOptions => {
    const faux = pricedFaux(() => 9, { provider: "faux", models: [{ id: "m" }] });
    faux.appendResponses([reply, reply, reply]);
    return {
      ...options(
        {
          result: { ok: true, route: route({ provider: "faux", spec: "faux/m" }) },
          inventory,
          surface: "app",
          ...over,
        },
        limits,
      ),
      config: { ...ctx.cfg, models: { ...ctx.cfg.models, model: "faux/m" } },
      runtime: () =>
        reviewSdkRuntime({
          lens: () => ({ factories: [], toolNames: [] }),
          homeDir: join(tmp, "no-home"),
          makeHost: async (o) =>
            PiHost.create({
              ...o,
              ownsProcess: false,
              configureModels: (r) => {
                r.registerNativeProvider(faux.provider);
              },
            }),
        }),
    };
  };

  // The preview's null has to reach the round: a session that is handed a number
  // is stopped at it, whatever was said before.
  // MUTATION: hand the round a stop all the same (`capUsd: stop ?? 5` in the
  // RoundSpec runPipeline builds, packages/pi-plugin/src/reviewapi.ts) — the
  // first reply ends the review as stopped at its limit, and this fails.
  it("a run with no limit is not stopped at a price", { timeout: HEAVY_TIMEOUT_MS }, async () => {
    const r = await review(target, overScript({ spendLimit: "none" }), {
      confirm: async () => true,
    });
    // the script writes no record, so the review ends, but as one that ran on
    expect(r.data).toMatchObject({
      partial: false,
      errors: ["the review wrote no findings record"],
    });
    expect(r.data["cost_usd"]).toBeGreaterThan(5);
    expect(r.text).not.toMatch(/[Ss]topped at/);
  });

  // MUTATION: drop `ranLong` from why a review did not finish (reviewapi.ts): on an engine
  // too, one that ran out of time reads like one that forgot to write its findings.
  it(
    "a review on an engine that ran out of time says so",
    { timeout: HEAVY_TIMEOUT_MS },
    async () => {
      const why = async (over: Partial<ReviewRouted>): Promise<string> => {
        const late = () =>
          new Promise<ReturnType<typeof fauxAssistantMessage>>((done) => {
            setTimeout(() => done(fauxAssistantMessage("still reading")), 2500);
          });
        const o = overScript({ spendLimit: "none", ...over }, { timeoutMs: 1000 }, late);
        const r = await review(target, o, { confirm: async () => true });
        expect(r.data).toMatchObject({ ok: false, partial: false });
        return errorsOf(r)[0]!;
      };
      expect(await why({ engine: ENGINE })).toMatch(
        /^the review reached its \d+-minute limit before it finished\. A smaller target .* --preset quick$/,
      );
      expect(await why({})).toBe("the review wrote no findings record");
    },
  );

  // An engine whose limit is handed out in parts stops before the sum of them
  // is spent, so "stopped at the cap shown" would read as a wrong figure.
  // MUTATION: print today's line whatever `capNote` says — this fails.
  it(
    "a run stopped at an engine's limit says how the limit is held and what moves it",
    { timeout: HEAVY_TIMEOUT_MS },
    async () => {
      const stoppedText = async (name: string, over: Partial<ReviewRouted>): Promise<string> => {
        const r = await review(target, overScript(over, { limitUsd: 5 }));
        expect(r.data, name).toMatchObject({ ok: false, partial: true });
        return r.text;
      };
      expect(await stoppedText("engine", { engine: ENGINE, capNote: CAP_NOTE })).toContain(
        `Stopped at the spend limit ($5.00; spent $9.00): ${CAP_NOTE}. --limit raises it.`,
      );
      expect(await stoppedText("pi", {})).toContain(
        "Stopped at the cap shown ($5.00; spent $9.00).",
      );
    },
  );

  // The one place an older contract could be handed a run it cannot state.
  // MUTATION: drop the `unsaid` refusal in runPipeline — a caller on contract 2
  // reads a null cap as "no price", and this fails.
  it(
    "contracts 1 and 2 are refused in words before anything runs; contract 3 reads version 2",
    { timeout: HEAVY_TIMEOUT_MS },
    async () => {
      const none: ReviewRouted = { ...measured, spendLimit: "none" };
      for (const contract of [1, 2]) {
        for (const call of [preview, review]) {
          const r = await call(target, { ...options(none), contract });
          expect(r.exitCode).toBe(1);
          expect(r.data).toEqual({
            schema_version: contract,
            ok: false,
            errors: [engineContractRefusal(contract, "review", { noLimit: true })],
          });
        }
        const engine = await preview(target, { ...options(onEngine(), { limitUsd: 5 }), contract });
        expect(errorsOf(engine)[0]).toMatch(/^this review would run on Acme Agent, and contract/);
        // with a limit on pi, the review it always was
        const held = await preview(target, { ...options(measured), contract });
        expect(held.exitCode, held.text).toBe(0);
        expect(held.data["schema_version"]).toBe(contract);
      }
      const three = await preview(target, { ...options(none), contract: 3 });
      expect(three.exitCode).toBe(0);
      expect(three.data["schema_version"]).toBe(2);
    },
  );

  it(
    "an engine with no route says why in its own words, and no pi login is named",
    { timeout: HEAVY_TIMEOUT_MS },
    async () => {
      const refusal = "Acme Agent is not signed in: open `acme` and sign in";
      const routed: ReviewRouted = {
        result: { ok: false, refusal: { code: "no-credential" } },
        inventory: [],
        surface: "app",
        refusal,
      };
      const r = await preview(target, options(routed));
      expect(r.exitCode, r.text).toBe(0);
      expect(previewOf(r)).toMatchObject({
        model: null,
        refusal: { code: "no-credential", text: refusal },
      });
      expect(r.text).toContain("  model: none\n");
      expect(r.text).toContain(`  ✗ ${refusal}`);
      expect(r.text).not.toMatch(/qcr login|pi has/);
      expect(errorsOf(await review(target, options(routed)))).toEqual([refusal]);
    },
  );

  // The key of a review under a stop, as it was before a review could go
  // without one. MUTATION: write a missing cap into reviewKey as null for every
  // review — this fails.
  it("the key of a review with a stop is what it was", () => {
    expect(
      reviewKey({
        headSha: "h",
        baseSha: "b",
        lenses: ["pass-x--deep"],
        lines: 3,
        cap_usd: 1.5,
        models: ["alpha/m:high", "alpha/m:medium"],
      }),
    ).toBe("882369fbdbb80991");
  });
});

// ---- a scan ------------------------------------------------------------------------

const SHA1 = "1".repeat(40);
const SHA2 = "2".repeat(40);
const UNITS = Array.from({ length: 12 }, (_, i) => `u${String(i + 1).padStart(2, "0")}`);
const text = (lines: number, word: string): string =>
  Array.from({ length: lines }, (_, i) => `${word}_${i + 1} = ${i + 1}`).join("\n") + "\n";
/** Twelve units of one file each, all of one size, so each case costs the same. */
const TREE: Record<string, string> = Object.fromEntries(
  UNITS.map((u) => [`${u}/a.py`, text(100, u)]),
);
const TREE2 = { ...TREE, "u03/a.py": text(100, "changed"), "u07/a.py": text(100, "changed") };
const blob = (s: string): string => createHash("sha1").update(s).digest("hex");

/** What the scan lens answers: one finding on the first focus file. */
const answer = (spec: CaseSpec): string =>
  spec.agent.startsWith("pass-validate")
    ? "NONE\n"
    : spec.agent.startsWith("pass-sec-threat-model")
      ? `THREAT MODEL ${spec.id} @sha\n\n## Entry points\n\n- \`u01/**\` — the public API.\n`
      : [
          `FINDINGS ${spec.agent.replace(/--.*$/, "")} SCAN ${spec.id} @sha`,
          `- path: ${spec.files[0]}`,
          "  line: 2-3",
          "  kind: bug",
          "  severity: P1",
          "  claim: it does the wrong thing",
          "",
          "SUGGEST NONE",
        ].join("\n");

type Reply = Partial<Extract<CaseOutcome, { ok: true }>> | Extract<CaseOutcome, { ok: false }>;

/** A case runner that is watched live, as pi's: `reply` says what each call
 * ended with, by default a reading that cost ten cents. */
function live(
  reply: (spec: CaseSpec) => Reply | Promise<Reply> = () => ({}),
): CaseRunner & { specs: CaseSpec[] } {
  const specs: CaseSpec[] = [];
  return {
    specs,
    run: async (spec) => {
      specs.push(spec);
      const r = await reply(spec);
      return r.ok === false ? r : { ok: true, output: answer(spec), cost_usd: 0.1, ...r };
    },
  };
}

/** What the fake below did with its money. */
interface Ledger {
  specs: CaseSpec[];
  /** The most that was spent and handed out at one moment. */
  peakUsd: number;
  /** The most calls that ran at one moment. */
  peakCalls: number;
  spentUsd: number;
}

/** A runner that learns a call's cost only when it ends. `spends` says what a
 * call does with what it was handed: by default it spends it all. A cost of
 * null is one nobody told, and may have been all of it. */
function handed(
  spends: (budget: number, spec: CaseSpec, nth: number) => Reply & { cost_usd?: number | null } = (
    budget,
  ) => ({ cost_usd: budget }),
): CaseRunner & { did: Ledger } {
  const did: Ledger = { specs: [], peakUsd: 0, peakCalls: 0, spentUsd: 0 };
  let out = 0;
  let calls = 0;
  return {
    did,
    holdsCap: true,
    run: async (spec, signal) => {
      const budget = spec.budget_usd;
      if (budget === undefined) throw new Error(`${spec.id} was told no budget`);
      const nth = did.specs.push(spec);
      out += budget;
      calls++;
      did.peakUsd = Math.max(did.peakUsd, did.spentUsd + out);
      did.peakCalls = Math.max(did.peakCalls, calls);
      // several turns of the loop, so that cases overlap as real ones do
      for (let i = 0; i < 3; i++) await new Promise((r) => setImmediate(r));
      const r = signal.aborted
        ? { ok: false as const, reason: "stopped", cost_usd: null }
        : spends(budget, spec, nth);
      const cost = r.cost_usd === undefined ? budget : r.cost_usd;
      out -= budget;
      calls--;
      did.spentUsd += cost ?? budget;
      return r.ok === false
        ? { ...r, cost_usd: cost }
        : { ok: true, output: answer(spec), ...r, cost_usd: cost };
    },
  };
}

describe("a scan", () => {
  let home: string;
  let clock = Date.parse("2026-09-29T10:00:00Z");
  beforeEach(() => {
    home = mkdtempSync(join(tmp, "scan-"));
  });
  afterEach(() => rmSync(home, { recursive: true, force: true }));

  function scanner(
    cases: CaseRunner,
    scan: Partial<ScanConfig> = {},
    o: { head?: string; logs?: string[] } = {},
  ): ScanRunner {
    const trees: Record<string, Record<string, string>> = { [SHA1]: TREE, [SHA2]: TREE2 };
    const listOf = (sha: string) =>
      Object.entries(trees[sha] ?? {}).map(([path, t]) => ({ path, blob: blob(t) }));
    return new ScanRunner({
      state: stateHomeFs(home),
      clock: () => new Date((clock += 1000)),
      cases,
      source: {
        location: "/reviewed-repo",
        resolve: (ref) => (ref === "HEAD" ? (o.head ?? SHA1) : ref in trees ? ref : null),
        open: (sha) => ({
          ok: true,
          tree: {
            sha,
            root: "/tree",
            files: listOf(sha),
            read: (p) => trees[sha]?.[p] ?? null,
            lines: (p) => {
              const t = trees[sha]?.[p];
              return t === undefined ? null : t.split("\n").length - 1;
            },
          },
        }),
        list: (sha) => (sha in trees ? listOf(sha) : null),
      },
      savedCut: () => ({
        ok: true,
        cut: {
          units: UNITS.map((u) => ({ name: u, roots: [u], kind: "directory", note: "" })),
          ignored: [],
        },
      }),
      settings: () => ({
        ok: true,
        settings: { scan: { ...SCAN_DEFAULTS, validator: false, ...scan }, riskPasses: [] },
      }),
      buildAgents: () => ({ ok: true }),
      log: (l) => o.logs?.push(l),
    });
  }

  const onPi: ScanRouted = {
    result: {
      ok: true,
      route: route({
        provider: "prov",
        providerName: "Prov",
        spec: "prov/model-a",
        pick: "newest",
        credential: { kind: "api_key", origin: "env-key", subscription: false },
      }),
    },
    surface: "app",
  };
  const unlimited: ScanRouted = { ...onPi, spendLimit: "none" };
  const onEngine = (over: Partial<ScanRouted> = {}): ScanRouted => ({
    result: { ok: true, route: route() },
    surface: "app",
    engine: ENGINE,
    modelLines: ["model: acme-cli/model-a", "engine: Acme Agent 4.5.6"],
    ...over,
  });

  const planned = async (
    s: ScanRunner,
    args: Parameters<ScanRunner["preview"]>[0] = {},
  ): Promise<ScanPreview> => {
    const p = await s.preview(args);
    if (!p.ok) throw new Error(p.errors.join("; "));
    return p.preview;
  };
  /** Preview, start with the key it showed, and wait for the end. */
  const drive = async (
    s: ScanRunner,
    args: Parameters<ScanRunner["preview"]>[0] = {},
  ): Promise<{ preview: ScanPreview; run: ScanRun & { display: string } }> => {
    const p = await planned(s, args);
    const r = await s.start({ ...args, key: p.key });
    if (!r.ok) throw new Error(r.errors.join("; "));
    await s.idle();
    return { preview: p, run: s.status().run! };
  };
  const done = (run: ScanRun): number => run.cases.filter((c) => c.status === "done").length;

  // MUTATION: leave the calibration branch for a run with no limit (drop
  // `|| model.noLimit` in ScanRunner.plan) — the first scan reads three cases
  // and stops, and this fails.
  it("the first scan reads its whole plan: no calibration, no estimate, nothing that stops it", async () => {
    const runner = live();
    const s = scanner(runner);
    const p = await planned(s, { model: unlimited });
    expect(p).toMatchObject({
      mode: "stage1",
      cap_usd: null,
      estimate_usd: null,
      spend_limit: "none",
      remaining_cases: 0,
      blockers: [],
    });
    expect(p.cases).toHaveLength(12);
    const words = renderPreview(p, CLI_VERBS);
    expect(words).toContain(
      "12 case(s), 12 files, 1200 lines. No estimate: no price is measured at these settings yet. " +
        "There is no dollar limit: nothing stops this run at a price.",
    );
    expect(words).not.toMatch(/stops hard|an unknown price|\$NaN|null/);
    // the same plan under a limit is the calibration run it always was
    const notes = ["stage 1 runs on a model of its own"];
    const held = await planned(s, { model: { ...onPi, notes } });
    expect(held).toMatchObject({ mode: "calibration", cap_usd: 3, estimate_usd: null });
    expect(held.cases).toHaveLength(3);
    for (const k of ["engine", "notes", "spend_limit", "when_billed", "cap_note"])
      expect(k in held, k).toBe(false);
    expect(held.key).not.toBe(p.key);

    const { run } = await drive(s, { model: unlimited });
    expect(run).toMatchObject({ mode: "stage1", state: "complete", cap_usd: null });
    expect(done(run)).toBe(12);
    // $1.20 is far more than one case and far less than the limit it had not
    expect(run.spent_usd).toBeCloseTo(1.2, 6);
    expect(startedLine(run, CLI_VERBS)).toContain("12 case(s), no dollar limit.");
    expect(renderStatus(s.status(), CLI_VERBS)).toContain("spent $1.20, no dollar limit");
    expect(scanStatusLine(run, 0, 5000)).toBe(
      "QuickReview: scanning 12/12 cases · $1.20, no dollar limit · 12 findings · 5s",
    );
    // no runner is told a budget where there is none to hand out
    expect(runner.specs.every((c) => !("budget_usd" in c))).toBe(true);
  });

  // MUTATION: write `cap ?? 0` into the plan key (scanrun.ts `capKey`) — a key
  // shown for a run held at zero starts one that nothing holds, and this fails.
  it("a key shown under a limit never starts a run without one, nor the other way round", async () => {
    const s = scanner(live());
    await drive(s, { model: unlimited });
    const changed = scanner(live(), {}, { head: SHA2 });
    const a = await planned(changed, { model: onPi, delta: true });
    const b = await planned(changed, { model: unlimited, delta: true });
    expect(b.estimate_usd).toBeCloseTo(a.estimate_usd!, 9);
    expect(a.cap_usd).toBeCloseTo(0.2, 6);
    expect(b.cap_usd).toBeNull();
    for (const [key, model] of [
      [a.key, unlimited],
      [b.key, onPi],
    ] as const) {
      const r = await changed.start({ key, model, delta: true });
      expect(!r.ok && r.errors[0]).toMatch(/^the plan changed since that preview/);
    }
    expect(renderPreview(b, CLI_VERBS)).toMatch(
      /Estimate \$0\.20, measured at \$1\.00\/kline over 12 finished case\(s\)\. There is no dollar limit: nothing stops this run at a price\./,
    );
    // nor where the limit is the zero of readings a model with no price made
    rmSync(home, { recursive: true, force: true });
    await drive(scanner(live(() => ({ cost_usd: 0 }))), { model: unlimited });
    const zero = await planned(changed, { model: onPi, delta: true });
    const none = await planned(changed, { model: unlimited, delta: true });
    expect([zero.cap_usd, none.cap_usd]).toEqual([0, null]);
    expect(none.key).not.toBe(zero.key);
  });

  // MUTATION: drop `&& !model.noLimit` from the delta's blocker — this fails.
  it("a delta may start with no measured price", async () => {
    // a first scan nobody could price: covered, and no rate to show for it
    await drive(scanner(live(() => ({ cost_usd: null }))), { model: unlimited });
    const s = scanner(live(), {}, { head: SHA2 });
    const held = await planned(s, { model: onPi, delta: true });
    expect(held.blockers[0]).toMatch(/^no measured price for stage 1 at these settings/);
    const p = await planned(s, { model: unlimited, delta: true });
    expect(p).toMatchObject({ mode: "delta", cap_usd: null, estimate_usd: null, blockers: [] });
    expect(renderPreview(p, CLI_VERBS)).toContain(
      "No estimate: no price is measured at these settings yet. There is no dollar limit: nothing stops this run at a price. No deep pass runs on a delta.",
    );
    const { run } = await drive(s, { model: unlimited, delta: true });
    expect(run).toMatchObject({ mode: "delta", state: "complete" });
    expect(done(run)).toBe(2);
  });

  // MUTATION: drop `cap !== null && cap > EPS` from the unknown-spend stop in
  // drive() — the run ends at the first case nobody priced, and this fails.
  it("cases nobody told the cost of are counted and said, and stop nothing", async () => {
    let n = 0;
    const s = scanner(live(() => ({ cost_usd: ++n % 3 === 0 ? null : 0.1 })));
    const { run } = await drive(s, { model: unlimited });
    expect(run.state).toBe("complete");
    expect(run.unpriced_cases).toBe(4);
    expect(run.problems).toEqual([]);
    const words = renderStatus(s.status(), CLI_VERBS);
    expect(words).toContain("spent $0.80 + 4 cases unknown, no dollar limit");
    // the same runner under a limit is stopped at the first of them, as ever
    rmSync(home, { recursive: true, force: true });
    n = 0;
    const held = await drive(scanner(live(() => ({ cost_usd: ++n % 3 === 0 ? null : 0.1 }))), {
      model: onPi,
    });
    expect(held.run.state).toBe("complete"); // the third of three cases: nothing was left to stop
    expect(held.run.problems[0]).toMatch(/ended with no total price/);
  });

  // MUTATION: keep "the companion's pi" in the calibration's blocker whatever
  // runs the cases (scanrun.ts plan) — this fails.
  it("a finished scan nobody priced blocks a limited one, naming the engine, and no other", async () => {
    const free = live(() => ({ cost_usd: null }));
    await drive(scanner(free), { model: onEngine({ spendLimit: "none" }) });
    const s = scanner(free, {}, { head: SHA2 });
    const held = await planned(s, { model: onEngine() });
    expect(held.blockers[0]).toMatch(
      /^12 stage-1 case\(s\) finished at these settings but the case runner priced none of them — .*\(check that Acme Agent says what a case costs, or scan without a dollar limit: --spend-limit none\)$/,
    );
    const p = await planned(s, { model: onEngine({ spendLimit: "none" }) });
    expect(p).toMatchObject({ mode: "stage1", estimate_usd: null, blockers: [] });
  });

  it("the threat-model stage has no stop either", async () => {
    const s = scanner(live(), { threat_model: "auto" });
    const r = await s.proposeThreatModel({ model: unlimited });
    if (!r.ok) throw new Error(r.errors.join("; "));
    expect(r.preview).toMatchObject({ cap_usd: null, estimate_usd: null });
    expect(renderThreatModelPreview(r.preview, CLI_VERBS, r)).toContain(
      "No threat-model run has finished here, so there is no estimate. There is no dollar limit: nothing stops this run at a price.",
    );
    // it comes first in a scan's own preview, and a start of the scan says so
    const p = await planned(s, { model: unlimited });
    expect(p.threat_model_stage).toMatchObject({ key: r.preview.key, cap_usd: null });
    const early = await s.start({ key: p.key, model: unlimited });
    expect(!early.ok && early.errors[0]).toContain(
      `start it with key ${r.preview.key}, with no dollar limit, then preview again`,
    );
    const started = await s.startThreatModel({ key: r.preview.key, model: unlimited });
    if (!started.ok) throw new Error(started.errors.join("; "));
    await s.idle();
    expect(s.status().run).toMatchObject({ state: "complete", cap_usd: null, spent_usd: 0.1 });
    // the next one names what it cost
    const next = await s.proposeThreatModel({ model: unlimited });
    expect(next.ok && renderThreatModelPreview(next.preview, CLI_VERBS)).toContain(
      "The last one cost $0.10; this one has no dollar limit.",
    );
  });

  // The first run's cost becomes the next one's estimate. Where nobody told it,
  // that estimate is zero, which stands in for nothing.
  // MUTATION: test `c.estimate_usd === null` in untoldCases
  // (packages/pi-plugin/src/pricing.ts) — the second run "spent $0.00", and this
  // fails.
  it("a threat model after one nobody told the cost of is unknown too, never $0.00", async () => {
    const s = scanner(
      live(() => ({ cost_usd: null })),
      { threat_model: "always" },
    );
    for (const nth of ["first", "second"]) {
      const p = await s.proposeThreatModel({ model: unlimited });
      if (!p.ok) throw new Error(p.errors.join("; "));
      expect(p.preview.estimate_usd, nth).toBe(nth === "first" ? null : 0);
      await s.startThreatModel({ key: p.preview.key, model: unlimited });
      await s.idle();
      expect(s.status().run, nth).toMatchObject({ mode: "threat-model", state: "complete" });
      const words = renderStatus(s.status(), CLI_VERBS);
      expect(words, nth).toContain("spent unknown (1 case), no dollar limit");
      expect(words, nth).not.toContain("counted at");
      const r = await verb(s, ["status"], unlimited);
      expect(r.data["run"], nth).toMatchObject({ spent_usd: null, unpriced_cases: 1 });
    }
    const last = await s.proposeThreatModel({ model: unlimited });
    expect(last.ok && renderThreatModelPreview(last.preview, CLI_VERBS, last)).toContain(
      "What the last one cost is not known; this one has no dollar limit.",
    );
  });

  it("a scan at a rate of zero whose cases never told their cost spent an unknown amount", async () => {
    await drive(scanner(live(() => ({ cost_usd: 0 }))), { model: unlimited });
    const all = Object.fromEntries(Object.keys(TREE).map((p) => [p, text(100, "again")]));
    const s = rescan(
      live(() => ({ ok: false, reason: "killed", cost_usd: null })),
      all,
    );
    const { run } = await drive(s, { model: unlimited });
    expect(run).toMatchObject({ estimate_usd: 0, unpriced_cases: 12 });
    expect(renderStatus(s.status(), CLI_VERBS)).toContain(
      "spent unknown (12 cases), no dollar limit",
    );
    expect((await verb(s, ["status"], unlimited)).data["run"]).toMatchObject({ spent_usd: null });
  });

  // MUTATION: store `plan.total_usd` as the cap of a proposal with no limit
  // (scanrun.ts planStage2) — the run is stopped at an estimate, and this fails.
  it("stage 2: the rows' total is an estimate, not a stop", async () => {
    await drive(scanner(live()), { model: unlimited });
    // each row costs ten times what stage 1's rate says
    const runner = live((spec) => ({ cost_usd: spec.agent.startsWith("pass-scan") ? 0.1 : 5 }));
    const s = scanner(runner);
    const rows = ["u01", "u02", "u03"].map((u) => ({
      lens: "pass-security",
      files: [`${u}/a.py`],
      reason: "who may call it",
    }));
    const r = await s.proposeStage2({ rows, model: unlimited });
    if (!r.ok) throw new Error(r.errors.join("; "));
    const total = proposalTotal(r.proposal);
    expect(r.proposal.cap_usd).toBeNull();
    expect(total).toBeGreaterThan(0);
    const words = renderProposal(r.proposal, CLI_VERBS, r);
    expect(words).toContain(
      `estimate $${total.toFixed(2)}, and no dollar limit: nothing stops the run there; validator off.`,
    );
    expect(words).toContain("only runnable rows.");
    expect(words).not.toMatch(/stops hard/);
    // the same rows under a limit are another proposal, held at their total
    const held = await s.proposeStage2({ rows, model: onPi });
    expect(held.ok && held.proposal.cap_usd).toBeCloseTo(total, 9);
    expect(held.ok && held.proposal.key).not.toBe(r.proposal.key);

    // stored and read back, as the TUI's click reads it
    const again = await s.proposeStage2({ rows, model: unlimited });
    expect(again.ok && again.proposal.key).toBe(r.proposal.key);
    expect(clickStartStage2(home, r.proposal.key)).toMatchObject({
      ok: true,
      line: "stage 2 asked to start — 3 row(s), no dollar limit; the companion starts it within seconds",
    });
    const started = await s.startStage2({
      key: r.proposal.key,
      rows: ["row-1", "row-3"],
      model: unlimited,
    });
    if (!started.ok) throw new Error(started.errors.join("; "));
    await s.idle();
    const run = s.status().run!;
    expect(run).toMatchObject({ mode: "stage2", state: "complete", cap_usd: null, spent_usd: 10 });
    expect(run.estimate_usd).toBeCloseTo((total / 3) * 2, 9);
  });

  // MUTATION: leave `billedKey` out of plannedModel's key, or `when_billed` out of the key
  // plan() builds (packages/pi-plugin/src/scan/scanrun.ts): a yes to a run that ends when
  // the plan starts to bill starts one that goes on, and this fails.
  it("a scan, a stage 2 and a threat model say what the start of billing does, each under its own key", async () => {
    const stops = onEngine({ spendLimit: "none", whenBilled: "stop" });
    const goes = onEngine({ spendLimit: "none", whenBilled: "go" });
    await drive(scanner(live()), { model: stops });
    const s = scanner(live(), { threat_model: "always" }, { head: SHA2 });
    const file = join(tmp, "one-row-billed.json");
    const row = { lens: "pass-security", files: ["u01/a.py"], reason: "auth" };
    writeFileSync(file, JSON.stringify([row]));
    /** What a verb answers where the plan's words are, and its key. */
    const said = async (args: string[], model: ScanRouted): Promise<[unknown, unknown]> => {
      const { code, out, data } = await verb(s, args, model);
      expect(code, out).toBe(0);
      expect(validate(SCAN_V2, data)).toEqual([]);
      const at = (data["preview"] ?? data) as Json;
      return [at["when_billed"], (at["key"] ?? (data["proposal"] as Json)["key"]) as string];
    };
    for (const args of [
      ["preview", "--delta"],
      ["stage2", "propose", "--rows", file],
      ["threat-model", "propose"],
    ]) {
      const name = args.join(" ");
      const [plain, held, on] = [
        await said(args, onEngine({ spendLimit: "none" })),
        await said(args, stops),
        await said(args, goes),
      ];
      expect([plain[0], held[0], on[0]], name).toEqual([undefined, "stop", "go"]);
      // A login that is billed, or may be, has nothing that ends it either.
      expect(plain[1], name).toBe(on[1]);
      expect(on[1], name).not.toBe(held[1]);
    }
  });

  // A click in the TUI names no model, so it cannot start what `qcr scan` proposed.
  // MUTATION: drop `startFlags` from the verb's proposeStage2 call (scanverbs.ts) —
  // the line that is offered starts another scan, on pi, whose key does not match,
  // and this fails.
  it("a proposal that cannot be started here names the line that starts it", async () => {
    const s = scanner(live());
    await drive(s, { model: onEngine({ spendLimit: "none" }) });
    const file = join(tmp, "one-row.json");
    writeFileSync(
      file,
      JSON.stringify([{ lens: "pass-security", files: ["u01/a.py"], reason: "auth" }]),
    );
    const refusal = async (args: string[], model: ScanRouted, startFlags?: string[]) => {
      const more = startFlags === undefined ? {} : { startFlags };
      const p = await verb(s, ["stage2", "propose", "--rows", file, ...args], model, more);
      const { key } = p.data["proposal"] as { key: string };
      const r = await s.startStage2({ key });
      return (r.ok ? "" : r.errors[0]!)
        .replaceAll(key, "K")
        .replace(/^.*under the same model: /, "");
    };
    const engine = ["--engine", "acme"];
    expect(await refusal([], onEngine(), engine)).toBe(
      "qcr scan stage2 start --key K --engine acme",
    );
    expect(await refusal(["--model", "a b"], onEngine(), engine)).toBe(
      "qcr scan stage2 start --key K --model 'a b' --engine acme",
    );
    // made on pi, any surface on the same model can start it
    rmSync(home, { recursive: true, force: true });
    await drive(s, { model: unlimited });
    expect(await refusal([], unlimited)).toBe(
      "qcr scan stage2 start --key K (or /qcr-scan stage2 start --key K in pi)",
    );
  });

  it("the plugin's question names the price, and that nothing holds it there", () => {
    const rate = { usd_per_kline: 1, cases: 3, lines: 300, cost_usd: 0.3 } as ScanPreview["rate"];
    expect(priceWords({ cap_usd: 3, estimate_usd: null, rate: null })).toBe(
      "for about the price of a calibration run; it stops hard at $3.00",
    );
    expect(priceWords({ cap_usd: 1.2, estimate_usd: 1.2, rate })).toBe(
      "for about $1.20; it stops hard at $1.20",
    );
    expect(priceWords({ cap_usd: null, estimate_usd: 1.2, rate })).toBe(
      "for about $1.20, with no dollar limit: nothing stops it at a price",
    );
    expect(priceWords({ cap_usd: null, estimate_usd: null, rate: null })).toBe(
      "with no estimate, since no price is measured yet, and with no dollar limit: nothing stops it at a price",
    );
  });

  // MUTATION: ask only `cap_usd !== null` in priceWords or scanStatusLine.
  it("a stop of zero, for a model nobody has a price for, is never said to stop anything", () => {
    const rate = { usd_per_kline: 0, cases: 3, lines: 300, cost_usd: 0 } as ScanPreview["rate"];
    expect(priceWords({ cap_usd: 0, estimate_usd: 0, rate })).toBe(
      "with no estimate and no dollar stop, since there is no price for its model",
    );
    // The threat model's stop is never zero, but nothing without a price can reach it.
    expect(stage0PriceWords({ cap_usd: 3, estimate_usd: 0 })).toBe(
      "no price measured yet, stopped hard at $3.00, which only a model with a price can reach",
    );
    expect(stage0PriceWords({ cap_usd: 3, estimate_usd: null })).toBe(
      "no price measured yet, stopped hard at $3.00",
    );
    const run = { cap_usd: 0, spent_usd: 0, cases: [], findings: [] } as unknown as ScanRun;
    expect(scanStatusLine(run, 0, 5000)).toContain(hardStopWords(0));
    expect(scanStatusLine(run, 0, 5000)).not.toContain("$");
  });

  it("an engine is named where pi was, and says how it holds a limit beside every stop", async () => {
    const s = scanner(handed(() => ({ cost_usd: 0.1 })));
    const p = await planned(s, { model: onEngine({ capNote: CAP_NOTE }) });
    expect(p).toMatchObject({ engine: ENGINE, cap_note: CAP_NOTE, cap_usd: 3 });
    const words = renderPreview(p, CLI_VERBS);
    expect(words).toContain(`it stops hard at $3.00 (${CAP_NOTE}).`);
    expect(words).toContain(
      "model: acme-cli/model-a\nengine: Acme Agent 4.5.6\nlist prices: your Acme Agent plan is not billed per scan",
    );
    expect(words).not.toMatch(/\bpi\b/);
    const none = await planned(s, { model: onEngine({ capNote: CAP_NOTE, spendLimit: "none" }) });
    expect("cap_note" in none).toBe(false);
    expect(renderPreview(none, CLI_VERBS)).not.toContain(CAP_NOTE);
  });

  // MUTATION: drop the subscription test from modelBlock (scanrender.ts) — a
  // person who pays for every dollar is told it is no bill; drop the engine test —
  // pi's own plan gets a line it never had; drop `whenBilledWords` — a scan that will
  // be billed reads like one that ends there. This fails each time.
  it("dollars on an engine's flat plan are said to be list prices, in every plan", async () => {
    await drive(scanner(live()), { model: onEngine({ spendLimit: "none" }) });
    const s = scanner(live(), { threat_model: "always" });
    const line = /list prices: your Acme Agent plan is not billed per scan.*/g;
    const says = "list prices: your Acme Agent plan is not billed per scan";
    const then = `${says}; when it starts to bill for more use, this scan`;
    for (const [model, said] of [
      [onEngine({ spendLimit: "none" }), says],
      [onEngine({ spendLimit: "none", whenBilled: "stop" }), `${then} ends`],
      [onEngine({ spendLimit: "none", whenBilled: "go" }), `${then} goes on and is billed`],
      // The scan has nothing left to read, so its own stop is nothing: the other two name theirs.
      [onEngine({ whenBilled: "go" }), /this scan goes on and is billed(, up to \$\d+\.\d\d)?$/],
      [onEngine({ result: { ok: true, route: route({ credential: metered }) } }), null],
      [{ ...onPi, result: { ok: true, route: route() } } as ScanRouted, null],
    ] as const) {
      const rows = [{ lens: "pass-security", files: ["u01/a.py"], reason: "who may call it" }];
      const st2 = await s.proposeStage2({ rows, model });
      const tm = await s.proposeThreatModel({ model });
      if (!st2.ok || !tm.ok) throw new Error("no plan");
      if (said instanceof RegExp)
        expect(renderProposal(st2.proposal, CLI_VERBS, st2)).toMatch(/is billed, up to \$\d/);
      for (const words of [
        renderPreview(await planned(s, { model }), CLI_VERBS),
        renderProposal(st2.proposal, CLI_VERBS, st2),
        renderThreatModelPreview(tm.preview, CLI_VERBS, tm),
      ])
        expect(words.match(line) ?? [], words).toEqual(
          said === null ? [] : [typeof said === "string" ? said : expect.stringMatching(said)],
        );
    }
  });

  // The reason a run was stopped for, when no person asked for the stop.
  // MUTATION: drop `active.note(reason)` from ScanRunner.stop — the record says
  // "stopped" and nothing more, and this fails.
  it("a stop with a reason leaves it on the run's record; one a person asked for leaves none", async () => {
    const why = "Acme Agent: your usage limit is reached; it resets at 18:00";
    const s: ScanRunner = scanner(
      live(() => {
        s.stop(why);
        s.stop(why);
        return { ok: false, reason: "stopped" };
      }),
      { concurrency: 1 },
    );
    const { run } = await drive(s, { model: unlimited });
    expect(run.display).toBe("stopped");
    expect(run.problems).toEqual([why]);
    expect(renderStatus(s.status(), CLI_VERBS)).toContain(`! ${why}`);
    // one that stops nothing is there too, and there once
    const billed = "Acme Agent: paid credits are used now";
    const on: ScanRunner = scanner(
      live(() => {
        on.note(billed);
        return {};
      }),
      {},
      { head: SHA2 },
    );
    on.note("nothing runs");
    const went = await drive(on, { model: unlimited });
    expect([went.run.state, went.run.problems]).toEqual(["complete", [billed]]);
    // what was read stays read: a later start goes on from the ledger
    rmSync(home, { recursive: true, force: true });
    const plain: ScanRunner = scanner(
      live(() => {
        plain.stop();
        return { ok: false, reason: "stopped" };
      }),
      { concurrency: 1 },
    );
    expect((await drive(plain, { model: unlimited })).run.problems).toEqual([]);
  });

  // ---- a limit that is handed out ----------------------------------------------

  // MUTATION: hand a case all of the cap instead of what is free (`limit`
  // for `free` in drive()'s handOut) — the parts add up to more than the limit
  // as soon as two run, and the first two tests fail.
  it("eight lanes, no estimate: one case at a time, and never past the limit in sum", async () => {
    const runner = handed();
    const s = scanner(runner);
    const { preview: p, run } = await drive(s, { model: onEngine() });
    expect(p).toMatchObject({ mode: "calibration", cap_usd: 3 });
    expect(run.settings.model).toBe("acme-cli/model-a");
    // the first case is handed all of it and spends it: nothing is left
    expect(runner.did.peakCalls).toBe(1);
    expect(runner.did.peakUsd).toBeLessThanOrEqual(3 + 1e-9);
    expect(run.spent_usd).toBeCloseTo(3, 9);
    expect(run.state).toBe("capped");
    expect(run.cases.map((c) => c.status)).toEqual(["done", "skipped", "skipped"]);
  });

  it("no estimate and money left over: what a case did not spend is the next one's", async () => {
    const runner = handed(() => ({ cost_usd: 0.7 }));
    const { run } = await drive(scanner(runner), { model: onEngine() });
    expect(run.state).toBe("complete");
    expect(runner.did.peakCalls).toBe(1);
    expect(runner.did.specs.map((c) => Number(c.budget_usd!.toFixed(2)))).toEqual([3, 2.3, 1.6]);
    expect(run.spent_usd).toBeCloseTo(2.1, 9);
  });

  it("eight lanes with an estimate: twice of it each while it is free, and never past the limit in sum", async () => {
    // a rate from a first scan at $0.10 a case; every file then changed
    await drive(scanner(live()), { model: onEngine({ spendLimit: "none" }) });
    const runner = handed();
    const all = { ...TREE };
    for (const p of Object.keys(all)) all[p] = text(100, "again");
    const s = rescan(runner, all);
    const { preview: p, run } = await drive(s, { model: onEngine() });
    expect(p.mode).toBe("stage1");
    expect(p.cap_usd).toBeCloseTo(1.2, 9);
    for (const c of runner.did.specs) expect(c.budget_usd).toBeLessThanOrEqual(0.2 + 1e-9);
    expect(runner.did.peakCalls).toBeGreaterThan(1);
    expect(runner.did.peakCalls).toBeLessThanOrEqual(8);
    expect(runner.did.peakUsd).toBeLessThanOrEqual(1.2 + 1e-9);
    expect(run.spent_usd).toBeLessThanOrEqual(1.2 + 1e-9);
    // each spent twice its estimate, so half of them had their turn
    expect(done(run)).toBe(6);
    expect(run.state).toBe("capped");
  });

  it("cases that cost more or less than their estimate are all read while the limit holds", async () => {
    await drive(scanner(live()), { model: onEngine({ spendLimit: "none" }) });
    const runner = handed((_budget, _spec, nth) => ({ cost_usd: nth % 2 === 0 ? 0.12 : 0.08 }));
    const all = Object.fromEntries(Object.keys(TREE).map((p) => [p, text(100, "again")]));
    const { run } = await drive(rescan(runner, all), { model: onEngine() });
    expect(run.state).toBe("complete");
    expect(done(run)).toBe(12);
    expect(runner.did.peakUsd).toBeLessThanOrEqual(1.2 + 1e-9);
    expect(run.spent_usd).toBeCloseTo(1.2, 9);
  });

  // MUTATION: `return` instead of waiting for a running case in lane() — the
  // lanes give up while the first case holds nearly all of the limit, the rest
  // is read by the two that are left, and this fails.
  it("a case too little is free for waits for a running one to give some back", async () => {
    await drive(scanner(live()), { model: onEngine({ spendLimit: "none" }) });
    // one case of a dollar, and eleven of ten cents
    const runner = handed((budget) => ({ cost_usd: budget > 1 ? 1 : 0.1 }));
    const all = Object.fromEntries(
      Object.keys(TREE).map((p) => [p, text(p.startsWith("u01/") ? 1000 : 100, "again")]),
    );
    const { run } = await drive(rescan(runner, all), { model: onEngine() });
    expect(run.cap_usd).toBeCloseTo(2.1, 9);
    expect(runner.did.specs[0]!.budget_usd).toBeCloseTo(2, 9);
    expect(run.state).toBe("complete");
    expect(runner.did.peakCalls).toBeGreaterThan(2);
    expect(runner.did.peakUsd).toBeLessThanOrEqual(2.1 + 1e-9);
    expect(run.spent_usd).toBeCloseTo(2.1, 9);
  });

  // MUTATION: count an unpriced case that was handed money at its estimate
  // (`part?.usd` dropped in finish()) — the run goes on with money that may be
  // gone, and this fails.
  it("a case that never told its cost counts as all it was handed, and is said so", async () => {
    const runner = handed(() => ({ ok: false, reason: "killed", cost_usd: null }));
    const s = scanner(runner);
    const { run } = await drive(s, { model: onEngine() });
    expect(runner.did.specs).toHaveLength(1);
    expect(run).toMatchObject({ state: "capped", spent_usd: 3, unpriced_cases: 1 });
    expect(run.cases[0]).toMatchObject({ status: "failed", cost_usd: null, handed_usd: 3 });
    expect(renderStatus(s.status(), CLI_VERBS)).toContain(
      "spent $3.00 of $3.00 (1 unpriced case(s) counted at all they were handed)",
    );
  });

  // MUTATION: hand the threat model twice its estimate, as any other case (drop
  // `job.threatModel ? null :` in drive()) — it is stopped at $0.40 of the $3.00
  // its preview named, on every retry again, and this fails.
  it("the threat model is handed all of its stop, whatever the last one cost", async () => {
    const runner = handed((_budget, _spec, nth) => ({ cost_usd: nth === 1 ? 0.2 : 1.7 }));
    const s = scanner(runner, { threat_model: "always" });
    for (const says of [
      "there is no estimate: it stops hard at $3.00.",
      "The last one cost $0.20; this one stops hard at $3.00.",
    ]) {
      const p = await s.proposeThreatModel({ model: onEngine() });
      if (!p.ok) throw new Error(p.errors.join("; "));
      expect(renderThreatModelPreview(p.preview, CLI_VERBS, p)).toContain(says);
      await s.startThreatModel({ key: p.preview.key, model: onEngine() });
      await s.idle();
      expect(s.status().run).toMatchObject({ state: "complete", cap_usd: 3 });
    }
    expect(runner.did.specs.map((c) => c.budget_usd)).toEqual([3, 3]);
    expect(s.status().run!.spent_usd).toBeCloseTo(1.7, 9);
  });

  // An engine is handed its limit before it starts, so its stop holds whether or
  // not the last one's cost was told. The words about a model without a price
  // are pi's.
  // MUTATION: drop `|| model.engine !== undefined` in renderThreatModelPreview,
  // or the engine renderPreview hands it (packages/pi-plugin/src/scan/scanrender.ts)
  // — the preview denies the stop it has, and this fails.
  it("a threat model whose cost nobody told is no price for the next one", async () => {
    const s = scanner(
      handed(() => ({ cost_usd: null })),
      { threat_model: "auto" },
    );
    const model = onEngine({ capNote: CAP_NOTE });
    const first = await s.proposeThreatModel({ model });
    if (!first.ok) throw new Error(first.errors.join("; "));
    await s.startThreatModel({ key: first.preview.key, model });
    await s.idle();
    expect(s.status().run).toMatchObject({ state: "complete", spent_usd: 3 });
    // proposed again, with the first draft moved away
    rmSync(join(home, "scan", "threat-model.draft.md"));
    rmSync(join(home, "scan", "threat-model.json"));
    const next = await s.proposeThreatModel({ model });
    if (!next.ok) throw new Error(next.errors.join("; "));
    expect(next.preview).toMatchObject({ estimate_usd: 0, cap_usd: 3 });
    const holds = `What the last one cost is not known; this one stops hard at $3.00 (${CAP_NOTE}).`;
    expect(renderThreatModelPreview(next.preview, CLI_VERBS, next)).toContain(holds);
    // and in the scan's own preview, whose first stage it is
    expect(renderPreview(await planned(s, { model }), CLI_VERBS)).toContain(holds);
    // on pi nothing sees what such a model spends: the words it always had
    const onPis = await s.proposeThreatModel({ model: onPi });
    expect(onPis.ok && renderThreatModelPreview(onPis.preview, CLI_VERBS, onPis)).toContain(
      `What the last one cost is not known (${NO_PRICE_NO_STOP}); this one stops hard at $3.00, which only a priced model can reach.`,
    );
  });

  // MUTATION: drop the `partUsedUp` arm of drive()'s last settle — the run
  // reads "partial", as if a case had simply failed, and this fails.
  it("a case that used up its part fails, is said once, and ends the run at its stop", async () => {
    await drive(scanner(live()), { model: onEngine({ spendLimit: "none" }) });
    const all = Object.fromEntries(Object.keys(TREE).map((p) => [p, text(100, "again")]));
    const runner = handed((budget, spec) =>
      spec.unit === "u05"
        ? { ok: false, reason: "it used up its part", cost_usd: budget, capped: true }
        : { cost_usd: 0.05 },
    );
    const { run } = await drive(rescan(runner, all), { model: onEngine() });
    expect(run.state).toBe("capped");
    expect(done(run)).toBe(11);
    expect(run.problems).toEqual([
      "case u05 used up its part of the dollar limit ($0.20) before it finished. " +
        "The next plan that reads it prices it at no less, and hands it more; --spend-limit none runs without a limit",
    ]);
  });

  // ---- what a case is priced at where it is handed a part -------------------------

  /** Cases that cost what they cost, whatever they are handed: one that is handed
   * less is ended there, and is paid for all the same. */
  const costing = (usd: (spec: CaseSpec) => number, output?: string) =>
    handed((budget, spec) => {
      const cost = usd(spec);
      return cost > budget + 1e-9
        ? { ok: false, reason: "it used up its part", cost_usd: budget, capped: true }
        : { cost_usd: cost, ...(output !== undefined ? { output } : {}) };
    });
  const stateOf = (run: ScanRun): string => `${run.state} ${done(run)}/${run.cases.length}`;

  // Most of what a session costs is not in the lines it reads.
  // MUTATION: leave the rate as it is measured where the limit is handed out (drop
  // `perCase` in ScanRunner.plan) — the short files are priced at half a cent to
  // three cents, each start cuts the same ones off and pays for them, and this fails.
  it("short files beside long ones are all read in one run, inside the stop it showed", async () => {
    const lines = [15, 30, 40, 60, 90, 150, 400, 900, 1500, 2000, 2500];
    const files = Object.fromEntries(
      lines.map((n, i) => [`${UNITS[i]!}/a.py`, text(n, "sized")] as const),
    );
    const cost = (spec: CaseSpec): number => 0.06 + (0.3 * lines[UNITS.indexOf(spec.unit)]!) / 1000;
    const s = rescan(costing(cost), files);
    const first = await drive(s, { model: onEngine() });
    expect([first.preview.mode, stateOf(first.run)]).toEqual(["calibration", "complete 3/3"]);

    const { preview: p, run } = await drive(s, { model: onEngine({ capNote: CAP_NOTE }) });
    expect(stateOf(run)).toBe("complete 8/8");
    expect(run.spent_usd).toBeLessThan(run.cap_usd!);
    // what it was priced at was shown, and why a short file is not priced by its lines
    expect(run.cap_usd).toBe(p.cap_usd);
    const average = first.run.spent_usd / 3;
    expect(p.cases.find((c) => c.lines === 15)!.estimate_usd).toBeCloseTo(average, 9);
    expect(renderPreview(p, CLI_VERBS)).toContain(
      `over 3 finished case(s), no case under $${average.toFixed(2)}, what one cost on average. ` +
        `The run stops hard at the estimate (${CAP_NOTE}).`,
    );
    expect((await planned(s, { model: onEngine() })).blockers[0]).toMatch(/^nothing left to read/);
  });

  /** Every unit read at `usd` a case, and then one short file changed. */
  const oneShortFile = async (usd: number, cases: CaseRunner): Promise<ScanRunner> => {
    await drive(scanner(live(() => ({ cost_usd: usd }))), {
      model: onEngine({ spendLimit: "none" }),
    });
    return rescan(cases, { ...TREE, "u05/a.py": text(30, "short") });
  };

  // MUTATION: stop such a run at its estimate (`return total` in handedStop,
  // handout.ts) — a file that costs a little more than the others did is cut off
  // on every start, and this fails.
  it("a run of one short file has room for one that costs more than the others did", async () => {
    const tenCents = costing(() => 0.1);
    const s = await oneShortFile(0.06, tenCents);
    // a run that is watched as it goes is held at the estimate it always was
    const watched = rescan(live(), { ...TREE, "u05/a.py": text(30, "short") });
    const pis = await planned(watched, { model: onEngine() });
    expect(pis.estimate_usd).toBeCloseTo(0.018, 9);
    expect(pis.cap_usd).toBe(pis.estimate_usd);
    const { preview: p, run } = await drive(s, { model: onEngine() });
    expect(p.estimate_usd).toBeCloseTo(0.06, 9);
    expect(p.cap_usd).toBeCloseTo(0.12, 9);
    expect(renderPreview(p, CLI_VERBS)).toMatch(
      /^Estimate \$0\.06 .* The run stops hard at \$0\.12\.$/m,
    );
    expect(stateOf(run)).toBe("complete 1/1");
  });

  // MUTATION: drop `c.cut_usd = …` from runCase's finish — every start prices it as
  // the last one did and ends it at the same place, and this fails.
  it("a case that was cut off is handed more on each start, until it is read", async () => {
    const dear = costing(() => 0.35);
    const s = await oneShortFile(0.05, dear);
    const stops: string[] = [];
    const ends: string[] = [];
    for (let i = 0; i < 3; i++) {
      const { preview: p, run } = await drive(s, { model: onEngine() });
      stops.push(p.cap_usd!.toFixed(2));
      ends.push(stateOf(run));
    }
    expect(stops).toEqual(["0.10", "0.20", "0.40"]);
    expect(ends).toEqual(["capped 0/1", "capped 0/1", "complete 1/1"]);
  });

  // A stage 2 run, a threat model or a scan of another folder is the last run then.
  // MUTATION: drop `cut_off_before` from ScanRunner.launch — every start hands the
  // case the same ten cents, and this fails.
  it("what a case had spent is not forgotten over a run that did not read it", async () => {
    const s = await oneShortFile(
      0.05,
      costing((spec) => (spec.agent.startsWith("pass-security") ? 0.04 : 0.35)),
    );
    const model = onEngine();
    const stops: string[] = [];
    const ends: string[] = [];
    for (const u of ["u01", "u02", "u03"]) {
      const { preview: p, run } = await drive(s, { model });
      stops.push(p.cap_usd!.toFixed(2));
      ends.push(stateOf(run));
      const rows = [{ lens: "pass-security", files: [`${u}/a.py`], reason: "who may call it" }];
      const st2 = await s.proposeStage2({ rows, model });
      if (!st2.ok) throw new Error(st2.errors.join("; "));
      const r = await s.startStage2({ key: st2.proposal.key, model });
      if (!r.ok) throw new Error(r.errors.join("; "));
      await s.idle();
      expect(stateOf(s.status().run!)).toBe("complete 1/1");
    }
    expect(stops).toEqual(["0.10", "0.20", "0.40"]);
    expect(ends).toEqual(["capped 0/1", "capped 0/1", "complete 1/1"]);
    // and once it was read, what it had spent is no price any more
    expect("cut_off_before" in s.status().run!).toBe(false);
  });

  // The first range is handed a whole part, the next what is left of the limit.
  // MUTATION: keep the last figure of a file, not the largest (`cut.set(key, f)`
  // whatever is there, in cutOffFiles, handout.ts) — every range is priced at the
  // smaller one again, all starts have one plan key and read nothing, and this fails.
  it("a long file is read to its end where each of its line ranges costs far more than average", async () => {
    await drive(scanner(live()), { model: onEngine({ spendLimit: "none" }) });
    const long = { ...TREE, "u05/a.py": text(280, "long") };
    const s = rescan(
      costing(() => 0.25, "NONE\n\nSUGGEST NONE"),
      long,
      { case_max_lines: 100 },
    );
    const ends: string[] = [];
    for (let i = 0; i < 3; i++) {
      const { preview: p, run } = await drive(s, { model: onEngine() });
      ends.push(`${p.cases.length} of ${p.cap_usd!.toFixed(2)}: ${stateOf(run)}`);
    }
    // the third range was never cut off itself: the others say what it costs
    expect(ends).toEqual([
      "3 of 0.30: capped 0/3",
      "3 of 0.60: capped 2/3",
      "1 of 0.40: complete 1/1",
    ]);
  });

  // MUTATION: drop `&& free > had + EPS` from handOut in drive() — the second file is
  // handed the ten cents it had used up before, once more for nothing, and this fails.
  it("a case that was cut off is never started on as little again", async () => {
    await drive(scanner(live()), { model: onEngine({ spendLimit: "none" }) });
    const cost: Record<string, number> = { u01: 0.3, u02: 0.15, u03: 0.1 };
    const runner = costing((spec) => cost[spec.unit]!);
    const files = Object.fromEntries(
      Object.keys(cost).map((u) => [`${u}/a.py`, text(100, "again")]),
    );
    const s = rescan(runner, files, { concurrency: 1 });
    const ends: string[] = [];
    for (let i = 0; i < 4; i++) ends.push(stateOf((await drive(s, { model: onEngine() })).run));
    expect(ends).toEqual(["capped 0/3", "capped 1/3", "capped 1/2", "complete 1/1"]);
    const [little, more] = runner.did.specs.filter((c) => c.unit === "u02");
    expect(little!.budget_usd).toBeCloseTo(0.1, 9);
    expect(more!.budget_usd).toBeGreaterThan(0.2 - 1e-9);
  });

  // MUTATION: drop one of the settings from pricedAt or from keyOf (handout.ts) — a
  // light model's scan is priced at what a deep one spent, and this fails.
  it("what a case had spent prices that file at those settings alone, until it is read", () => {
    const ran = (cases: Json[], over: Json = {}, before?: CutOffFile[]): ScanRun =>
      ({
        settings: { tier: "standard", validator: true, model: "acme-cli/model-a", ...over },
        cases,
        ...(before !== undefined ? { cut_off_before: before } : {}),
      }) as unknown as ScanRun;
    const cut = cutOffFiles(
      ran([
        { files: ["a.py"], status: "failed", cut_usd: 2 },
        { files: ["b.py"], status: "failed" },
      ]),
    );
    const at = { model: "acme-cli/model-a", validator: true, depth: "standard" as const };
    const short = {
      lines: 100,
      rate: { usd_per_kline: 1, cases: 1, lines: 100, cost_usd: 0.1 },
      lens: "pass-scan",
      tier: "standard",
      files: [{ path: "b.py" }, { path: "a.py" }],
    };
    const price = handedPrice(hadSpent(cut, at));
    expect(price(short)).toBe(2);
    expect(handedPrice(hadSpent(cutOffFiles(null), at))(short)).toBe(0.1);
    for (const other of [{ model: null }, { validator: false }, { depth: "deep" as const }])
      expect(handedPrice(hadSpent(cut, { ...at, ...other }))(short), JSON.stringify(other)).toBe(
        0.1,
      );
    for (const other of [
      { files: [{ path: "b.py" }] },
      { lens: "pass-security" },
      { tier: "deep" },
    ])
      expect(price({ ...short, ...other }), JSON.stringify(other)).toBe(0.1);

    // it stays while a case over the file is not done, and over runs at other settings
    const read = { files: ["a.py"], status: "done" };
    for (const next of [
      ran([], {}, cut),
      ran([{ ...read, status: "skipped" }], {}, cut),
      ran([{ ...read, status: "failed", cut_usd: 1 }], {}, cut),
      ran([read, { ...read, status: "skipped" }], {}, cut),
      ran([read], { model: "acme-cli/model-b" }, cut),
      ran([read], { validator: false }, cut),
      ran([read], { depth: "deep" }, cut),
      ran([{ ...read, lens: "pass-security", tier: "standard" }], {}, cut),
    ])
      expect(cutOffFiles(next), JSON.stringify(next)).toEqual(cut);
    expect(cutOffFiles(ran([read], {}, cut))).toEqual([]);
  });

  // MUTATION: start a case on what is free while others run (drop `running === 0 &&`
  // from handOut's estimate half in drive()) — the last ones get half a part, are
  // cut off there and thrown away, and this fails.
  it("no case is started on less than its part while another may give some back", async () => {
    await drive(scanner(live()), { model: onEngine({ spendLimit: "none" }) });
    const some = Object.fromEntries(
      UNITS.slice(0, 5).map((u) => [`${u}/a.py`, text(100, "again")]),
    );
    const runner = costing(() => 0.12);
    const { run } = await drive(rescan(runner, some), { model: onEngine() });
    expect(run.cap_usd).toBeCloseTo(0.5, 9);
    expect(run.cases.map((c) => c.status)).toEqual(["done", "done", "done", "done", "skipped"]);
    expect(runner.did.peakCalls).toBe(2);
    expect(run.problems).toEqual([]);
  });

  // An engine starts nothing on less than a cent.
  // MUTATION: drop `Math.max(average, LEAST_USD)` in perCase (handout.ts) — a run of
  // one such case is handed too little to start on, for ever, and this fails.
  it("cases that cost less than a cent are priced at one", async () => {
    const runner = costing(() => 0.004);
    const { preview: p, run } = await drive(await oneShortFile(0.003, runner), {
      model: onEngine(),
    });
    expect([p.estimate_usd, p.cap_usd]).toEqual([0.01, 0.02]);
    expect(runner.did.specs[0]!.budget_usd).toBeGreaterThanOrEqual(0.01);
    expect(stateOf(run)).toBe("complete 1/1");
  });

  // MUTATION: leave stage 2's stop at its total (`handedStop` in planStage2, or in
  // startStage2Planned) — the row that costs more than it was priced at is cut off
  // on every start, and this fails.
  it("stage 2 leaves the same room, and says the price beside the stop", async () => {
    await drive(scanner(live()), { model: onEngine({ spendLimit: "none" }) });
    const runner = costing(() => 0.7);
    const s = scanner(runner);
    const rowOf = (u: string) => ({
      lens: "pass-security",
      files: [`${u}/a.py`],
      reason: "who may call it",
    });
    const model = onEngine({ capNote: CAP_NOTE });
    const one = await s.proposeStage2({ rows: [rowOf("u01")], model });
    if (!one.ok) throw new Error(one.errors.join("; "));
    expect(one.proposal.cap_usd).toBeCloseTo(0.8, 9);
    const words = renderProposal(one.proposal, CLI_VERBS, one);
    expect(words).toContain(`estimate $0.40 (the run stops hard at $0.80: ${CAP_NOTE});`);
    expect(words).toContain("No case is priced under what one of its kind cost on average.");
    expect(words).toMatch(/only runnable rows\.$/);
    expect(proposalDetails(one.proposal)).toMatchObject({ estimate_usd: 0.4 });
    // a budget the person named is not passed for it
    const held = await s.proposeStage2({ rows: [rowOf("u01")], budget_usd: 0.5, model });
    expect(held.ok && held.proposal.cap_usd).toBeCloseTo(0.5, 9);

    // some rows of a longer plan: never more than the stop that was shown for all
    const all = await s.proposeStage2({ rows: ["u01", "u02", "u03"].map(rowOf), model });
    if (!all.ok) throw new Error(all.errors.join("; "));
    expect(all.proposal.cap_usd).toBeCloseTo(1.2, 9);
    const r = await s.startStage2({ key: all.proposal.key, rows: ["row-2"], model });
    if (!r.ok) throw new Error(r.errors.join("; "));
    await s.idle();
    const run = s.status().run!;
    expect(run.cap_usd).toBeCloseTo(0.8, 9);
    expect(run.estimate_usd).toBeCloseTo(0.4, 9);
    expect(stateOf(run)).toBe("complete 1/1");

    // the TUI knows what some rows are expected to cost, and not where they stop
    expect(clickStartStage2(home, all.proposal.key, undefined, ["row-2"]).line).toContain(
      "1 row(s), about $0.40, hard stop $1.20 at most;",
    );
    expect(clickStartStage2(home, all.proposal.key).line).toContain("3 row(s), hard stop $1.20;");
  });

  // MUTATION: drop `p.proposal.budget_usd ?? undefined` from handedStop in
  // startStage2Planned — a start of some rows stops at $0.80, past what the person
  // named. Or the `cut_off_usd` half of planStage2's fit (stage2.ts) — the row is
  // offered again, and cut off for $0.50 on every start. Or take what it had spent for
  // its part where the engine ended it a little before (`cost ?? part.usd` for
  // `cut_usd` in runCase's finish) — the same. This fails each way.
  it("a budget holds a start of some rows, and a row that used it all up is not offered again", async () => {
    await drive(scanner(live()), { model: onEngine({ spendLimit: "none" }) });
    const s = scanner(
      handed((budget) =>
        budget < 0.7
          ? { ok: false, reason: "it used up its part", cost_usd: budget - 0.004, capped: true }
          : { cost_usd: 0.7 },
      ),
    );
    const model = onEngine();
    const row = { lens: "pass-security", files: ["u01/a.py"], reason: "who may call it" };
    const propose = async (budget_usd?: number) => {
      const p = await s.proposeStage2({
        rows: [row],
        ...(budget_usd !== undefined ? { budget_usd } : {}),
        model,
      });
      if (!p.ok) throw new Error(p.errors.join("; "));
      return p;
    };
    const first = await propose(0.5);
    const r = await s.startStage2({ key: first.proposal.key, rows: ["row-1"], model });
    if (!r.ok) throw new Error(r.errors.join("; "));
    await s.idle();
    const run = s.status().run!;
    expect(run.cap_usd).toBe(0.5);
    expect(stateOf(run)).toBe("capped 0/1");
    expect(run.problems).toEqual([
      "case row-1 used up its part of the dollar limit ($0.50) before it finished. " +
        "The budget of $0.50 hands it no more: propose it again with a larger budget, or with none",
    ]);

    const again = await propose(0.5);
    expect(again.proposal).toMatchObject({ runnable: 0, rows: [{ status: "over-budget" }] });
    expect(renderProposal(again.proposal, CLI_VERBS, again)).toContain(
      "OVER BUDGET (it used up $0.50 before it finished, left out)",
    );
    // A file read in ranges is priced as the sum of them, and only one was cut off.
    // MUTATION: print `estimate_usd` there (scanrender.ts).
    const ranges = again.proposal.rows.map((r) => ({ ...r, estimate_usd: 1.5 }));
    expect(renderProposal({ ...again.proposal, rows: ranges }, CLI_VERBS, again)).toContain(
      "(it used up $0.50 before it finished, left out)",
    );
    // with a larger one it is, or with none
    expect((await propose(0.6)).proposal).toMatchObject({ runnable: 1, cap_usd: 0.6 });
    const free = await propose();
    expect(free.proposal).toMatchObject({ runnable: 1, cap_usd: 1 });
    await s.startStage2({ key: free.proposal.key, model });
    await s.idle();
    expect(stateOf(s.status().run!)).toBe("complete 1/1");
  });

  // MUTATION: hand a case without an estimate whatever is left (`free > EPS` in
  // handOut in drive()) — the other two are started on half a cent, refused, and said
  // to have used it up, and this fails.
  it("a calibration run with less than a cent left starts nothing more", async () => {
    const runner = handed((budget) =>
      budget < 0.01
        ? { ok: false, reason: "refused", cost_usd: 0, capped: true }
        : { cost_usd: 2.995 },
    );
    const { run } = await drive(scanner(runner), { model: onEngine() });
    expect(run.state).toBe("capped");
    expect(run.cases.map((c) => c.status)).toEqual(["done", "skipped", "skipped"]);
    expect(run.problems).toEqual([]);
  });

  // MUTATION: give the cost that was read whether or not anything was heard
  // (`cost_usd` alone in sdkCaseRunner's capped answer) — a case nothing ran for
  // counts as one nobody told the cost of, and this fails.
  it("a case that was refused its money before it started cost nothing", async () => {
    const agentsDir = join(home, "agents");
    mkdirSync(agentsDir);
    writeFileSync(
      join(agentsDir, "pass-scan--light.md"),
      "---\nname: pass-scan--light\ntools: read\n---\nRead.\n",
    );
    const ended = async (heard: readonly unknown[]): Promise<CaseOutcome> => {
      const session = {
        subscribe: (hear: (event: unknown) => void) => {
          for (const event of heard) hear(event);
          return () => {};
        },
        prompt: async () => ({ code: null, timedOut: false, streamError: null, capped: true }),
        abort: async () => {},
        dispose: async () => {},
      };
      return sdkCaseRunner({
        agentsDir,
        cwd: home,
        env: {},
        home,
        caseCap: true,
        guard: () => {},
        runtime: () => ({ create: async () => session }) as unknown as Runtime,
      }).run(
        {
          id: "r/u01",
          unit: "u01",
          agent: "pass-scan--light",
          files: [],
          prompt: "x",
          budget_usd: 0.008,
        },
        new AbortController().signal,
      );
    };
    expect(await ended([])).toMatchObject({ ok: false, capped: true, cost_usd: 0 });
    // The stream's header comes before the turn is asked for.
    expect(await ended([{ type: "session", id: "s1" }])).toMatchObject({ cost_usd: 0 });
    const untold = { role: "assistant", content: [], usage: { cost: { total: null } } };
    expect(await ended([{ type: "message_end", message: untold }])).toMatchObject({
      capped: true,
      cost_usd: null,
    });
  });

  // MUTATION: hand the validator the case's whole part again (`left` in
  // runCase) — a case can spend twice what it was handed, and this fails.
  it("the validator gets what the case has left, and a case with nothing left is read again", async () => {
    const runner = handed((budget, spec) => ({
      cost_usd: spec.agent.startsWith("pass-validate") ? 0.4 : budget > 2.5 ? 1 : budget,
    }));
    const { run } = await drive(scanner(runner, { validator: true }), { model: onEngine() });
    const budgets = runner.did.specs.map(
      (c) => `${c.agent.split("--")[0]} ${c.budget_usd!.toFixed(2)}`,
    );
    // the first case: 3 for the lens, 2 left for its skeptic; the second is
    // handed the 1.60 nobody spent, and its lens spends them all
    expect(budgets).toEqual(["pass-scan 3.00", "pass-validate 2.00", "pass-scan 1.60"]);
    expect(run.cases.map((c) => c.status)).toEqual(["done", "failed", "skipped"]);
    expect(run.cases[1]!.error).toBe(
      "its part of the dollar limit ($1.60) was used up before its validator ran",
    );
    expect(run.state).toBe("capped");
    expect(run.spent_usd).toBeCloseTo(3, 9);
  });

  // A model without a price, as behind a gateway: the engine tells what it read and
  // never what that cost.
  // MUTATION: take the cost nobody told for a part that was used up (drop the
  // `cost === null` arm before runCase's validator) — what was read and found is
  // thrown away, every start pays for the same case again, and this fails.
  it("a reading whose cost nobody told is kept, and the next preview says what to do", async () => {
    const runner = handed(() => ({ cost_usd: null }));
    const s = scanner(runner, { validator: true });
    const { run } = await drive(s, { model: onEngine() });
    expect(run).toMatchObject({ state: "capped", spent_usd: 3, unpriced_cases: 1 });
    expect(run.cases[0]).toMatchObject({ status: "done", findings: 1, doubted: 0, cost_usd: null });
    expect(runner.did.specs.map((c) => c.agent.split("--")[0])).toEqual(["pass-scan"]);
    expect(run.problems).toEqual([
      `case ${run.cases[0]!.id}: nobody told what its lens cost, so all of its part of the dollar limit ($3.00) counts as spent and no validator ran — ` +
        "its findings are kept unvalidated; --spend-limit none runs without a limit",
    ]);
    const found = new FindingsStore(stateHomeFs(home)).list();
    expect(found.findings).toHaveLength(1);
    expect(found.findings[0]!.validity ?? null).toBeNull();
    const next = await planned(s, { model: onEngine() });
    expect(next.blockers).toHaveLength(1);
    expect(next.blockers[0]).toMatch(/priced none of them .* --spend-limit none\)$/);
  });

  // One reply can cost more than was left of a part: the overshoot counts, and
  // nothing starts on money that is gone.
  it("a case that passed its part by its last reply takes it from the others", async () => {
    const runner = handed((budget) => ({ cost_usd: budget + 0.25 }));
    const { run } = await drive(scanner(runner), { model: onEngine() });
    expect(run.spent_usd).toBeCloseTo(3.25, 9);
    expect(runner.did.specs).toHaveLength(1);
    expect(run.state).toBe("capped");
  });

  it("a runner that is watched live is told no budget, and one that holds its cap none without a limit", async () => {
    const watched = live();
    await drive(scanner(watched), { model: onPi });
    expect(watched.specs.length).toBeGreaterThan(0);
    expect(watched.specs.every((c) => !("budget_usd" in c))).toBe(true);
    rmSync(home, { recursive: true, force: true });
    const free = live();
    const { run } = await drive(scanner({ holdsCap: true, run: free.run }), {
      model: onEngine({ spendLimit: "none" }),
    });
    expect(done(run)).toBe(12);
    expect(free.specs.every((c) => !("budget_usd" in c))).toBe(true);
  });

  /** A scanner over a tree whose every file is `files`, so all of it is read. */
  function rescan(
    cases: CaseRunner,
    files: Record<string, string>,
    scan: Partial<ScanConfig> = {},
  ): ScanRunner {
    const s = scanner(cases, scan);
    const at = Object.entries(files).map(([path, t]) => ({ path, blob: blob(t) }));
    // the runner reads its source port on every plan
    const source = (s as unknown as { ports: { source: Record<string, unknown> } }).ports.source;
    source["open"] = (sha: string) => ({
      ok: true,
      tree: {
        sha,
        root: "/tree",
        files: at,
        read: (p: string) => files[p] ?? null,
        lines: (p: string) => (files[p] === undefined ? null : files[p]!.split("\n").length - 1),
      },
    });
    return s;
  }

  // ---- the keys that must not move -----------------------------------------------

  // Recorded over this very fixture before a scan could go without a limit.
  // MUTATION: add `spend_limit` to a plan key, or write a numeric cap in another
  // unit (scanrun.ts `capKey`) — every key a person was shown is stale, and this
  // fails.
  it("the numeric plan keys are what they were: calibration, stage 0, stage 1, delta, stage 2", async () => {
    const keys: Record<string, string> = {};
    const s = scanner(live());
    keys["calibration"] = (await planned(s)).key;
    keys["calibration on a route"] = (await planned(s, { model: onPi })).key;
    const tm = await scanner(live(), { threat_model: "auto" }).proposeThreatModel({ model: onPi });
    keys["threat model"] = tm.ok ? tm.preview.key : "";
    await drive(s, { model: onPi });
    const full = await planned(s, { model: onPi });
    keys["stage 1"] = full.key;
    await drive(s, { model: onPi });
    keys["delta"] = (await planned(s, { model: onPi, delta: true, sha: SHA2 })).key;
    const st2 = await s.proposeStage2({
      rows: [{ lens: "pass-security", files: ["u01/a.py"], reason: "who may call it" }],
      model: onPi,
    });
    keys["stage 2"] = st2.ok ? st2.proposal.key : "";
    expect(keys).toEqual({
      calibration: "b770f771c6944109",
      "calibration on a route": "e9fd504b901e27e1",
      "threat model": "989265aa0ecd2ea9",
      "stage 1": "fd3178a21a2ff713",
      delta: "5b81ce599dac554a",
      "stage 2": "4afabbb6ecbd38fd",
    });
  });

  // ---- the verbs' JSON --------------------------------------------------------------

  /** Run one verb as a caller on `contract` reads it. */
  async function verb(
    s: ScanRunner,
    args: string[],
    model: ScanRouted,
    more: Partial<ScanVerbDeps> = {},
    json = true,
  ): Promise<{ code: number; out: string; data: Json }> {
    const out: string[] = [];
    const code = await runScanVerb(args, json, {
      scan: s,
      findings: new FindingsStore(stateHomeFs(home)),
      settingsOf: () => null,
      triage: null,
      afterMatch: null,
      home,
      driverLog: join(home, "driver.log"),
      out: (l) => out.push(l),
      detach: async () => ({ ok: false, errors: ["no detached driver in this test"] }),
      sleep: async () => {},
      now: () => clock,
      route: async () => model,
      ...more,
    });
    const text = out.join("\n");
    return { code, out: text, data: json ? (JSON.parse(text) as Json) : {} };
  }

  it("contract 3 reads scan version 2: a null cap in a preview, a start, a status and stage 0", async () => {
    const s = scanner(live(), { threat_model: "off" });
    const flags = ["--engine", "acme", "--spend-limit", "none"];
    const on = onEngine({ spendLimit: "none" });
    const more = { contract: 3, startFlags: flags };
    const p = await verb(s, ["preview"], on, more);
    expect(p.code, p.out).toBe(0);
    expect(p.data["schema_version"]).toBe(2);
    expect(validate(SCAN_V2, p.data)).toEqual([]);
    const plan = p.data["preview"] as Json;
    expect(plan).toMatchObject({
      cap_usd: null,
      estimate_usd: null,
      spend_limit: "none",
      engine: ENGINE,
      model: { credential: { subscription: true } },
    });
    // what starts it repeats what it was made under
    expect(p.data["start"]).toEqual(["--key", plan["key"], "--sha", SHA1, ...flags]);
    const human = await verb(s, ["preview", "--model", "acme-cli/model-a"], on, more, false);
    expect(human.out).toContain(
      `To run it: qcr scan start --key ${String(plan["key"])} --sha ${SHA1} --model acme-cli/model-a ${flags.join(" ")} — only after`,
    );

    const tm = await verb(s, ["threat-model", "propose"], on, more);
    expect(validate(SCAN_V2, tm.data)).toEqual([]);
    expect(tm.data["preview"]).toMatchObject({
      cap_usd: null,
      spend_limit: "none",
      engine: ENGINE,
    });
    // the schema before had no way to say it
    expect(validate(SCAN_V1, { ...tm.data, schema_version: 1 })).not.toEqual([]);

    const run = await verb(s, ["start", "--key", String(plan["key"]), "--foreground"], on, more);
    expect(run.code, run.out).toBe(0);
    expect(validate(SCAN_V2, run.data)).toEqual([]);
    const status = await verb(s, ["status"], on, more);
    expect(status.data["run"]).toMatchObject({ cap_usd: null, spent_usd: expect.any(Number) });

    // a detached start answers with the run its driver started
    const detached = await verb(s, ["start", "--key", "k"], on, {
      ...more,
      detach: async () => ({ ok: true, run: s.status().run!, log: "/tmp/x.log" }),
    });
    expect(detached.data["run"]).toMatchObject({ cap_usd: null, cases: 12 });
    expect(validate(SCAN_V2, detached.data)).toEqual([]);

    // stage 2: the total beside the null stop
    const rows = join(home, "rows.json");
    writeFileSync(
      rows,
      JSON.stringify([{ lens: "pass-security", files: ["u01/a.py"], reason: "auth" }]),
    );
    const st2 = await verb(s, ["stage2", "propose", "--rows", rows], on, more);
    const proposal = st2.data["proposal"] as Json;
    expect(proposal["cap_usd"]).toBeNull();
    expect(proposal["estimate_usd"]).toBeGreaterThan(0);
    const words = await verb(s, ["stage2", "propose", "--rows", rows], on, more, false);
    expect(words.out).toContain(
      `qcr scan stage2 start --key ${String(proposal["key"])} ${flags.join(" ")} — only after`,
    );
  });

  // MUTATION: pass the stored summaries through in statusJson (scanverbs.ts) —
  // the run that said "not known" says a sum that is too low as soon as another
  // has run, and this fails.
  it("a run whose cost nobody told has no spend in the JSON, never a zero", async () => {
    let n = 0;
    const s = scanner(live(() => ({ cost_usd: ++n === 1 ? 0.1 : null })));
    await drive(s, { model: unlimited });
    const r = await verb(s, ["status"], unlimited);
    expect(r.data["run"]).toMatchObject({ spent_usd: null, unpriced_cases: 11, cap_usd: null });
    expect(validate(SCAN_V2, r.data)).toEqual([]);
    // nor once a later run has taken its place
    const next = scanner(live(), {}, { head: SHA2 });
    await drive(next, { model: unlimited, delta: true });
    const later = await verb(next, ["status"], unlimited);
    expect(validate(SCAN_V2, later.data)).toEqual([]);
    expect(later.data["run"]).toMatchObject({ mode: "delta", spent_usd: 0.2 });
    expect(later.data["history"]).toMatchObject([
      { mode: "stage1", spent_usd: null, cost_unknown: true, spend_limit: "none" },
    ]);
  });

  // MUTATION: count a cost of null as 0 in the ledger's line and say nothing (drop
  // `unpriced_cases` from ScanRunner.status) — "$0.00 recorded" stands under a run
  // that "spent unknown", and this fails.
  it("the ledger says which costs its sum leaves out, and a zero is never one of them", async () => {
    let told = 1;
    const cases = live(() => ({ cost_usd: told-- > 0 ? 0.1 : null }));
    const ledgerOf = async (s: ScanRunner, contract?: number): Promise<unknown> => {
      const r = await verb(s, ["status"], unlimited, contract === undefined ? {} : { contract });
      expect(validate(contract === undefined ? SCAN_V2 : SCAN_V1, r.data)).toEqual([]);
      return r.data["ledger"];
    };
    const s = scanner(cases);
    await drive(s, { model: unlimited });
    expect(renderStatus(s.status(), CLI_VERBS)).toContain(
      "Ledger: 12 file(s) read by stage 1, $0.10 + 11 cases unknown recorded.",
    );
    const read = { files: 12, deep_files: 0 };
    expect(await ledgerOf(s)).toEqual({ ...read, cost_usd: 0.1, unpriced_cases: 11 });
    // the version before promised its reader the sum, and no more
    expect(await ledgerOf(s, 2)).toEqual({ ...read, cost_usd: 0.1 });

    rmSync(home, { recursive: true, force: true });
    await drive(s, { model: unlimited });
    expect(renderStatus(s.status(), CLI_VERBS)).toContain("stage 1, unknown (12 cases) recorded.");
    expect(await ledgerOf(s)).toEqual({ ...read, cost_usd: null, unpriced_cases: 12 });
    expect(await ledgerOf(s, 1)).toEqual({ ...read, cost_usd: 0 });

    // a ledger whose every cost was told reads as it always did
    rmSync(home, { recursive: true, force: true });
    told = 12;
    await drive(s, { model: unlimited });
    expect(renderStatus(s.status(), CLI_VERBS)).toContain("stage 1, $1.20 recorded.");
    expect(Object.keys((await ledgerOf(s)) as Json)).toEqual(["files", "deep_files", "cost_usd"]);
    // by case: one leaves a row for each of its files
    const row = { run: "r", case: "u01", cost_usd: null } as LedgerEntry;
    expect(untoldInLedger([row, { ...row, path: "b" }, { ...row, cost_usd: 0 }])).toBe(1);
  });

  // The sum of a run that was handed its limit is not too low: it holds all such
  // a case may have spent. It stays, with the mark that says what it is.
  it("an earlier run keeps its sum where there was a limit, or where every cost was told", async () => {
    await drive(scanner(handed(() => ({ cost_usd: null }))), { model: onEngine() });
    await drive(scanner(live()), { model: unlimited });
    const all = Object.fromEntries(Object.keys(TREE).map((p) => [p, text(100, "again")]));
    const s = rescan(live(), all);
    await drive(s, { model: unlimited });
    const r = await verb(s, ["status"], unlimited);
    expect(validate(SCAN_V2, r.data)).toEqual([]);
    const [told, held] = r.data["history"] as Json[];
    expect(held).toMatchObject({ mode: "calibration", spent_usd: 3, cost_unknown: true });
    expect("spend_limit" in held!).toBe(false);
    expect(told).toMatchObject({ mode: "stage1", spend_limit: "none" });
    expect(told!["spent_usd"]).toBeCloseTo(1.1, 9);
    expect("cost_unknown" in told!).toBe(false);
  });

  // MUTATION: drop the engineContractRefusal check from the scan verbs'
  // `routed` (scanverbs.ts) — contract 2 is handed a null where version 1
  // promises a number, and this fails. So it does without the check before a
  // detached start: the driver runs, and spends, before anyone objects. Ask that
  // check of the route again: a start loads pi and reads a login it has no use for.
  it("contracts 1 and 2 still read version 1, and are refused in words what it cannot state", async () => {
    const s = scanner(live());
    for (const contract of [1, 2]) {
      const held = await verb(s, ["preview"], onPi, { contract });
      expect(held.data["schema_version"]).toBe(1);
      expect(validate(SCAN_V1, held.data)).toEqual([]);
      for (const args of [
        ["preview"],
        ["threat-model", "propose"],
        ["stage2", "propose"],
        ["start", "--key", "k", "--foreground"],
      ]) {
        const r = await verb(s, args, unlimited, { contract });
        expect(r.code, args.join(" ")).toBe(1);
        expect(r.data).toEqual({
          schema_version: 1,
          ok: false,
          errors: [engineContractRefusal(contract, "scan", { noLimit: true })],
        });
      }
    }
    // a key shown elsewhere is refused as well before a detached driver starts it
    let detached = 0;
    const detach: ScanVerbDeps["detach"] = async () => {
      detached++;
      return { ok: true, run: s.status().run!, log: "/tmp/x.log" };
    };
    for (const contract of [1, 2])
      for (const args of [
        ["start", "--key", "k"],
        ["threat-model", "start", "--key", "k"],
        ["stage2", "start", "--key", "k"],
      ]) {
        const route = async (): Promise<ScanRouted> => {
          throw new Error("a detached start resolves no route here");
        };
        const r = await verb(s, args, unlimited, { contract, detach, route, noLimit: () => true });
        expect(r.code, args.join(" ")).toBe(1);
        expect(r.data["errors"]).toEqual([
          engineContractRefusal(contract, "scan", { noLimit: true }),
        ]);
      }
    expect(detached).toBe(0);
    expect(s.status().run).toBeNull();
    // the reading verbs answer on any contract, about any run
    await drive(s, { model: unlimited });
    const status = await verb(s, ["status"], unlimited, { contract: 2 });
    expect(status.code).toBe(0);
    expect(validate(SCAN_V1, status.data)).toEqual([]);
    // the setting changed after it was read here: the driver started a run with
    // no limit, and the answer says what it is
    const run = s.status().run!;
    const r = await verb(s, ["start", "--key", "k"], onPi, { contract: 2, detach });
    expect(detached).toBe(1);
    expect(r.code).toBe(1);
    expect((r.data["errors"] as string[])[0]).toBe(
      `scan ${run.id} started and is running, with no dollar limit: contract 2 cannot say so. ` +
        "qcr scan stop stops it. Update the QuickReview skills (qcr plugin update)",
    );
  });

  it("the usage names both flags", () => {
    expect(SCAN_USAGE).toContain("--sandbox host|docker over [scan] sandbox");
    expect(SCAN_USAGE).toContain("--engine NAME");
    expect(SCAN_USAGE).toContain("--spend-limit on|none over [engine] spend_limit");
  });

  it("the words for no limit and for no price stay apart", () => {
    expect(NO_DOLLAR_LIMIT).not.toBe(NO_PRICE_NO_STOP);
  });
});
