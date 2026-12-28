// /qcr-scan: the whole-repo scan, run by the plugin's own scan engine
// (src/scan/) in this pi process. No `qcr` CLI is involved: the plugin never
// runs it. The scan reads the repo pi stands in, its cases SDK sessions of this
// pi behind the bash guard (scancases.ts). Its state (the unit cut, the
// ledger, the findings) is this repo's own, under the qcr state home; the
// config is the person's qcr config when there is one, else the shipped
// defaults, and it is only read.
//
// /qcr-scan with no subcommand is the guided run: price it, ask, then start
// it in the background. The command returns once the run has started; the
// status line shows its progress, and the new findings arrive as a message
// when it ends. One scan runs per session; `/qcr-scan stop` (or the session
// ending) stops it, and the ledger keeps what finished. A repo scanned for the
// first time gets a unit cut proposed from its layout and saved, once the
// person agrees. `--preview` prices the run and starts nothing. `--path DIR`
// scans one folder of the repo (scan/scan.ts `scanPath`).
//
// A scan has one model: the route this pi resolves over its own registry
// (login.ts), with `--model` (else the config's `[models] model`) as its pin.
// It is resolved for every plan, which shows it and keys on it, and again
// for every start, which borrows the login for it and hands each case's host
// that one route (scancases.ts). `--model` is the whole scan's model: under
// it no tier and no lens keeps a model of its own. Two providers that tie
// are asked about once, when a plan is made for a person.
//
// A run stops hard at the price it showed, unless the person's own config says
// `[engine] spend_limit = "none"`: every plan and start then says so.
//
// `/qcr-scan <subcommand> …` is the scan's verb of that name, the same one
// `qcr scan <subcommand>` runs (scan/scanverbs.ts), answered here. A start
// runs in the background in this pi, like the guided one. What is the app's
// stays the app's: the scan sandbox (`login`, `doctor`, `rebuild`) and the
// triage (`dismiss`, which writes reviewer memory) are `qcr scan`'s.
//
// The guided run, waited for, is also the app's /selfimprove's first half
// (the app's src/selfimprove.ts): the scan, then the findings to the
// person's agent.
import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { assetRoot } from "../assetroot.js";
import {
  homeProfileLookup,
  loadOneShotConfig,
  namedStateHome,
  repoScanHome,
  stateHome,
} from "../homes.js";
import { refusalText, type ModelChoice, type RouteInput } from "../modelroute.js";
import { NO_DOLLAR_LIMIT, NO_PRICE_NO_STOP, scanSpentWords } from "../pricing.js";
import { isPinned, splitModelSpec, stripPins, tierSpec, type CoreConfig } from "../reviewconfig.js";
import { PASS_TIER_ORDER, type PassTier } from "../types.js";
import { scanConfigOf } from "../scan/scanagents.js";
import { assembleScan, type AssembledScan } from "../scan/scanassemble.js";
import { checkoutReader, stateHomeFs } from "../scan/scanfs.js";
import type { CaseRunner, Refusal } from "../scan/scanports.js";
import {
  listFindings,
  onlyRunnable,
  renderStatus,
  unpricedEstimate,
  type ScanVerbs,
} from "../scan/scanrender.js";
import { scanPath, underPath } from "../scan/scan.js";
import type {
  ScanModelView,
  ScanPreview,
  ScanRouted,
  ScanRun,
  ScanStatus,
  ThreatModelPreview,
} from "../scan/scanrun.js";
import {
  findingJson,
  parseScanArgs,
  runScanVerb,
  type DetachOutcome,
  type FindingJson,
} from "../scan/scanverbs.js";
import { UnitCutStore } from "../scan/unitcutstore.js";
import { splitArgs } from "./args.js";
import { routeInPi } from "./login.js";
import { PLUGIN_CASE_MS, pluginScanCases, scanWords, type ScanCaseRoute } from "./scancases.js";
import type { PluginHost, SessionUi } from "./session.js";

/** The npm package of the QuickReview app (the `qcr` CLI). The scan does not
 * need it; /qcr-setup's checks still name it. */
export const QCR_PACKAGE = "@quickchatai/quickreview";

/** The scan subcommands, as `qcr scan` names them. */
export const SCAN_SUBCOMMANDS = [
  "preview",
  "start",
  "status",
  "stop",
  "findings",
  "matches",
  "match",
  "suggestions",
  "stage2",
  "threat-model",
  "dismiss",
  "units",
  "login",
  "doctor",
  "rebuild",
] as const;

/** The subcommands that are the app's: the scan sandbox's, and the triage's
 * dismissal (it writes reviewer memory, which the plugin has none of). */
export const APP_SUBCOMMANDS: readonly string[] = ["login", "doctor", "rebuild", "dismiss"];

/** The flags the app takes off any scan subcommand before it is read, and why a
 * scan in this pi has none of them. The usage text both surfaces share names
 * them, so typed here they are answered in words. */
export const APP_FLAGS: ReadonlyMap<string, string> = new Map([
  [
    "--sandbox",
    "the scan sandbox is the app's (qcr scan, [scan] sandbox): here the scan runs in this pi, its cases behind the bash guard",
  ],
  [
    "--engine",
    "--engine is the app's: here the scan runs in this pi. `qcr scan --engine NAME` runs it on another coding agent",
  ],
  [
    "--spend-limit",
    "--spend-limit is the app's (qcr scan): here `[engine] spend_limit` in the config says whether a scan has a dollar limit",
  ],
]);

export const SCAN_COMMAND_USAGE =
  "usage: /qcr-scan [--delta] [--sha REF] [--path DIR] [--model M] [--preview] | /qcr-scan <scan subcommand> …";

