// The homes the CLI resolves for an install: the review core's locator
// (packages/pi-plugin/src/homes.ts), over this process's environment and the
// OS's idea of the user's home when `HOME` is unset. The install locator
// (src/install.ts) re-exports all of it and keeps the migrate and
// operator-only parts.
//
// Two homes, split by kind:
//   config home  $XDG_CONFIG_HOME/qcr/<install>/  config.toml, profiles/, secrets/,
//                                                  portrait/ (the portrait narrative)
//   state home   $XDG_STATE_HOME/qcr/<install>/   scan ledger, findings, portrait
//                                                  facts, one-shot review runs
//
// and one data home per user, $XDG_DATA_HOME/qcr/, for what the App hands the
// user's other tools: the host plugins `qcr plugin` renders (src/plugincli.ts).
//
// `<install>` is `$QCR_INSTALL`, default `default`. `$QCR_CONFIG` overrides
// the config FILE outright (not the home). Every locator takes the env as a
// parameter (default `process.env`), so tests drive it with temp XDG homes.
import {
  lstatSync,
  mkdirSync,
  readlinkSync,
  realpathSync,
  symlinkSync,
  type Stats,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import * as core from "@quickchatai/pi-quickreview/src/homes.js";
import type {
  InstallEnv,
  LocatedConfig,
  LocatedSecrets,
  LocateSecretsOptions,
  OneShotConfig,
} from "@quickchatai/pi-quickreview/src/homes.js";
import { detectInstall } from "./installkind.js";
import { DaemonStateRefusal } from "./staterefusal.js";
import type {
  LocatedProfile,
  ProfilePlace,
} from "@quickchatai/pi-quickreview/src/profilelookup.js";

export { DaemonStateRefusal } from "./staterefusal.js";

export {
  assertPathSegment,
  CONFIG_FILE,
  DEFAULT_INSTALL,
  EXAMPLE_PROFILES,
  LEGACY_SECRETS_SPELLING,
  missingConfigMessage,
  PORTRAIT_DIR,
  PROFILES_DIR,
  SECRETS_SUBDIR,
  SHIPPED_CONFIG_FILE,
  type ConfigSource,
  type InstallEnv,
  type LocatedConfig,
  type LocatedProfile,
  type LocatedSecrets,
  type OneShotConfig,
  type ProfilePlace,
  type ProfileSource,
  type SecretsSource,
} from "@quickchatai/pi-quickreview/src/homes.js";

/** An option bag whose env defaults to `process.env`. */
type EnvOpt<T extends { env: InstallEnv }> = Omit<T, "env"> & { env?: InstallEnv };

export type LocateOptions = { env?: InstallEnv };

/** `env` with `HOME` filled in from the OS when it is unset or blank. */
function withHome(env: InstallEnv): InstallEnv {
  return (env.HOME ?? "").trim() !== "" ? env : { ...env, HOME: homedir() };
}

const optEnv = <T extends { env?: InstallEnv }>(o: T): T & { env: InstallEnv } => ({
  ...o,
  env: withHome(o.env ?? process.env),
});

export function installName(env: InstallEnv = process.env): string {
  return core.installName(withHome(env));
}

/** An XDG base dir: the variable when it is set AND absolute, else `$HOME/<fallback>`. */
export function xdgBase(value: string | undefined, env: InstallEnv, fallback: string): string {
  return core.xdgBase(value, withHome(env), fallback);
}

/** `$HOME`, else the OS's idea of it — the one fallback every derived path uses. */
export function homeOf(env: InstallEnv): string {
  return core.homeOf(withHome(env));
}

export function configHome(env: InstallEnv = process.env): string {
  return core.configHome(withHome(env));
}

export function stateHome(env: InstallEnv = process.env): string {
  return core.stateHome(withHome(env));
}

/** One repo's own scan state home under the state home (core `repoScanHome`). */
export function repoScanHome(env: InstallEnv, repo: string): string {
  return core.repoScanHome(withHome(env), repo);
}

/**
 * `$XDG_DATA_HOME/qcr` (default `~/.local/share/qcr`): the files the App
 * renders for the coding-agent CLIs on this machine, which load them in place
 * long after the run that wrote them. One per user, never per install, because
 * each of those CLIs knows one QuickReview; and never inside the package,
 * which an update replaces and an `npx` cache drops.
 */
export function dataHome(env: InstallEnv & { XDG_DATA_HOME?: string } = process.env): string {
  return join(core.xdgBase(env.XDG_DATA_HOME, withHome(env), join(".local", "share")), "qcr");
}

/**
 * Where the daemon's state lives, and the one directory every reader of it
 * opens: `state.db`, `status.json`, the record-only gate's `dryrun/`, and
 * the operator verbs, the TUI and `qcr compare` beside them. A checkout and
 * the release image keep it at `<root>/state`. An app installed by a package
 * manager keeps it in the state home instead, never inside the package: a
 * root-owned global prefix refuses the write, and an update replaces the
 * package directory with everything in it. A daemon run from such an install
 * reaches it through the link `placeDaemonState` makes.
 */
export function operatorStateDir(
  root: string,
  env: InstallEnv & { readonly QCR_IMAGE_TOOL_UID?: string } = process.env,
): string {
  const kind = detectInstall(root, env as Readonly<Record<string, string | undefined>>).kind;
  return kind === "global" || kind === "local" ? stateHome(env) : join(root, "state");
}

const errCode = (e: unknown): string =>
  typeof (e as { code?: unknown } | null)?.code === "string" ? (e as { code: string }).code : "";

/**
 * Put the daemon's state where every reader opens it (`operatorStateDir`),
 * and return that directory. A checkout and the image keep `<root>/state`,
 * untouched here. A package-manager install keeps it in the state home; but
 * its sessions write `state/…` relative to their cwd, the app root (the
 * frozen round prompts name those paths), and the daemon's own modules
 * address it as `<root>/state` too, so `<root>/state` is made a link to the
 * state home: one directory under both names. An update replaces the package
 * directory and the link with it, never the state; the next boot links it
 * again. Refused, never worked around and nothing moved: a `<root>/state`
 * that is a directory (state a daemon wrote inside the package before), a
 * link to anywhere else, or a package directory the daemon may not write.
 */
export function placeDaemonState(
  root: string,
  env: InstallEnv & { readonly QCR_IMAGE_TOOL_UID?: string } = process.env,
): string {
  const dir = operatorStateDir(root, env);
  const link = join(root, "state");
  if (dir === link) return dir;
  mkdirSync(dir, { recursive: true });
  let found: Stats | null = null;
  try {
    found = lstatSync(link);
  } catch (e) {
    if (errCode(e) !== "ENOENT")
      throw new DaemonStateRefusal(`${link}: can't be read (${errCode(e) || String(e)})`);
  }
  if (found === null) {
    try {
      symlinkSync(dir, link, "dir");
    } catch (e) {
      throw new DaemonStateRefusal(
        `${link}: can't link this package's state/ to ${dir}, where this install keeps the daemon's state (${errCode(e) || String(e)}) — run the daemon from the release image or a checkout, or from an install this user owns`,
      );
    }
    return dir;
  }
  if (found.isSymbolicLink()) {
    let target: string | null = null;
    try {
      target = realpathSync(link);
    } catch {
      // a dangling link: not the state home
    }
    if (target !== null && target === realpathSync(dir)) return dir;
    throw new DaemonStateRefusal(
      `${link} links to ${readlinkSync(link)}, not to ${dir}, where this install keeps the daemon's state — move what is there into ${dir}, remove the link, and start again`,
    );
  }
  throw new DaemonStateRefusal(
    `${link} is a directory inside the package, holding state a daemon wrote there before; this install keeps the daemon's state in ${dir} — move what it holds there, remove it, and start again`,
  );
}

/**
 * Where the operator verbs write their reports (`qcr compare`,
 * `qcr regression`): a checkout's `reports/`, beside the code. The release
 * image's app root is root-owned and read-only at run time (only `state/` is
 * writable, docker/Dockerfile), and an installed package must not be written
 * either, so everywhere else they go under the operator state dir
 * (`operatorStateDir`), the image's on its state volume.
 */
export function operatorReportsDir(
  root: string,
  stateDir: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): string {
  return join(detectInstall(root, env).kind === "checkout" ? root : stateDir, "reports");
}

/**
 * The compose project the home's switches and the admin TUI share, with the
 * setup's state under it (`<root>/state`, `<root>/.env`): `QCR_ROOT` when
 * set; a checkout or the image is its own; an app installed by a package
 * manager gets one in its state home, never inside the package — for the
 * same reasons as `operatorStateDir`.
 */
export function stackRoot(
  env: Readonly<Record<string, string | undefined>>,
  pkgRoot: string,
): string {
  const explicit = (env["QCR_ROOT"] ?? "").trim();
  if (explicit !== "") return explicit;
  const kind = detectInstall(pkgRoot, env).kind;
  return kind === "global" || kind === "local" ? join(stateHome(env), "stack") : pkgRoot;
}

export function locateConfig(opts: LocateOptions = {}): LocatedConfig {
  return core.locateConfig(optEnv(opts));
}

export function strandedCheckoutConfig(
  opts: EnvOpt<Parameters<typeof core.strandedCheckoutConfig>[0]>,
): string | null {
  return core.strandedCheckoutConfig(optEnv(opts));
}

export function homeProfilePlaces(env: InstallEnv = process.env): ProfilePlace[] {
  return core.homeProfilePlaces(withHome(env));
}

export function homeProfileLookup(env: InstallEnv = process.env): { homes: ProfilePlace[] } {
  return core.homeProfileLookup(withHome(env));
}

export function homeProfileDirs(env: InstallEnv = process.env): string[] {
  return core.homeProfileDirs(withHome(env));
}

export function profileSearchDirs(opts: { root: string; env?: InstallEnv }): string[] {
  return core.profileSearchDirs(optEnv(opts));
}

export function locateProfile(
  opts: EnvOpt<Parameters<typeof core.locateProfile>[0]>,
): LocatedProfile | null {
  return core.locateProfile(optEnv(opts));
}

export function strandedCheckoutProfile(opts: {
  root: string;
  profile: string;
  env?: InstallEnv;
}): string | null {
  return core.strandedCheckoutProfile(optEnv(opts));
}

export function strandedCheckoutProfiles(opts: { root: string; env?: InstallEnv }): string[] {
  return core.strandedCheckoutProfiles(optEnv(opts));
}

export function expandHomeIn(path: string, env: InstallEnv): string {
  return core.expandHomeIn(path, withHome(env));
}

export function secretsHome(env: InstallEnv = process.env): string {
  return core.secretsHome(withHome(env));
}

export function legacySecretsDir(env: InstallEnv = process.env): string {
  return core.legacySecretsDir(withHome(env));
}

export function isLegacySecretsSpelling(value: string, env: InstallEnv = process.env): boolean {
  return core.isLegacySecretsSpelling(value, withHome(env));
}

export function locateSecrets(opts: EnvOpt<LocateSecretsOptions> = {}): LocatedSecrets {
  return core.locateSecrets(optEnv(opts));
}

export function oneShotConfigFile(
  opts: EnvOpt<Parameters<typeof core.oneShotConfigFile>[0]>,
): ReturnType<typeof core.oneShotConfigFile> {
  return core.oneShotConfigFile(optEnv(opts));
}

export function loadOneShotConfig(
  opts: EnvOpt<Parameters<typeof core.loadOneShotConfig>[0]>,
): OneShotConfig {
  return core.loadOneShotConfig(optEnv(opts));
}
