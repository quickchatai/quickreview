// The homes the CLI resolves for an install: the review core's locator
// (packages/pi-plugin/src/homes.ts), over this process's environment and the
// OS's idea of the user's home when `HOME` is unset. The install locator
// (src/install.ts) re-exports all of it and keeps migrate, the operator's
// credentials and the companion's dirs in the operator state home.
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
// Beside them, the operator state home $XDG_STATE_HOME/qcr-operator/<install>/
// holds what belongs in neither: no container mounts it whole. A
// package-manager install's daemon lives in it, in `daemon/` (`daemonHome`).
//
// `<install>` is `$QCR_INSTALL`, default `default`. `$QCR_CONFIG` overrides
// the config FILE outright (not the home). Every locator takes the env as a
// parameter (default `process.env`), so tests drive it with temp XDG homes.
import { lstatSync, mkdirSync, readlinkSync, realpathSync, symlinkSync, type Stats } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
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
  namedStateHome,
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

/** `$XDG_STATE_HOME/qcr-operator/<install>` — operator-side runtime state
 * that belongs in neither home: not the state home (the companion and the
 * scan sandbox mount it read-write) and not the config home (shipped to the
 * VM). No container mounts it whole: a container is given named dirs of it
 * (the companion's read-only token and config mirror, the scan's config
 * mirror, the host wrapper's companion channels), and nothing else. */
export function operatorStateHome(env: InstallEnv = process.env): string {
  return join(
    xdgBase(env.XDG_STATE_HOME, env, join(".local", "state")),
    "qcr-operator",
    installName(env),
  );
}

/**
 * A package-manager install's daemon home, `<operator state home>/daemon`
 * (`$XDG_STATE_HOME/qcr-operator/<install>/daemon`): the daemon's state and
 * runtime dirs (`operatorStateDir`, `operatorDir`), the sessions' pi home with
 * the reviewer's model login in it, and the base clone (`baseCloneDir`). Never
 * the state home, nor inside it: the companion and the scan sandbox, whose
 * models' tools reach whatever they mount, mount that read-write, and a model
 * must never read the login nor write what the daemon trusts. The operator
 * state home is a sibling tree no container mounts whole, and none of the
 * dirs of it that one does mount holds this one. Not under the data home
 * either: that is one per user, not per install, and its `evidence/` is the
 * companion's default evidence mount. Ignores `QCR_STATE_HOME`, as the
 * operator state home does: that names the state home a container is given.
 */
export function daemonHome(env: InstallEnv = process.env): string {
  return join(operatorStateHome(env), "daemon");
}

/** The state dir's name under a checkout's or the image's root (`operatorStateDir`). */
export const DAEMON_STATE_DIR = "state";

/**
 * Where the daemon's state lives, and the one directory every reader of it
 * opens: `state.db`, `status.json`, the record-only gate's `dryrun/`, and
 * the operator verbs, the TUI and `qcr compare` beside them. A checkout and
 * the release image keep it at `<root>/state`. An app installed by a package
 * manager keeps it in its daemon home instead (`daemonHome`), never inside
 * the package, where a root-owned global prefix refuses the write and an
 * update replaces the package directory with everything in it, and never in
 * the state home, which model-facing containers mount. A daemon run from such
 * an install reaches it through the link `placeDaemonState` makes.
 */
export function operatorStateDir(
  root: string,
  env: InstallEnv & { readonly QCR_IMAGE_TOOL_UID?: string } = process.env,
): string {
  return packageInstall(root, env) ? daemonHome(env) : join(root, DAEMON_STATE_DIR);
}

/** Is the app at `root` installed by a package manager (global or local)? */
function packageInstall(
  root: string,
  env: InstallEnv & { readonly QCR_IMAGE_TOOL_UID?: string },
): boolean {
  const kind = detectInstall(root, env as Readonly<Record<string, string | undefined>>).kind;
  return kind === "global" || kind === "local";
}