/** How the scan's answers name the next step here. */
export const PLUGIN_SCAN_VERBS: ScanVerbs = {
  start: (p) =>
    `/qcr-scan start --key ${p.key} --sha ${p.sha}${p.mode === "delta" ? " --delta" : ""}${slashPathFlag(p.path)}`,
  matches: "/qcr-scan matches",
  match: (key) => `/qcr-scan match --key ${key} OLD=NEW… — the pairs`,
  stage2Start: (key, noLimit) =>
    `/qcr-scan stage2 start --key ${key} — only after you agreed to the cost. ` +
    `To run only some rows: add --rows with their ids (e.g. --rows row-1,row-3) — ${onlyRunnable(noLimit)}`,
  status: "/qcr-scan status",
  stop: "/qcr-scan stop",
  threatModelStart: (p) => `/qcr-scan threat-model start --key ${p.key} --sha ${p.sha}`,
};

/** The guided `/qcr-scan` line for `o`: what a preview offers as the run
 * after it keeps the scope the person priced (folder, delta, commit). */
export function guidedScanLine(o: ScanOptions): string {
  return `/qcr-scan${o.delta ? " --delta" : ""}${o.sha ? ` --sha ${o.sha}` : ""}${slashPathFlag(o.path)}${slashModelFlag(o.model)}`;
}

/** ` --model M` for a `/qcr-scan` line, or nothing: a plan made under
 * `--model` is started under it, or its key no longer holds. Double-quoted
 * when it holds a space, as pi's words read it back (`slashPathFlag`). */
export function slashModelFlag(model: string | undefined): string {
  if (model === undefined) return "";
  return ` --model ${/\s/.test(model) ? `"${model}"` : model}`;
}

/**
 * ` --path P` for a `/qcr-scan` line, or nothing for the whole repo. pi's
 * words are `splitArgs`'s: double quotes group and nothing else is special,
 * so a folder is bare, or double-quoted when it holds a space, never
 * escaped. A folder no such word spells (a space and a `"`, or a leading
 * `"`) is named as one this line cannot carry, never as a broken word.
 */
