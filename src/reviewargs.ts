// `qcr review`'s arguments: the usage line and the parse of argv into a
// command, in a module of their own. The terminal verb (src/reviewcli.ts) and
// the detached registry (src/reviewdetach.ts) both read them, and the
// registry's callers (the app's home) never import the review's runtime.
import {
  isPresetName,
  REVIEW_PRESET_NAMES,
  type ReviewPresetName,
} from "@quickchatai/pi-quickreview/src/plugin/args.js";
import { parseDestinations, type Destination } from "@quickchatai/pi-quickreview/src/reviewdest.js";
import { engineFlagsOf, readEngineFlag, type EngineFlags } from "./engineflag.js";

export const REVIEW_USAGE =
  "usage: qcr review start|status|stop (detached runs, see `qcr review start --help`) | qcr review post RUN_ID [--record] | qcr review [branch | --branch NAME | --with-uncommitted | --uncommitted | --diff FILE|- | <PR number|URL>] [--repo OWNER/NAME] [--base REF] " +
  `[--preset ${REVIEW_PRESET_NAMES.join("|")}] [--preview] [--key K] [--limit USD] [--spend-limit on|none] [--engine NAME] [--model MODEL] [--full] [--security] [--state-machines] [--profile NAME] [--to DEST] [--out FILE] [--debug-pi] [--json] | --help`;

export type ReviewCommand =
  | { help: true }
  | {
      help: false;
      uncommitted: boolean;
      /** `--branch NAME`: that branch's commits instead of the current one's. */
      branch?: string;
      /** `--with-uncommitted`: the current branch and its uncommitted changes,
       * as one review. */
      withUncommitted?: true;
      /** `--diff`: a file to read the diff from, or "-" for stdin. */
      diff?: string;
      pr?: string;
      repo?: string;
      base?: string;
      preview: boolean;
      key?: string;
      limit?: number;
      /** `--model`: the model the whole review runs on, for this run. The
       * text is pi's own to read (`provider/id`, an id, a `:level` suffix). */
      model?: string;
      full: boolean;
      /** `--security`: a security review asked for on top of the plan, as
       * `/qcr-review --security` asks it — the whole security family is
       * planned (never a lens the profile switched off). Set only when given. */
      securityRequest?: true;
      /** `--state-machines`: a state-machine review asked for on top of the
       * plan — the whole state-machine family is planned (never a lens the
       * profile switched off). Set only when given. */
      stateRequest?: true;
      /** `--profile`: the profile this run reviews under, as `/qcr-review
       * --profile NAME` does — for this run only; the config's stays. */
      profile?: string;
      /** `--preset`: one of /qcr-review's presets, by its name. */
      preset?: ReviewPresetName;
      /** `--engine`: what runs the sessions (src/engineflag.ts). Absent: pi. */
      engine?: string;
      /** `--spend-limit`: over `[engine] spend_limit`, for this run. */
      spendLimit?: "on" | "none";
      to?: Destination[];
      out?: string;
      /** `--debug-pi`: the round runs inside interactive pi. */
      debugPi: boolean;
    };

const usage = (why?: string): Error => new Error(why ? `${REVIEW_USAGE}\n(${why})` : REVIEW_USAGE);

/** `qcr review`'s arguments (`--json` taken off before). An unknown token is
 * refused, so a mistyped flag never runs something else. */
