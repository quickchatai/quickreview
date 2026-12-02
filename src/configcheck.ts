// `qcr config check` — load a config home through config.ts with every
// refusal it has (retired keys included) and report ALL the errors, not the
// first. The VM's updater (deploy/qcr-update.sh) runs it with the NEW image on
// the staged config home BEFORE it stops anything, so a config the new build
// would refuse changes nothing on the VM.
//
// A config home is `config.toml` plus the `profiles/` beside it. The check is
// the daemon's own boot reading, without a daemon: `parseConfig` and
// `validateSlackConfig`, then every profile loader the boot runs over the
// profile the config names (its `extends` chain included), then the family
// overlays the boot applies to the resolved whole (`applyProfileOverlays`),
// which refuse what no single loader can see. Profiles resolve as the daemon
// resolves them for that home and file — the home's profiles/, the profiles/
// beside the file — and from the image's generic examples, and from nothing
// this process's own environment names, so the answer is the VM's. With no
// home named, the verb checks the file the daemon reads (`$QCR_CONFIG`, else
// the install's config home's config.toml).
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseConfig, sandboxRoot, validateSlackConfig } from "./config.js";
import { homeProfileLookup } from "./install.js";
import {
  applyProfileOverlays,
  loadProfileAddenda,
  loadProfileEcosystem,
  loadProfileHeuristics,
  loadProfileLensTuning,
  loadProfilePosting,
  loadProfileScan,
  loadProfileSecurity,
  loadProfileStateMachines,
  loadProfileThreatModel,
  type ProfileLookup,
} from "@quickchatai/pi-quickreview/src/profiles.js";

export const CONFIG_FILE_NAME = "config.toml";

export interface ConfigCheckError {
  /** What was being read when it failed: the config file, or a profile loader. */
  where: string;
  message: string;
}

export interface ConfigCheckResult {
  ok: boolean;
  config_home: string;
  /** The config file that was checked: `config_home`'s config.toml, or the
   * file `$QCR_CONFIG` names. */
  config_file: string;
  errors: ConfigCheckError[];
  /** `[openviking] enabled` of a config that loaded: the VM's updater awaits
   * the memory sidecar's /ready only when it is on (off, the sidecar idles). */
  memory_enabled?: boolean;
  /** `[pi] session_dir` of a config that loaded: the sessions the updater
   * snapshots and the preflight resumes. */
  session_dir?: string;
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Check a config home: its config.toml, or `file` when the config the
 * daemon reads is named outright (`$QCR_CONFIG`). */
export function checkConfigHome(opts: {
  home: string;
  file?: string;
  root?: string;
}): ConfigCheckResult {
  const home = resolve(opts.home);
  const file = opts.file === undefined ? join(home, CONFIG_FILE_NAME) : resolve(opts.file);
  const root = opts.root ?? sandboxRoot();
  const errors: ConfigCheckError[] = [];
  let read: Pick<ConfigCheckResult, "memory_enabled" | "session_dir"> = {};
  const result = (): ConfigCheckResult => ({
    ok: errors.length === 0,
    config_home: home,
    config_file: file,
    errors,
    ...read,
  });

  if (!existsSync(file)) {
    errors.push({
      where: file,
      message:
        opts.file === undefined
          ? `no ${CONFIG_FILE_NAME} in the config home`
          : "no config file there",
    });
    return result();
  }
  let cfg: ReturnType<typeof parseConfig>;
  try {
    cfg = parseConfig(readFileSync(file, "utf8"));
  } catch (err) {
    // The config did not load: its profile name is unknown, so no profile
    // loader can run. This is the one error there is.
    errors.push({ where: file, message: messageOf(err) });
    return result();
  }
  read = { memory_enabled: cfg.openviking.enabled, session_dir: cfg.pi.session_dir };
  // The Slack token files sit beside the config, not in it: a missing one is
  // an error of its own, and the profile the parsed config names is still
  // checked, so one run reports both.
  try {
    validateSlackConfig(cfg);
  } catch (err) {
    errors.push({ where: file, message: messageOf(err) });
  }
  const profile = cfg.review.profile;

  // The daemon's search places for this home and file — the home's profiles/,
  // then the profiles/ beside the file — over an environment of those two
  // alone: no XDG home, `$QCR_CONFIG_HOME` or `$QCR_INSTALL` of this process
  // stands in for the home under check, so the operator's own profiles stay
  // out of the answer.
  const lookup: ProfileLookup = homeProfileLookup({ QCR_CONFIG_HOME: home, QCR_CONFIG: file });
  const seen = new Set<string>();
  // The boot applies the family overlays with or without a profile: two
  // one-family reviews at once (`[security] only` and `[state_machines] only`,
  // from config.toml or the chain) are refused there, so they are refused here.
  const overlays = (where: string): void => {
    try {
      applyProfileOverlays(root, cfg, lookup);
    } catch (err) {
      const message = messageOf(err);
      if (seen.has(message)) return;
      seen.add(message);
      errors.push({ where, message });
    }
  };
  if (profile === "") {
    overlays(file);
    return result();
  }

  const loaders: Array<[string, () => unknown]> = [
    ["addenda", () => loadProfileAddenda(root, profile, lookup)],
    ["ecosystem", () => loadProfileEcosystem(root, profile, lookup)],
    ["lens tuning", () => loadProfileLensTuning(root, profile, lookup)],
    ["scan", () => loadProfileScan(root, profile, lookup)],
    ["posting", () => loadProfilePosting(root, profile, lookup)],
    ["security", () => loadProfileSecurity(root, profile, lookup)],
    ["state machines", () => loadProfileStateMachines(root, profile, lookup)],
    ["threat model", () => loadProfileThreatModel(root, profile, lookup)],
    ["heuristics", () => loadProfileHeuristics(root, profile, lookup)],
  ];
  for (const [what, load] of loaders) {
    try {
      load();
    } catch (err) {
      const message = messageOf(err);
      // A missing profile fails every loader the same way: say it once.
      if (seen.has(message)) continue;
      seen.add(message);
      errors.push({ where: `profile ${profile} (${what})`, message });
    }
  }
  // A loader error the overlays repeat is already reported above.
  overlays(`profile ${profile} (family overlays)`);
  return result();
}

const CONFIG_USAGE = "usage: qcr config check [--json] [--config-home <dir>]";

/** The verb: `qcr config check [--json] [--config-home <dir>]`. Exit 0 on a
 * clean home, 1 on any error, 2 on a usage error. With no home named, it
 * checks `defaultConfig`: the install's config home and the file the daemon
 * reads (src/homes.ts `locateConfig`). */
export function cmdConfig(
  rest: string[],
  json: boolean,
  deps: {
    defaultConfig: () => { home: string; file: string };
    out?: (line: string) => void;
    root?: string;
  },
): number {
  const out = deps.out ?? ((l: string) => console.log(l));
  const [verb, ...args] = rest;
  if (verb !== "check") {
    out(CONFIG_USAGE);
    return 2;
  }
  let home: string | undefined;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--config-home" && args[i + 1] !== undefined) {
      home = args[++i];
    } else {
      out(CONFIG_USAGE);
      return 2;
    }
  }
  const res = checkConfigHome({
    ...(home !== undefined ? { home } : deps.defaultConfig()),
    root: deps.root,
  });
  if (json) {
    out(JSON.stringify(res));
  } else if (res.ok) {
    out(`config ok: ${res.config_file}`);
  } else {
    for (const e of res.errors) out(`${e.where}: ${e.message}`);
    out(`config check failed: ${res.errors.length} error(s) in ${res.config_file}`);
  }
  return res.ok ? 0 : 1;
}