export function slashPathFlag(path: string | null | undefined): string {
  if (path === null || path === undefined) return "";
  if (!path.includes('"')) return ` --path ${/\s/.test(path) ? `"${path}"` : path}`;
  if (/^[^"\s]\S*$/.test(path)) return ` --path ${path}`;
  return ` --path ${JSON.stringify(path)} (a folder name a /qcr-scan line cannot quote: run qcr scan for it)`;
}

/** A scan finding as the scan's `--json` lists it. */
export type ScanFinding = FindingJson;

/** The guided run's options. */
export interface ScanOptions {
  delta: boolean;
  sha?: string;
  /** One folder of the repo, normalised (scan/scan.ts `scanPath`). */
  path?: string;
  /** `--model`, as written: the whole scan's model for this run. */
  model?: string;
  /** Price it, start nothing. */
  preview?: boolean;
}

/** `/qcr-scan`'s arguments: the guided run's flags, or a subcommand. */
export function parseScanCommand(
  line: string,
): { kind: "guided"; o: ScanOptions } | { kind: "pass"; argv: string[] } | { error: string } {
  const a = splitArgs(line);
  if (a.length > 0 && (SCAN_SUBCOMMANDS as readonly string[]).includes(a[0]!))
    return { kind: "pass", argv: a };
  const o: ScanOptions = { delta: false };
  for (let i = 0; i < a.length; i++) {
    const w = a[i]!;
    const next = a[i + 1];
    if (w === "--delta") o.delta = true;
    else if (w === "--preview") o.preview = true;
    else if (w === "--sha" && next !== undefined && !next.startsWith("--")) {
      o.sha = next;
      i++;
    } else if (w === "--path" && next !== undefined && !next.startsWith("--")) {
      const p = scanPath(next);
      if (!p.ok) return { error: `${p.why}\n${SCAN_COMMAND_USAGE}` };
      // The last --path wins, as `qcr scan`'s does: a later `.` is the whole repo.
      if (p.path === null) delete o.path;
      else o.path = p.path;
      i++;
    } else if (w === "--model" && next !== undefined && !next.startsWith("--")) {
      if (next.trim() === "")
        return { error: `--model needs a model: provider/model\n${SCAN_COMMAND_USAGE}` };
      o.model = next.trim();
      i++;
    } else if (APP_FLAGS.has(w)) return { error: `${APP_FLAGS.get(w)}\n${SCAN_COMMAND_USAGE}` };
    else return { error: `unknown argument ${w}\n${SCAN_COMMAND_USAGE}` };
  }
  return { kind: "guided", o };
}

/** This repo's own scan state home, under the person's qcr state home
 * (homes.ts, which `qcr scan` on a host keys the same way). */
export { repoScanHome };

/** Where this repo's scan keeps its state: `QCR_STATE_HOME` when the person
 * named one (as the locator reads it: a relative value names none), else the
 * repo's own home under the qcr state home. */
export function scanStateHome(host: Pick<PluginHost, "env" | "cwd">): string {
  return namedStateHome(host.env) !== undefined
    ? stateHome(host.env)
    : repoScanHome(host.env, host.cwd);
}

/** The seams a test replaces. */
export interface ScanCommandDeps {
  /** The core's data root. */
  root: () => string;
  /** The case runner a run's cases go to. Default: SDK sessions of this pi. */
  cases: (o: Parameters<typeof pluginScanCases>[0]) => CaseRunner;
}

export const SCAN_DEPS: ScanCommandDeps = { root: assetRoot, cases: pluginScanCases };

/** The scan engine of one repo in this session. */
interface RepoScan extends AssembledScan {
  /** The host the latest command came from: the cases borrow its login. */
  host: PluginHost;
  units: UnitCutStore;
  /** The config as it reads now, or why it cannot be read. Under `--model`
   * (`flag`) no tier and no lens keeps a model of its own, and `replaced`
   * counts the ones that had one. `path` is the config's file; null when the
   * shipped defaults stand in. */
  config: () => { ok: true; cfg: CoreConfig; replaced: number; path: string | null } | Refusal;
  /** The `--model` of the command that plans or starts now. A command that
   * does neither leaves it alone. */
  flag: { model?: string };
  /** The route the latest start resolved, for the cases of its run. */
  caseRoute: ScanCaseRoute | undefined;
  /** The provider the person picked for the latest plan, when pi's agent dir
   * would not keep the answer: the start that follows is on it, or its key
   * is not the plan's. */
  picked: ModelChoice | undefined;
  log: (line: string) => void;
}

/** A session's scans: one engine per repo (so a run started here is the one
 * every later `/qcr-scan` sees), and at most one run in flight. */
export class ScanSessions {
  private readonly engines = new Map<string, RepoScan>();
  private current: { label: string; done: Promise<void> } | null = null;

  /** What is being scanned now; null when nothing is. */
  get running(): string | null {
    return this.current?.label ?? null;
  }

  /** Resolves once no scan runs. */
  async idle(): Promise<void> {
    while (this.current !== null) await this.current.done;
  }

  /** Hold `done` as the run in flight until it settles. */
  hold(label: string, done: Promise<void>): void {
    const entry = { label, done };
    this.current = entry;
    void done.finally(() => {
      if (this.current === entry) this.current = null;
    });
  }

  /** The engine of the repo `host` stands in, built on first use. */
  engine(host: PluginHost, deps: ScanCommandDeps): RepoScan {
    const home = scanStateHome(host);
    const known = this.engines.get(home);
    if (known) {
      known.host = host;
      return known;
    }
    const built = buildRepoScan(host, home, deps);
    this.engines.set(home, built);
    return built;
  }
}

/** The sessions a caller with none of its own shares (the app's /selfimprove). */
const SHARED_SESSIONS = new ScanSessions();

/** The scan engine over `home` for the repo `host` stands in. */
function buildRepoScan(host: PluginHost, home: string, deps: ScanCommandDeps): RepoScan {
  const env: NodeJS.ProcessEnv = { ...host.env, HOME: host.home };
  const root = deps.root();
  const logFile = join(home, "scan", "plugin.log");
  const log = (line: string): void => {
    try {
      mkdirSync(join(home, "scan"), { recursive: true });
      appendFileSync(logFile, `${new Date().toISOString()} ${line}\n`);
    } catch {
      // a diagnostics line that cannot be kept never costs the scan
    }
  };
  const profiles = homeProfileLookup(env);
  const flag: RepoScan["flag"] = {};
  const config: RepoScan["config"] = () => {
    try {
      const loaded = loadOneShotConfig({ root, env, warn: log });
      const cfg = scanConfigOf(loaded.cfg, root, profiles);
      if (flag.model === undefined) return { ok: true, cfg, replaced: 0, path: loaded.path };
      const stripped = stripPins(cfg);
      // `[models] model` is the superseded pin: under `--model` the run keeps
      // only its level (as /qcr-review does), so the login check never reads
      // the config's own provider.
      const level =
        splitModelSpec(flag.model).thinking !== null
          ? null
          : splitModelSpec(cfg.models.model).thinking;
      return {
        ok: true,
        cfg: {
          ...stripped.cfg,
          models: { ...stripped.cfg.models, model: level !== null ? `:${level}` : "" },
        },
        replaced: stripped.replaced,
        path: loaded.path,
      };
    } catch (err) {
      return {
        ok: false,
        errors: [
          `the config or its profile cannot be read: ${err instanceof Error ? err.message : String(err)}`,
        ],
      };
    }
  };
  // The engine outlives one command: its cases read the latest command's host.
  let repo: RepoScan | null = null;
  const units = new UnitCutStore({
    repo: checkoutReader(host.cwd),
    state: stateHomeFs(home),
    clock: () => new Date(),
  });
  const assembled = assembleScan({
    home,
    reviewedRepo: host.cwd,
    root,
    config,
    profiles,
    unitCut: units,
    cases: ({ agentsDir, transcriptDir, stop }) =>
      deps.cases({
        host: () => repo?.host ?? host,
        root,
        home,
        // the route the latest start resolved: one per scan
        route: () => repo?.caseRoute,
        agentsDir,
        transcriptDir,
        stop,
      }),
    log,
  });
  repo = {
    ...assembled,
    host,
    units,
    config,
    flag,
    caseRoute: undefined,
    picked: undefined,
    log,
  };
  return repo;
}

/** A plan's lines about the scan's model, each on a line of its own after
 * what the plan says; nothing when the host named no model. */
const modelWords = (view: ScanModelView): string =>
  view.model_lines?.length ? `\n${view.model_lines.join("\n")}` : "";

/** The question a price ends in: on the plan's own line, or on a line of its
 * own under the model's. */
const startIt = (on: string): string => `${on}${on === "" ? " " : "\n"}Start it?`;

/**
 * The scan's model for one plan or one start, as this pi resolves it
 * (login.ts `routeInPi`): the pin is the command's `--model`, else the
 * config's own. Beside the route it answers with each tier's spec as it will
 * run, and says what `--model` replaced and when stage 1's tier is not on
 * the route at all. A start (`run`) also borrows the login for the route,
 * which refuses a login the host could not renew before anything is paid
 * for, and keeps the route for the cases of its run. A provider the person
 * picked for a plan that pi's agent dir would not keep is kept here for the
 * start: a plan and its start are one run.
 */
async function scanRouteOn(
  resolve: NonNullable<PluginHost["auth"]["route"]>,
  host: PluginHost,
  ui: SessionUi,
  engine: RepoScan,
  o: { run: boolean; ask: boolean },
): Promise<ScanRouted> {
  const loaded = engine.config();
  const cfg = loaded.ok ? loaded.cfg : null;
  const flagged = engine.flag.model;
  const pin: RouteInput["pin"] | undefined =
    flagged !== undefined
      ? { text: flagged, from: "flag" }
      : cfg !== null && isPinned(cfg.models.model)
        ? { text: cfg.models.model, from: "config" }
        : undefined;
  const notes: string[] = [];
  if (flagged !== undefined && loaded.ok && loaded.replaced > 0)
    notes.push(
      `--model replaces ${loaded.replaced} pinned tier and lens model${loaded.replaced === 1 ? "" : "s"} for this run`,
    );
  // A plan a person may be asked about is asked afresh. Everything else (a
  // start, a plan nobody is asked about) is on the answer the last one got.
  if (o.ask && ui.interactive) engine.picked = undefined;
  const routed = await routeInPi({
    host,
    resolve,
    ui,
    ...(pin !== undefined ? { pin } : {}),
    ask: o.ask,
    ...(engine.picked !== undefined ? { held: engine.picked } : {}),
    what: "scan",
    // A config that cannot be read starts nothing: the plan refuses for it.
    ...(o.run && cfg !== null ? { run: { needMs: PLUGIN_CASE_MS, cfg } } : {}),
    signal: host.shutdown,
    warn: (line) => ui.notify(line, "warning"),
  });
  // The person's own word in their config: no scan of theirs stops at a price.
  const limit =
    cfg !== null && cfg.engine.spend_limit === "none" ? { spendLimit: "none" as const } : {};
  if (routed.unkept !== undefined) engine.picked = routed.unkept;
  if (o.run)
    engine.caseRoute =
      routed.login !== undefined
        ? { route: routed.login.route, providers: routed.login.providers, nameOf: routed.nameOf }
        : undefined;
  if (!routed.result.ok) {
    for (const note of routed.notes) ui.notify(scanWords(note), "warning");
    return {
      result: routed.result,
      surface: "plugin",
      refusal: scanWords(
        refusalText(routed.result.refusal, "plugin", {
          needMs: PLUGIN_CASE_MS,
          configPath: loaded.ok ? loaded.path : null,
          nameOf: routed.nameOf,
        }),
      ),
      ...limit,
      notes,
    };
  }
  const route = routed.result.route;
  const result = {
    ok: true as const,
    route: { ...route, notices: route.notices.map(scanWords) },
  };
  if (cfg === null) return { result, surface: "plugin", notes };
  const tiers = Object.fromEntries(
    PASS_TIER_ORDER.map((tier) => [tier, tierSpec(route, cfg, tier)]),
  ) as Record<PassTier, string>;
  // A tier the config pins to a model of its own does not run on the route:
  // said where stage 1's does, since the model line names another.
  const own = cfg.models.tiers[cfg.scan.tier];
  if (isPinned(own) && splitModelSpec(own).model !== route.spec)
    notes.push(
      `stage 1 runs on ${own}: [models.tiers] ${cfg.scan.tier} pins it (--model puts the whole scan on one model)`,
    );
  return { result, surface: "plugin", tiers, ...limit, notes };
}

/** `scanRouteOn` as a plan or a start takes it. A host that hands no
 * registry answers nothing: the plan names no model, and each case's host
 * resolves its own. */
async function scanRoute(
  host: PluginHost,
  ui: SessionUi,
  engine: RepoScan,
  o: { run: boolean; ask: boolean },
): Promise<{ model?: ScanRouted }> {
  const resolve = host.auth.route;
  if (resolve === undefined) {
    if (o.run) engine.caseRoute = undefined;
    return {};
  }
  return { model: await scanRouteOn(resolve, host, ui, engine, o) };
}

const usd = (n: number | null): string => (n === null ? "an unknown price" : `$${n.toFixed(2)}`);

/** A planned scan's price and what stops it there, as the question puts it. A stop of
 * zero is none: it is the sum of readings that pi had no price for. */
export function priceWords(p: Pick<ScanPreview, "estimate_usd" | "cap_usd" | "rate">): string {
  if (p.cap_usd === 0 && unpricedEstimate(p))
    return "with no estimate and no dollar stop, since there is no price for its model";
  if (p.cap_usd !== null)
    return `for about ${p.estimate_usd === null ? "the price of a calibration run" : usd(p.estimate_usd)}; it stops hard at ${usd(p.cap_usd)}`;
  const nothingStops = `${NO_DOLLAR_LIMIT}: nothing stops it at a price`;
  return p.estimate_usd === null || unpricedEstimate(p)
    ? `with no estimate, since no price is measured yet, and with ${nothingStops}`
    : `for about ${usd(p.estimate_usd)}, with ${nothingStops}`;
}

/** The same of the threat-model stage, whose estimate is what the last one
 * cost: zero where pi had no price for its model. */
export const stage0PriceWords = (p: Pick<ThreatModelPreview, "estimate_usd" | "cap_usd">): string =>
  (p.estimate_usd === null || p.estimate_usd === 0
    ? "no price measured yet"
    : `about ${usd(p.estimate_usd)}`) +
  (p.cap_usd === null
    ? `, with ${NO_DOLLAR_LIMIT}`
    : `, stopped hard at ${usd(p.cap_usd)}` +
      (p.estimate_usd === 0 ? ", which only a model with a price can reach" : ""));

const elapsed = (ms: number): string => {
  const s = Math.max(0, Math.floor(ms / 1000));
  return s >= 60 ? `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, "0")}s` : `${s}s`;
};

/** The status line for the run in flight: its cases, what it spent against
 * its hard stop (or that it has none), and the time since it started. */
export function scanStatusLine(run: ScanRun | null, startedAt: number, now: number): string {
  const since = elapsed(now - startedAt);
  if (run === null) return `QuickReview: scanning… ${since}`;
  const done = run.cases.filter((c) => c.status === "done" || c.status === "failed").length;
  const found = run.cases.reduce((n, c) => n + c.findings, 0);
  return (
    `QuickReview: scanning ${done}/${run.cases.length} case${run.cases.length === 1 ? "" : "s"}` +
    (run.cap_usd === null
      ? ` · ${scanSpentWords(run)}, ${NO_DOLLAR_LIMIT}`
      : run.cap_usd === 0
        ? ` · ${NO_PRICE_NO_STOP}`
        : ` · ${usd(run.spent_usd)} of ${usd(run.cap_usd)}`) +
    `${found > 0 ? ` · ${found} finding${found === 1 ? "" : "s"}` : ""} · ${since}`
  );
}

/** The findings as markdown, worst first as the scan lists them. */
export function renderScanFindings(findings: readonly ScanFinding[], total: number): string {
  if (findings.length === 0) return "No new findings.";
  const lines = [`${total} new finding${total === 1 ? "" : "s"}:`, ""];
  for (const f of findings) {
    const r = f.range;
    const at = r.end !== r.start ? `${r.start}-${r.end}` : `${r.start}`;
    lines.push(
      `- ${f.severity ? `**${f.severity}** ` : ""}\`${f.file}:${at}\` — ${f.claim}${f.lens ? ` _(${f.lens})_` : ""} \`${f.fingerprint}\``,
    );
  }
  return lines.join("\n");
}

/** What a guided run ended with. */
export type GuidedScan =
  | { ok: true; sha: string | null; findings: ScanFinding[]; total: number }
  | { ok: false; error: string };

/** A refusal that says the repo has no unit cut yet. */
const NO_CUT = /no saved unit cut/;

/** Price the run (proposing the first unit cut when there is none), ask, and
 * start it: the started run, or why there is none. With `o.preview` the price
 * is the answer, and nothing starts. */
async function priceAndStart(
  host: PluginHost,
  ui: SessionUi,
  o: ScanOptions,
  engine: RepoScan,
): Promise<
  { ok: true; run: ScanRun } | { ok: true; preview: string } | { ok: false; error: string }
> {
  const { scan } = engine;
  if (o.model !== undefined && host.auth.route === undefined)
    return {
      ok: false,
      error: "--model is not available here: this surface resolves no model for a scan",
    };
  // The command's `--model`, for the config its plan and its start read.
  if (o.model !== undefined) engine.flag.model = o.model;
  else delete engine.flag.model;
  ui.status("QuickReview: pricing the scan…");
  try {
    // The scan's model, for the plan: asked about once when two providers
    // tie and a person is here.
    const planned = await scanRoute(host, ui, engine, { run: false, ask: true });
    const previewArgs = {
      ...(o.sha ? { sha: o.sha } : {}),
      delta: o.delta,
      ...(o.path ? { path: o.path } : {}),
      ...planned,
    };
    let pv = await scan.preview(previewArgs);
    if (!pv.ok && pv.errors.some((e) => NO_CUT.test(e))) {
      // First scan of this repo: a scan reads by unit, and the cut is
      // proposed from the repo's layout (no model, no cost), then saved.
      const how = "`/qcr-scan units propose`, then `/qcr-scan units save`";
      if (!ui.interactive)
        return {
          ok: false,
          error: `this repo has no unit cut yet: a scan reads by unit. Save one with ${how}.`,
        };
      if (
        !(await ui.confirm(
          "QuickReview scan",
          "This repo has no unit cut yet: a scan reads the repo unit by unit. Propose one from the repo's layout and save it? (No model runs for this.)",
          host.shutdown,
        ))
      )
        return { ok: false, error: `the scan was not started: it needs a unit cut (${how})` };
      const proposed = engine.units.propose();
      if (!proposed.ok) return { ok: false, error: `units propose: ${proposed.errors.join("; ")}` };
      const saved = engine.units.save();
      if (!saved.ok) return { ok: false, error: `units save: ${saved.errors.join("; ")}` };
      pv = await scan.preview(previewArgs);
    }
    if (!pv.ok) return { ok: false, error: pv.errors.join("; ") };
    let p = pv.preview;
    if (p.blockers.length > 0)
      return { ok: false, error: `the scan cannot start: ${p.blockers.join("; ")}` };
    // The model again for a start, and the login borrowed for it before
    // anything is paid for: a start with no route, or with a login this pi
    // could not renew, is refused by the runner in the route's own words.
    const started = (): Promise<{ model?: ScanRouted }> =>
      scanRoute(host, ui, engine, { run: true, ask: false });
    // Stage 0 is part of the scan ([scan] threat_model): when it is due, the
    // threat model is drafted first, at the price shown, and the scan is
    // priced again over its draft.
    const stage0 = p.threat_model_stage;
    if (stage0 !== undefined) {
      // The model this plan is for: stage 0 runs on it too.
      const on = modelWords(p);
      const first =
        `Before scanning ${host.cwd}, QuickReview drafts its threat model (stage 0 — ${stage0.why}): one case, ` +
        `${stage0PriceWords(stage0)}. ` +
        "The draft goes to the state home only, never to the repository.";
      if (o.preview)
        return {
          ok: true,
          preview: `${first}${on}\n\nStart it with \`${PLUGIN_SCAN_VERBS.threatModelStart!(stage0)}${slashModelFlag(o.model)}\`, or \`${guidedScanLine(o)}\`; the scan itself is priced once the draft is written.`,
        };
      if (!ui.interactive)
        return {
          ok: false,
          error: `${first} A scan spends money, and nobody here can confirm it: run /qcr-scan in an interactive pi.${on}`,
        };
      if (!(await ui.confirm("QuickReview scan", `${first}${startIt(on)}`, host.shutdown)))
        return {
          ok: false,
          error:
            stage0.existing === null
              ? 'the scan was not started: [scan] threat_model drafts a threat model first (set it to "off" to skip drafting and scan with no threat model)'
              : 'the scan was not started: [scan] threat_model drafts a revised threat model first (set it to "off" to skip drafting; the scan still reads the existing model)',
        };
      const s0 = await scan.start({ key: stage0.key, sha: stage0.sha, ...(await started()) });
      if (!s0.ok) return { ok: false, error: s0.errors.join("; ") };
      // Stage 0 is paid for like any stage: Esc, the session ending and a
      // stop asked for from outside this pi stop it, as they stop the scan.
      const stop = new AbortController();
      const offEscape = ui.onEscape(() => stop.abort());
      let ended: ScanStatus["run"];
      try {
        ended = (await watchRun(host, ui, engine, stop.signal)).run;
      } finally {
        offEscape();
      }
      if (stop.signal.aborted || host.shutdown.aborted)
        return { ok: false, error: "the threat-model stage was stopped — nothing was scanned" };
      if (ended === null || ended.mode !== "threat-model" || ended.display !== "complete")
        return {
          ok: false,
          error: `the threat-model stage ended ${ended?.display ?? "unknown"}${ended?.cases[0]?.error ? `: ${ended.cases[0].error}` : ""} — nothing was scanned`,
        };
      ui.status("QuickReview: pricing the scan…");
      const again = await scan.preview(previewArgs);
      if (!again.ok) return { ok: false, error: again.errors.join("; ") };
      p = again.preview;
      if (p.blockers.length > 0)
        return { ok: false, error: `the scan cannot start: ${p.blockers.join("; ")}` };
      if (p.threat_model_stage !== undefined)
        return { ok: false, error: "the threat-model stage wrote no draft the scan can read" };
    }
    const what =
      `Scan ${p.files} files of ${p.path !== null ? `${p.path}/ in ` : ""}${host.cwd}` +
      `${p.mode === "delta" ? " (the files changed since the last scan)" : ""} ${priceWords(p)}.`;
    if (o.preview)
      return {
        ok: true,
        preview: `${what}${modelWords(p)}\n\nStart it with \`${PLUGIN_SCAN_VERBS.start(p)}${slashModelFlag(o.model)}\`, or \`${guidedScanLine(o)}\`.`,
      };
    if (!ui.interactive)
      return {
        ok: false,
        error: `${what} A scan spends money, and nobody here can confirm it: run /qcr-scan in an interactive pi.${modelWords(p)}`,
      };
    if (!(await ui.confirm("QuickReview scan", `${what}${startIt(modelWords(p))}`, host.shutdown)))
      return { ok: false, error: "the scan was not started" };
    const run = await scan.start({
      key: p.key,
      sha: p.sha,
      delta: p.mode === "delta",
      ...(p.path !== null ? { path: p.path } : {}),
      ...(await started()),
    });
    if (!run.ok) return { ok: false, error: run.errors.join("; ") };
    return { ok: true, run: run.run };
  } catch (err) {
    // A login file that is there and cannot be read (the borrow never takes
    // an unknown store for an empty one) is a refusal like any other.
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  } finally {
    ui.status(undefined);
  }
}

/** Wait for the run in flight to end, the status line ticking: `stop`, the
 * session ending, and a stop asked for from outside this pi (`qcr scan
 * stop`, the TUI's tab) stop it. Its status at the end. */
async function watchRun(
  host: PluginHost,
  ui: SessionUi,
  engine: RepoScan,
  stop?: AbortSignal,
): Promise<ScanStatus> {
  const { scan } = engine;
  const startedAt = Date.now();
  const halt = (): void => void scan.stop();
  for (const s of [stop, host.shutdown]) {
    if (s?.aborted) halt();
    else s?.addEventListener("abort", halt, { once: true });
  }
  const tick = (): void => {
    // a stop asked for from outside this pi (`qcr scan stop`, the TUI's tab)
    try {
      scan.consumeStopRequest();
    } catch (err) {
      engine.log(`scan: a stop request could not be read: ${String(err)}`);
    }
    ui.status(scanStatusLine(scan.status().run, startedAt, Date.now()));
  };
  tick();
  const ticker = setInterval(tick, 1000);
  ticker.unref?.();
  try {
    await scan.idle();
    return scan.status();
  } finally {
    clearInterval(ticker);
    for (const sig of [stop, host.shutdown]) sig?.removeEventListener("abort", halt);
    ui.status(undefined);
  }
}

/** Wait for the run in flight to end (`watchRun`). The new findings, or why
 * there are none. */
async function followRun(
  host: PluginHost,
  ui: SessionUi,
  engine: RepoScan,
  stop?: AbortSignal,
): Promise<GuidedScan> {
  const s = await watchRun(host, ui, engine, stop);
  if (stop?.aborted || host.shutdown.aborted)
    return { ok: false, error: "the scan was stopped: what finished is in the ledger" };
  const run = s.run;
  if (run !== null && run.display !== "complete")
    ui.notify(
      `the scan ended ${run.display}${run.problems.length ? `: ${run.problems.slice(-1)[0]}` : ""}; its findings so far follow`,
      "warning",
    );
  const listed = listFindings(engine.findings, { state: "new" });
  if (!listed.ok) return { ok: false, error: listed.error };
  // The ledger is the whole repo's: a folder run answers with the new
  // findings inside its folder only, never one an earlier run left outside.
  const inScope = listed.findings.filter((f) => underPath(f.path, run?.path));
  return {
    ok: true,
    sha: run?.sha ?? null,
    findings: inScope.map(findingJson),
    total: inScope.length,
  };
}

/**
 * Price, ask, start, wait, list: the guided scan, waited for to its end. The
 * person confirms the price; with nobody to ask, nothing is started. Esc (or
 * the session ending) stops the run.
 */
export async function guidedScan(
  host: PluginHost,
  ui: SessionUi,
  o: ScanOptions,
  opts: { sessions?: ScanSessions; deps?: ScanCommandDeps } = {},
): Promise<GuidedScan> {
  const sessions = opts.sessions ?? SHARED_SESSIONS;
  if (sessions.running !== null)
    return { ok: false, error: `QuickReview is already scanning ${sessions.running}` };
  const engine = sessions.engine(host, opts.deps ?? SCAN_DEPS);
  const started = await priceAndStart(host, ui, { ...o, preview: false }, engine);
  if (!started.ok) return started;
  if (!("run" in started)) return { ok: false, error: "the scan was not started" };
  const stop = new AbortController();
  const offEscape = ui.onEscape(() => stop.abort());
  const done = followRun(host, ui, engine, stop.signal);
  sessions.hold(
    host.cwd,
    done.then(() => undefined),
  );
  try {
    return await done;
  } finally {
    offEscape();
  }
}

/** Show `text` where the person reads it: print mode's stdout, else the session. */
function say(ui: SessionUi, text: string): void {
  if (ui.mode === "print") ui.print(text);
  else ui.show(text);
}

const fail = (ui: SessionUi, message: string): void => {
  if (ui.mode === "print") ui.print(`✗ ${message}`);
  ui.notify(message, "error");
};

/** Follow a started run in the background: the findings arrive as a message. */
function inBackground(
  host: PluginHost,
  ui: SessionUi,
  engine: RepoScan,
  sessions: ScanSessions,
): void {
  const done = followRun(host, ui, engine).then(
    (r) => {
      if (!r.ok) return fail(ui, r.error);
      // Stage 0 reads no findings: what it leaves is its draft.
      const s = engine.scan.status();
      if (s.run?.mode === "threat-model") return say(ui, renderStatus(s, PLUGIN_SCAN_VERBS));
      say(ui, renderScanFindings(r.findings, r.total));
    },
    (err: unknown) => fail(ui, err instanceof Error ? err.message : String(err)),
  );
  sessions.hold(host.cwd, done);
}

/**
 * /qcr-scan. The guided run starts in the background and the command returns
 * (pi's print mode, where nobody can confirm a price, starts nothing); a
 * subcommand is answered here. Never throws: every refusal reaches the person.
 */
export async function runScanCommand(
  line: string,
  host: PluginHost,
  ui: SessionUi,
  o: { sessions?: ScanSessions; deps?: ScanCommandDeps } = {},
): Promise<void> {
  const sessions = o.sessions ?? SHARED_SESSIONS;
  const deps = o.deps ?? SCAN_DEPS;
  const cmd = parseScanCommand(line);
  if ("error" in cmd) return fail(ui, cmd.error);
  let engine: RepoScan;
  try {
    engine = sessions.engine(host, deps);
  } catch (err) {
    return fail(ui, err instanceof Error ? err.message : String(err));
  }
  if (cmd.kind === "pass") return passThrough(cmd.argv, host, ui, engine, sessions);
  if (!cmd.o.preview && sessions.running !== null)
    return ui.notify(
      `QuickReview is already scanning ${sessions.running}: one scan runs at a time. Its findings arrive here; /qcr-scan stop stops it.`,
      "warning",
    );
  const r = await priceAndStart(host, ui, cmd.o, engine);
  if (!r.ok) return fail(ui, r.error);
  if ("preview" in r) return say(ui, r.preview);
  inBackground(host, ui, engine, sessions);
  ui.notify(
    `QuickReview is scanning ${host.cwd} in the background (${r.run.cases.length} case${r.run.cases.length === 1 ? "" : "s"}, ${r.run.cap_usd === null ? NO_DOLLAR_LIMIT : r.run.cap_usd === 0 ? NO_PRICE_NO_STOP : `hard stop ${usd(r.run.cap_usd)}`}). Keep chatting: the findings arrive here; /qcr-scan stop stops it.`,
    "info",
  );
}

/** `/qcr-scan <subcommand> …`: the scan's verb, answered in the session. */
async function passThrough(
  argv: readonly string[],
  host: PluginHost,
  ui: SessionUi,
  engine: RepoScan,
  sessions: ScanSessions,
): Promise<void> {
  const verb = argv[0]!;
  if (APP_SUBCOMMANDS.includes(verb))
    return fail(
      ui,
      verb === "dismiss"
        ? "a dismissal writes reviewer memory, which is the app's: run `qcr scan dismiss` with the QuickReview app"
        : `qcr scan ${verb} is the scan sandbox's, which is the app's: here the scan runs in this pi, its cases behind the bash guard`,
    );
  const theirs = argv.find((a) => APP_FLAGS.has(a));
  if (theirs !== undefined) return fail(ui, APP_FLAGS.get(theirs)!);
  const json = argv.includes("--json");
  const rest = argv.filter((a) => a !== "--json");
  const starts =
    verb === "start" || ((verb === "stage2" || verb === "threat-model") && argv[1] === "start");
  if (starts && sessions.running !== null)
    return fail(ui, `QuickReview is already scanning ${sessions.running}: /qcr-scan stop stops it`);
  // Esc, or the session ending, ends a wait (`status --wait`) and stops a
  // foreground start's run.
  const halt = new AbortController();
  const onShutdown = (): void => halt.abort();
  host.shutdown.addEventListener("abort", onShutdown, { once: true });
  if (host.shutdown.aborted) halt.abort();
  const offEscape = ui.onEscape(() => halt.abort());
  const out: string[] = [];
  const resolve = host.auth.route;
  // The verb's `--model`, for the config its plan and its start read.
  const useFlag = (model: string | undefined): void => {
    if (model !== undefined) engine.flag.model = model;
    else delete engine.flag.model;
  };
  let code: number;
  try {
    code = await runScanVerb(rest, json, {
      scan: engine.scan,
      findings: engine.findings,
      settingsOf: engine.settingsOf,
      triage: null,
      afterMatch: null,
      home: engine.home,
      repo: host.cwd,
      driverLog: join(engine.home, "scan", "plugin.log"),
      out: (l) => out.push(l),
      // The scan's model, as this pi resolves it. A host that hands no
      // registry offers none, and `--model` is then refused.
      ...(resolve !== undefined
        ? {
            route: (ask): Promise<ScanRouted> => {
              useFlag(ask.pin);
              return scanRouteOn(resolve, host, ui, engine, { run: ask.run, ask: ask.ask });
            },
          }
        : {}),
      // A start runs here, in the background, like the guided one.
      detach: async (args): Promise<DetachOutcome> => {
        if (sessions.running !== null)
          return {
            ok: false,
            errors: [
              `QuickReview is already scanning ${sessions.running}: /qcr-scan stop stops it`,
            ],
          };
        const parsed = parseScanArgs(args);
        // The cases run in this pi: its route, resolved once for the start,
        // and the key holds only when it is the one the plan was shown under.
        useFlag("model" in parsed ? parsed.model : undefined);
        const m = await scanRoute(host, ui, engine, { run: true, ask: false });
        const r =
          parsed.verb === "start"
            ? await engine.scan.start({
                key: parsed.key,
                ...(parsed.sha ? { sha: parsed.sha } : {}),
                delta: parsed.delta,
                ...(parsed.path ? { path: parsed.path } : {}),
                ...m,
              })
            : parsed.verb === "stage2-start"
              ? await engine.scan.startStage2({
                  key: parsed.key,
                  ...(parsed.rows ? { rows: parsed.rows } : {}),
                  ...m,
                })
              : parsed.verb === "threat-model-start"
                ? await engine.scan.startThreatModel({
                    key: parsed.key,
                    ...(parsed.sha ? { sha: parsed.sha } : {}),
                    ...m,
                  })
                : ({ ok: false, errors: [`not a start: ${args.join(" ")}`] } as Refusal);
        if (!r.ok) return r;
        inBackground(host, ui, engine, sessions);
        return { ok: true, run: r.run, log: join(engine.home, "scan", "plugin.log") };
      },
      // A foreground start runs here and is waited for: it is the session's
      // run in flight like a background one, Esc and the session ending stop
      // it, and a stop asked for from outside this pi is answered.
      onStart: (r) => {
        if (r.ok) sessions.hold(host.cwd, engine.scan.idle());
      },
      watchStops: (scan) => {
        const stopRun = (): void => void scan.stop();
        if (halt.signal.aborted) stopRun();
        else halt.signal.addEventListener("abort", stopRun, { once: true });
        const ticker = setInterval(() => {
          try {
            scan.consumeStopRequest();
          } catch (err) {
            engine.log(`scan: a stop request could not be read: ${String(err)}`);
          }
        }, 1000);
        ticker.unref?.();
        return () => {
          clearInterval(ticker);
          halt.signal.removeEventListener("abort", stopRun);
        };
      },
      sleep: (ms) =>
        new Promise((resolve, reject) => {
          if (halt.signal.aborted) return reject(new Error("stopped waiting"));
          const t = setTimeout(resolve, ms);
          halt.signal.addEventListener(
            "abort",
            () => {
              clearTimeout(t);
              reject(new Error("stopped waiting"));
            },
            { once: true },
          );
        }),
      now: () => Date.now(),
      units: engine.units,
      verbs: PLUGIN_SCAN_VERBS,
      cutVerbs: { save: "/qcr-scan units save" },
    });
  } catch (err) {
    code = 1;
    out.push(err instanceof Error ? err.message : String(err));
  } finally {
    offEscape();
    host.shutdown.removeEventListener("abort", onShutdown);
  }
  say(ui, `\`\`\`text\n$ /qcr-scan ${argv.join(" ")}\n${out.join("\n").trimEnd()}\n\`\`\``);
  if (code !== 0) ui.notify(`/qcr-scan ${verb} ended ${code}`, "error");
}