/**
 * The app root's other runtime dirs, beside `state/`, that the daemon's
 * modules and its sessions address as `<root>/<name>`: the verdict drop-box
 * and the end-of-day digests (sessions write them relative to their cwd, the
 * app root), the closed-PR archive, the PR worktrees (a round order names
 * `wt/pr-<n>` relative to it), and the command channel (sessions write
 * `commands/<file>` and read `commands/results/` relative to it).
 * `placeDaemonState` links each. The wake drop-boxes, the sessions' pi home
 * and the base clone are not among them: no session addresses them by a
 * relative path (a session's HOME is the pi home's full path, and a
 * worktree's `.git` names the clone's), and the modules that build them open
 * them by the rule (`operatorDir`, `baseCloneDir`).
 */
export const DAEMON_RUNTIME_DIRS = ["verdict", "digest", "archive", "wt", "commands"] as const;

/**
 * The daemon's other dirs beside its state, which no session addresses by a
 * relative path and `placeDaemonState` links nowhere: the sessions' pi home,
 * which holds the reviewer's model login, and the wake drop-boxes. Opened by
 * the rule alone (`operatorDir`).
 */
export const DAEMON_PRIVATE_DIRS = ["pihome", "inject"] as const;

/** A dir `operatorDir` places: a runtime dir or a private one. A new dir of the
 * daemon's joins one of the two lists, and with it `daemonRootDirs`. */
export type DaemonDirName =
  (typeof DAEMON_RUNTIME_DIRS)[number] | (typeof DAEMON_PRIVATE_DIRS)[number];

/**
 * Every dir a daemon keeps under its root when it runs from a checkout or the
 * image, by its name there: its state (`operatorStateDir`, state.db among it),
 * the `DAEMON_RUNTIME_DIRS` and the `DAEMON_PRIVATE_DIRS` (`operatorDir`), and,
 * named `cloneDir`, the base clone of the reviewed repository (`baseCloneDir`).
 * A model-facing container that mounts such a root hides each
 * (src/tui/companion.ts `daemonCovers`): the pi home holds a credential, and the
 * rest is what the daemon trusts as its own record or runs its sessions on.
 */
export function daemonRootDirs(cloneDir?: string): string[] {
  return [
    DAEMON_STATE_DIR,
    ...DAEMON_RUNTIME_DIRS,
    ...DAEMON_PRIVATE_DIRS,
    ...(cloneDir ? [cloneDir] : []),
  ];
}

/**
 * A runtime dir's name in the daemon home, where its name under the root is
 * already taken there. The daemon home is the daemon's state dir too, whose
 * own `commands/` holds the answer worker's results (`state/commands/<id>/`),
 * so the daemon's command channel, which its sessions write, is
 * `daemon-commands/` there. No write boundary matches the command channel by
 * its name.
 */
const DAEMON_HOME_NAMES: Readonly<Record<string, string>> = { commands: "daemon-commands" };

/**
 * Where one of the daemon's top-level runtime dirs lives, by the rule that
 * places its state (`operatorStateDir`): `<root>/<name>` for a checkout and
 * the image; `<name>` in the daemon home for a package-manager install, never
 * inside the package, which an update replaces with everything in it, and
 * never in the state home. Each keeps its name there (but `commands`,
 * `DAEMON_HOME_NAMES`), so a write boundary that matches a dir by its name
 * (the wake drop-boxes, bash-guard `isDeliverySurface`) matches its real path
 * too. A daemon run from such an install reaches the `DAEMON_RUNTIME_DIRS`
 * through the links `placeDaemonState` makes as well; every other reader
 * opens them here, and the sessions' pi home (`pihome`) is only ever opened
 * here.
 */
export function operatorDir(
  root: string,
  name: DaemonDirName,
  env: InstallEnv & { readonly QCR_IMAGE_TOOL_UID?: string } = process.env,
): string {
  return packageInstall(root, env)
    ? join(daemonHome(env), DAEMON_HOME_NAMES[name] ?? name)
    : join(root, name);
}

/**
 * Where the daemon's base clone of the reviewed repository lives, by the same
 * rule: `<root>/<cloneDir>` for a checkout and the image (the compose file
 * mounts it there), and `clones/<cloneDir>` in the daemon home for a
 * package-manager install, never inside the package. In a directory of its
 * own there, because the clone is named after the repository: one named like
 * a dir the daemon home already holds (`wt`, `verdict`, `commands`, …) would
 * otherwise take that dir. The worktree manager clones here, and the
 * round-integrity check (src/execboundary.ts `roundIntegrityOpts`) watches the
 * git config it reads here. Under a root it is one of the daemon's dirs
 * (`daemonRootDirs`).
 */