export function parseReviewArgs(rest: readonly string[]): ReviewCommand {
  let help = false;
  let uncommitted = false;
  /** The positional `branch`, never an option's value that reads so. */
  let branch = false;
  let named: string | undefined;
  let withUncommitted = false;
  let preset: ReviewPresetName | undefined;
  const engine: EngineFlags = {};
  let diff: string | undefined;
  let preview = false;
  let full = false;
  let security = false;
  let stateMachines = false;
  let base: string | undefined;
  let pr: string | undefined;
  let repo: string | undefined;
  let key: string | undefined;
  let limit: number | undefined;
  let model: string | undefined;
  let profile: string | undefined;
  let to: Destination[] | undefined;
  let out: string | undefined;
  let debugPi = false;
  const value = (i: number, flag: string): string => {
    const v = rest[i + 1];
    if (v === undefined || v.startsWith("--")) throw usage(`${flag} needs a value`);
    return v;
  };
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i]!;
    let taken: boolean;
    try {
      taken = readEngineFlag(rest, i, engine);
    } catch (err) {
      throw usage(err instanceof Error ? err.message : String(err));
    }
    if (taken) i++;
    else if (a === "--help" || a === "-h") help = true;
    else if (a === "--preview") preview = true;
    else if (a === "--full") full = true;
    else if (a === "--security") security = true;
    else if (a === "--state-machines") stateMachines = true;
    else if (a === "--debug-pi") debugPi = true;
    else if (a === "--base") base = value(i++, a);
    else if (a === "--diff") {
      // "-" is stdin; a file whose name begins with "-" is written ./-name
      const v = rest[i + 1];
      if (v === undefined || (v !== "-" && v.startsWith("-")))
        throw usage("--diff needs a file, or - for stdin");
      diff = v;
      i++;
    } else if (a === "--repo") repo = value(i++, a);
    else if (a === "--key") key = value(i++, a);
    else if (a === "--model") model = value(i++, a).trim();
    else if (a === "--profile") profile = value(i++, a);
    else if (a === "--to") {
      try {
        to = parseDestinations(value(i++, a));
      } catch (err) {
        throw usage(err instanceof Error ? err.message : String(err));
      }
    } else if (a === "--out") out = value(i++, a);
    else if (a === "--limit") {
      const n = Number(value(i++, a));
      if (!Number.isFinite(n) || n <= 0)
        throw usage("--limit must be a positive number of dollars");
      limit = n;
    } else if (a === "--preset") {
      const v = value(i++, a);
      if (!isPresetName(v)) throw usage(`--preset is one of ${REVIEW_PRESET_NAMES.join(", ")}`);
      preset = v;
    } else if (a === "--branch") {
      const v = value(i++, a);
      // git takes no branch by such a name, and would read it as an option
      if (v.startsWith("-")) throw usage(`${v} is not a branch name`);
      named = v;
    } else if (a === "branch") branch = true;
    else if (a === "--with-uncommitted") withUncommitted = true;
    else if (a === "--uncommitted") uncommitted = true;
    else if (/^#?\d+$/.test(a) || /^https?:\/\//.test(a)) {
      if (pr !== undefined) throw usage("one PR at a time");
      pr = a;
    } else throw usage(`unknown argument ${a}`);
  }
  if (help) return { help: true };
  // The two newer branch targets are each a whole target, as the others are.
  for (const flag of [
    ...(named !== undefined ? ["--branch NAME"] : []),
    ...(withUncommitted ? ["--with-uncommitted"] : []),
  ]) {
    if (uncommitted || pr !== undefined || diff !== undefined)
      throw usage(`choose one target: ${flag}, --uncommitted, --diff or a PR`);
  }
  if (named !== undefined && withUncommitted)
    throw usage(
      "a named branch is its commits alone: --with-uncommitted goes with the current one",
    );
  if (named !== undefined && branch)
    throw usage("choose one target: branch (the current one) or --branch NAME");
  if (uncommitted && base !== undefined)
    throw usage("--uncommitted reviews against HEAD; --base does not apply");
  if (uncommitted && branch) throw usage("choose one target: branch or --uncommitted");
  if (uncommitted && pr !== undefined) throw usage("choose one target: --uncommitted or a PR");
  if (branch && pr !== undefined) throw usage("choose one target: branch or a PR");
  if (diff !== undefined) {
    if (uncommitted || pr !== undefined || branch)
      throw usage("choose one target: branch, --uncommitted, --diff or a PR");
    if (base !== undefined) throw usage("--diff carries its own changes; --base does not apply");
    if (repo !== undefined) throw usage("--repo goes with a PR number or URL");
  }
  if (debugPi && preview) throw usage("--debug-pi runs a round; a preview starts nothing");
  if (debugPi && to?.includes("pr")) throw usage("a debug round posts nothing: drop --to pr");
  if (pr !== undefined && base !== undefined) throw usage("--base applies to a branch, not a PR");
  if (pr === undefined && repo !== undefined) throw usage("--repo goes with a PR number or URL");
  if (limit !== undefined && engine.spendLimit === "none")
    throw usage("--limit and --spend-limit none contradict each other: give one of them");
  const flags = engineFlagsOf(engine);
  return {
    help: false,
    uncommitted,
    ...(named !== undefined ? { branch: named } : {}),
    ...(withUncommitted ? { withUncommitted: true as const } : {}),
    ...(diff !== undefined ? { diff } : {}),
    ...(pr !== undefined ? { pr } : {}),
    ...(repo !== undefined ? { repo } : {}),
    preview,
    full,
    ...(security ? { securityRequest: true as const } : {}),
    ...(stateMachines ? { stateRequest: true as const } : {}),
    debugPi,
    ...(base !== undefined ? { base } : {}),
    ...(key !== undefined ? { key } : {}),
    ...(limit !== undefined ? { limit } : {}),
    ...(model !== undefined ? { model } : {}),
    ...(profile !== undefined ? { profile } : {}),
    ...(preset !== undefined ? { preset } : {}),
    ...flags,
    ...(to !== undefined ? { to } : {}),
    ...(out !== undefined ? { out } : {}),
  };
}