export function baseCloneDir(
  root: string,
  cloneDir: string,
  env: InstallEnv & { readonly QCR_IMAGE_TOOL_UID?: string } = process.env,
): string {
  return packageInstall(root, env)
    ? join(daemonHome(env), "clones", cloneDir)
    : join(root, cloneDir);
}

const errCode = (e: unknown): string =>
  typeof (e as { code?: unknown } | null)?.code === "string" ? (e as { code: string }).code : "";

/**
 * Put the daemon's state where every reader opens it (`operatorStateDir`),
 * and its runtime dirs where theirs do (`operatorDir`), and return the state
 * directory. A checkout and the image keep `<root>/state` and the rest,
 * untouched here. A package-manager install keeps them in its daemon home
 * (`daemonHome`); but its sessions write `state/…`, `verdict/…`, `digest/…`
 * and `commands/…` and read `wt/…` relative to their cwd, the app root (the
 * frozen prompts name those paths), and the daemon's own modules address each
 * as `<root>/<name>` too, so each `<root>/<name>` is made a link to its dir in
 * the daemon home: one directory under both names. An update replaces the
 * package directory and the links with it, never what they lead to; the next
 * boot links them again. Refused, never worked around and nothing moved: what
 * an earlier build left in the state home (`earlierLayoutRefusal`), a
 * `<root>/<name>` that is a directory (what a daemon wrote inside the package
 * before), a link to anywhere else, or a package directory the daemon may not
 * write.
 */
export function placeDaemonState(
  root: string,
  env: InstallEnv & { readonly QCR_IMAGE_TOOL_UID?: string } = process.env,
): string {
  const dir = operatorStateDir(root, env);
  if (dir === join(root, "state")) return dir;
  const earlier = earlierLayoutRefusal(root, env);
  if (earlier !== null) throw new DaemonStateRefusal(earlier);
  linkIntoPackage(root, "state", dir);
  for (const name of DAEMON_RUNTIME_DIRS) linkIntoPackage(root, name, operatorDir(root, name, env));
  return dir;
}

/** Does anything (a dangling link too) sit at `path`? */
function present(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

/** What a state home may hold of the daemon's, by the name it has there
 * (the earlier daemon's command channel is `daemon-commands`, as in the
 * daemon home), in the order the refusal names them. The database goes with
 * its WAL and shared-memory files: a database moved without its WAL loses
 * what the WAL holds, and a WAL left beside another database is applied to
 * it. */
const EARLIER_DAEMON_FILES = [
  "state.db",
  "state.db-wal",
  "state.db-shm",
  "status.json",
  "dryrun",
  "verdict",
  "archive",
  "wt",
  "commands",
  "pihome",
  "clones",
] as const;
const STATE_DB_FILES = ["state.db", "state.db-wal", "state.db-shm"] as const;

/**
 * The one line a package-manager install's daemon refuses to start with while
 * the state home holds files of the daemon's, or null. Two earlier builds
 * left them there. The releases 1.1.0 to 1.7.1 had the operator verbs open
 * their state.db (and the record-only gate's `dryrun/`) in the state home, so
 * every such install that ran one meets this on its first boot, though no
 * daemon ran there. A later build put the daemon's own state in the state
 * home (`state.db`, `status.json`, `dryrun/`) and its runtime dirs beside it,
 * under the names they keep in the daemon home, and linked `<root>/state`
 * and the `DAEMON_RUNTIME_DIRS` there. The line is true of both: it says who
 * may have left them, never which. The companion and the scan sandbox mount
 * the state home read-write, so the daemon never starts over them, and
 * nothing is moved for the operator: the line says each move, from its path
 * in the state home to its path in the daemon home, and first each path the
 * daemon home already holds under those names, to set aside (this build's
 * verbs open the daemon home's state.db before the daemon ever starts; a
 * move onto it would replace it, and a WAL beside a moved-in database is
 * applied to it), and each such link to remove (a link is named here, never
 * left to `linkIntoPackage`, whose answer to a link elsewhere is to move
 * what it leads to, here the state home itself). The state home's own dirs
 * (the companion's `commands/`, the scan's) are not among them. Nor are two
 * of the later build's: `digest/`, which the companion's end-of-day sweep
 * writes in the state home too, so it cannot tell that a daemon ran there;
 * and the wake drop-boxes, which only the daemon reads, in its own home now,
 * so a wake left queued there is never delivered. Neither holds a credential
 * or a record the daemon trusts, and a build that ran made its state and its
 * pi home besides, which this line names.
 */
function earlierLayoutRefusal(
  root: string,
  env: InstallEnv & { readonly QCR_IMAGE_TOOL_UID?: string },
): string | null {
  const home = stateHome(env);
  const dh = daemonHome(env);
  const real = (name: string): string => DAEMON_HOME_NAMES[name] ?? name;
  const at = (name: string): string => join(home, real(name));
  const kept = EARLIER_DAEMON_FILES.filter((name) => present(at(name)));
  const linked: Array<[string, string]> = [
    ["state", home],
    ...DAEMON_RUNTIME_DIRS.map((name): [string, string] => [name, at(name)]),
  ];
  const links = linked
    .map(([name, old]) => [join(root, name), old] as const)
    .filter(([link, old]) => {
      try {
        return resolve(dirname(link), readlinkSync(link)) === old;
      } catch {
        return false;
      }
    })
    .map(([link]) => link);
  if (kept.length === 0 && links.length === 0) return null;
  /** A path as the line spells it: a directory with its trailing slash. */
  const spelled = (path: string): string => {
    try {
      return lstatSync(path).isDirectory() ? `${path}/` : path;
    } catch {
      return path;
    }
  };
  const moves = kept.map((name) => {
    const from = spelled(at(name));
    return `${from} to ${join(dh, real(name))}${from.endsWith("/") ? "/" : ""}`;
  });
  // What the daemon home holds already under a name a move lands on: a
  // database moved in takes its WAL and shared-memory names too.
  const landing = new Set(
    kept.flatMap((name) =>
      (STATE_DB_FILES as readonly string[]).includes(name) ? STATE_DB_FILES : [real(name)],
    ),
  );
  const aside = [...landing]
    .map((name) => join(dh, name))
    .filter(present)
    .map(spelled);
  const steps = [
    ...(aside.length > 0
      ? [`first set aside ${aside.join(", ")}, which the daemon home already holds`]
      : []),
    ...(moves.length > 0 ? [`move ${moves.join(", ")}`] : []),
    ...(links.length > 0 ? [`remove the links ${links.join(", ")}`] : []),
  ];
  return (
    `the state home ${home} holds files of the daemon's, which this install keeps in its daemon home ${dh} — ` +
    `an earlier build left them there (its daemon, or, for state.db and dryrun/, the operator verbs of releases 1.1.0 to 1.7.1), ` +
    `and the companion and the scan sandbox mount the state home read-write, so the daemon does not start over them: ` +
    `${steps.join("; ")}; then start again`
  );
}

/** Make `<root>/<name>` a link to `dir` (made first), or find it one already;
 * anything else is a DaemonStateRefusal, and nothing is moved. */
function linkIntoPackage(root: string, name: string, dir: string): void {
  const link = join(root, name);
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
        `${link}: can't link this package's ${name}/ to ${dir}, where this install keeps the daemon's ${name}/ (${errCode(e) || String(e)}) — run the daemon from the release image or a checkout, or from an install this user owns`,
      );
    }
    return;
  }
  if (found.isSymbolicLink()) {
    let target: string | null = null;
    try {
      target = realpathSync(link);
    } catch {
      // a dangling link: not the state home
    }
    if (target !== null && target === realpathSync(dir)) return;
    throw new DaemonStateRefusal(
      `${link} links to ${readlinkSync(link)}, not to ${dir}, where this install keeps the daemon's ${name}/ — move what is there into ${dir}, remove the link, and start again`,
    );
  }
  throw new DaemonStateRefusal(
    `${link} is a directory inside the package, holding what a daemon wrote there before; this install keeps the daemon's ${name}/ in ${dir} — move what it holds there, remove it, and start again`,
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
