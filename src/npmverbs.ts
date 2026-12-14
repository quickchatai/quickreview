// The verbs an npm install of qcr adds beside the app's: `qcr login`,
// `qcr pi` and `qcr update`. Each runs the pinned pi or a package manager and
// nothing else: no state, no SQLite, no config beyond the homes.
//
//   qcr login [provider]  pi's own /login, in the pinned pi (src/picli.ts),
//                         into the user's pi agent dir. pi's UI is the flow:
//                         qcr types /login for the person and steps aside.
//                         When auto-review's refresher holds that login, it
//                         is paused first and released after, as the home's
//                         re-login does (src/loginrefresh/handover.ts). Any
//                         provider pi offers works, and after a login the
//                         verb says which model reviews now run on, in the
//                         line `qcr model` and a review's preview use, once
//                         the refresher it paused has resumed. A named
//                         provider succeeds only with that provider's login
//                         in the store, and a pi stopped by a signal never.
//   qcr pi [args]         the pinned pi with the qcr plugin preloaded
//                         (`-e <the plugin package's dir>`) and the app's
//                         own /selfimprove beside it (`-e` its shim,
//                         `APP_PI_EXTENSIONS`), args passed on.
//   qcr update            the package manager that installed qcr (npm, pnpm or
//                         bun) updates it globally. The release image keeps its
//                         own route (a release), and a checkout its git.
//
// Everything effectful is injected, so tests drive each verb with fakes;
// `npmVerbDeps()` is the real assembly.
import { spawn, spawnSync, type SpawnSyncOptions } from "node:child_process";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { delimiter, join } from "node:path";
import { loginSummary } from "@quickchatai/pi-quickreview/src/engine/auth.js";
import type { ModelRoute } from "@quickchatai/pi-quickreview/src/modelroute.js";
import { pluginPackageDir } from "./coreext.js";
import { detectInstall, type Installer } from "./installkind.js";
import type { RefresherHold } from "./loginrefresh/handover.js";
import type { ModelCliJson } from "./modelcli.js";
import { piAgentDir } from "./piagentdir.js";
import { piCliPath } from "./picli.js";

/** The npm package this CLI is published as. */
export const CLI_PACKAGE = "@quickchatai/quickreview";
// The plugin package and where it is installed live in a leaf of their own, so
// the session manager can find the core's extension files without these verbs.
export { PLUGIN_PACKAGE, pluginPackageDir } from "./coreext.js";
// How this qcr was installed lives in a leaf of its own, so the daemon can ask
// it (src/runhost.ts) without reaching the login verbs below.
export { IMAGE_APP_ROOT, detectInstall, type InstallKind, type Installer } from "./installkind.js";
/** The command that updates the CLI globally with `installer`. The plugin is
 * a dependency at the CLI's exact version, so it moves with it. */
export function updateCommand(installer: Installer, pkg: string = CLI_PACKAGE): string[] {
  const spec = `${pkg}@latest`;
  switch (installer) {
    case "npm":
      return ["npm", "install", "-g", spec];
    case "pnpm":
      return ["pnpm", "add", "-g", spec];
    case "bun":
      return ["bun", "add", "-g", spec];
  }
}

// pi's agent dir lives in a leaf of its own, so the home reads the same rule
// without these verbs.
export { piAgentDir };

/** The providers pi holds a credential for in `agentDir`, from its auth.json;
 * empty when there is none or it cannot be read. Never a token. */
export function loggedInProviders(agentDir: string): string[] {
  try {
    return Object.keys(loginSummary(readFileSync(join(agentDir, "auth.json"), "utf8")));
  } catch {
    return [];
  }
}

/** Is `cmd` an executable on `path`? */
export function onPath(cmd: string, path: string | undefined): boolean {
  for (const dir of (path ?? "").split(delimiter)) {
    if (dir === "") continue;
    if (existsSync(join(dir, cmd))) return true;
  }
  return false;
}

export interface NpmVerbDeps {
  env: Readonly<Record<string, string | undefined>>;
  /** The CLI package's root (src/config.ts `sandboxRoot`). */
  pkgRoot: string;
  /** The pinned pi's CLI entry (src/picli.ts `piCliPath`). */
  piCli: () => string;
  /** The plugin package's directory (`pluginPackageDir`). */
  pluginDir: () => string;
  /** Run a child with the terminal handed over; its exit code (null: signalled). */
  run: (
    cmd: string,
    args: readonly string[],
    opts: { env?: NodeJS.ProcessEnv },
  ) => { status: number | null; error?: Error };
  /** `run`, without blocking this process while the child is open: `qcr
   * login`'s hold on the refresher renews its pause on a timer meanwhile
   * (src/loginrefresh/handover.ts), and a timer cannot fire under spawnSync. */
  runInteractive: (
    cmd: string,
    args: readonly string[],
    opts: { env?: NodeJS.ProcessEnv },
  ) => Promise<{ status: number | null; error?: Error }>;
  /** Is this an interactive terminal (stdin and stdout)? */
  interactive: boolean;
  out: (line: string) => void;
  err: (line: string) => void;
  /** `node`: the pinned pi's entry is a script, run by this node. */
  execPath: string;
  /** Pause auto-review's login refresher of `agentDir` for a login, when one
   * runs (src/loginrefresh/handover.ts `holdRefresher`). */
  holdLogin: (agentDir: string) => Promise<RefresherHold>;
  /** The model reviews run on here, in the lines a person reads once
   * (`model: ...`, then the route's notices), or that there is none and why.
   * Said after a login. Absent: nothing is said. */
  routeLines?: () => Promise<string[]>;
}

export function npmVerbDeps(pkgRoot: string): NpmVerbDeps {
  return {
    env: process.env,
    pkgRoot,
    piCli: () => piCliPath(),
    pluginDir: () => pluginPackageDir(),
    run: (cmd, args, opts) => {
      const o: SpawnSyncOptions = { stdio: "inherit", ...(opts.env ? { env: opts.env } : {}) };
      const r = spawnSync(cmd, [...args], o);
      return { status: r.status, ...(r.error ? { error: r.error } : {}) };
    },
    runInteractive: (cmd, args, opts) =>
      new Promise((resolve) => {
        try {
          const child = spawn(cmd, [...args], {
            stdio: "inherit",
            ...(opts.env ? { env: opts.env } : {}),
          });
          child.once("error", (error) => resolve({ status: null, error }));
          child.once("exit", (status) => resolve({ status }));
        } catch (error) {
          resolve({
            status: null,
            error: error instanceof Error ? error : new Error(String(error)),
          });
        }
      }),
    interactive: Boolean(process.stdin.isTTY && process.stdout.isTTY),
    out: (l) => console.log(l),
    err: (l) => console.error(l),
    execPath: process.execPath,
    holdLogin: async (agentDir) => {
      const { holdRefresher } = await import("./loginrefresh/handover.js");
      return holdRefresher(agentDir);
    },
    // What `qcr model` resolves, said in the route's one line: the same
    // borrow, the same model environment and the same rule.
    routeLines: async () => {
      const [{ runModelCli }, { routeNoticeLines }] = await Promise.all([
        import("./modelcli.js"),
        import("@quickchatai/pi-quickreview/src/modelroute.js"),
      ]);
      const printed: string[] = [];
      await runModelCli([], true, process.env, { out: (l) => printed.push(l), err: () => {} });
      return loginRouteLines(printed[0], (route) => routeNoticeLines(route, "app"));
    },
  };
}

/**
 * What `qcr login` says about the model, from the one line `qcr model --json`
 * printed. A route is its own lines (`said`); a refusal is `model: none` and
 * the refusal's words. Anything else says nothing: the route could not be
 * read (a config that does not load, a login file that does not parse, no
 * line at all), and what was not read is not "none".
 */
export function loginRouteLines(
  printed: string | undefined,
  said: (route: ModelRoute) => string[],
): string[] {
  let state: Partial<ModelCliJson> | null;
  try {
    state = JSON.parse(printed ?? "null") as Partial<ModelCliJson> | null;
  } catch {
    return [];
  }
  if (state === null || typeof state !== "object") return [];
  if (state.route) return said(state.route);
  return typeof state.refusal?.text === "string" ? ["model: none", state.refusal.text] : [];
}

/** The app's own extensions `qcr pi` loads beside the plugin, as paths under
 * the CLI package's root: the commands that are the app's, not the plugin's
 * (ADR 0001). */
export const APP_PI_EXTENSIONS: readonly string[] = ["extensions/cli/selfimprove.ts"];

/** `qcr pi [args]`: the pinned pi with the plugin and the app's own
 * extensions preloaded; pi's exit code. */
export function cmdPi(args: readonly string[], deps: NpmVerbDeps): number {
  let pi: string;
  let plugin: string;
  try {
    pi = deps.piCli();
    plugin = deps.pluginDir();
  } catch (err) {
    deps.err(`qcr pi: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }
  const app = APP_PI_EXTENSIONS.flatMap((e) => ["-e", join(deps.pkgRoot, e)]);
  const r = deps.run(deps.execPath, [pi, "-e", plugin, ...app, ...args], {});
  if (r.error) {
    deps.err(`qcr pi: pi could not start: ${r.error.message}`);
    return 1;
  }
  return r.status ?? 1;
}

export const LOGIN_USAGE = "usage: qcr login [provider]";

/** `qcr login [provider]`: pi's own /login in the pinned pi. With tmux, qcr
 * starts pi in a tmux session and types /login for the person (the companion's
 * `qcr scan login` route, src/pilogin.ts `loginInPi`); without it, pi opens
 * and the person types /login. Either way the login lands in pi's agent dir,
 * where every review reads it. */
export async function cmdLogin(args: readonly string[], deps: NpmVerbDeps): Promise<number> {
  if (args.length > 1 || args.some((a) => a.startsWith("-") && a !== "--help" && a !== "-h")) {
    deps.err(LOGIN_USAGE);
    return 2;
  }
  if (args[0] === "--help" || args[0] === "-h") {
    deps.out(
      [
        LOGIN_USAGE,
        "",
        "qcr login [provider]   log in with pi's own /login",
        "  Any provider pi offers works: the review runs on the login you have.",
        "  With several, `qcr model` shows which one runs and `qcr model use <provider>` changes it.",
        "",
        "pi's own /login opens in the pi qcr runs on, and the login is kept in pi's agent dir",
        "($PI_CODING_AGENT_DIR, default ~/.pi/agent), where every review reads it. A provider's",
        "API key in the environment counts as well, with no login at all.",
      ].join("\n"),
    );
    return 0;
  }
  const provider = args[0];
  if (provider !== undefined && !/^[A-Za-z0-9._-]+$/.test(provider)) {
    deps.err(`qcr login: ${JSON.stringify(provider)} is not a provider name`);
    return 2;
  }
  if (!deps.interactive) {
    deps.err("qcr login is interactive: run it in a terminal");
    return 1;
  }
  let pi: string;
  try {
    pi = deps.piCli();
  } catch (err) {
    deps.err(`qcr login: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }
  const agentDir = piAgentDir(deps.env);
  // The refresher first, when one runs: a refresh that read the old grant and
  // lands after the login would write it back over the new one.
  const hold = await deps.holdLogin(agentDir);
  if (!hold.ok) {
    deps.err(`qcr login: ${hold.why}; nothing was changed.`);
    return 1;
  }
  if (hold.held) deps.out("qcr login: auto-review's login refresher is paused while you log in.");
  let end: LoginEnd;
  try {
    end = await runLogin(provider, pi, agentDir, deps);
  } finally {
    hold.release();
  }
  if (end.login) await sayRoute(hold, deps);
  return end.code;
}

/** How pi's login ended: the verb's exit code, and whether a login is there
 * to say the route of. */
interface LoginEnd {
  code: number;
  login: boolean;
}

/**
 * Which model reviews run on now, said once the hold is released and the
 * refresher has looked at the login again: while this login held it paused,
 * its status file says it renews nothing, and the route would be judged as if
 * no refresher kept the login. The login is made whatever this says, so a
 * route that cannot be read (or a refresher that has not resumed) costs the
 * verb nothing: `qcr model` says it.
 */
async function sayRoute(hold: { resumed(): Promise<boolean> }, deps: NpmVerbDeps): Promise<void> {
  if (!deps.routeLines) return;
  if (!(await hold.resumed())) {
    deps.out(
      "qcr login: auto-review's login refresher has not resumed yet; `qcr model` says which model reviews run on.",
    );
    return;
  }
  try {
    for (const line of await deps.routeLines()) deps.out(line);
  } catch {
    // nothing to add
  }
}

async function runLogin(
  provider: string | undefined,
  pi: string,
  agentDir: string,
  deps: NpmVerbDeps,
): Promise<LoginEnd> {
  const failed: LoginEnd = { code: 1, login: false };
  const before = loggedInProviders(agentDir);
  let status: number | null;
  if (onPath("tmux", deps.env["PATH"])) {
    const { loginInPi } = await import("./pilogin.js");
    let argv: string[];
    try {
      // The agent dir rides pi's own command line: a tmux server already
      // running would start pi in ITS environment, and pi would sign in
      // somewhere other than the dir paused above and read below.
      argv = loginInPi(provider, pi, agentDir);
    } catch (err) {
      deps.err(
        err instanceof Error ? err.message.replace(/^scan login/, "qcr login") : String(err),
      );
      return failed;
    }
    deps.out(`qcr login: opening pi with /login (pi's agent dir ${agentDir}); quit pi when done.`);
    // Inside tmux already: the login session is a session of its own, not nested.
    const env: NodeJS.ProcessEnv = { ...deps.env };
    delete env["TMUX"];
    // Awaited, never run under spawnSync: the hold renews its pause meanwhile.
    const r = await deps.runInteractive(argv[0]!, argv.slice(1), { env });
    if (r.error) {
      deps.err(`qcr login: tmux could not start: ${r.error.message}`);
      return failed;
    }
    status = r.status;
  } else {
    deps.out(
      `qcr login: opening pi — type /login${provider ? ` ${provider}` : ""} and pick your provider, then quit pi (the login lands in ${agentDir}).`,
    );
    // --no-approve as on the tmux route (src/pilogin.ts): a login needs
    // nothing from this folder, so pi neither asks to trust it nor trusts it.
    const r = await deps.runInteractive(deps.execPath, [pi, "--no-approve"], {});
    if (r.error) {
      deps.err(`qcr login: pi could not start: ${r.error.message}`);
      return failed;
    }
    status = r.status;
  }
  const after = loggedInProviders(agentDir);
  const added = after.filter((p) => !before.includes(p));
  // A pi stopped by a signal never quit: whatever the store holds, an
  // earlier login's or one half made, is not this login's success.
  if (status === null) {
    deps.err(
      added.length > 0
        ? `qcr login: pi was stopped before it quit; it had saved a login for ${added.join(", ")} in ${agentDir}, which \`qcr model\` can check.`
        : `qcr login: pi was stopped before it quit, and no new login was saved; run qcr login again to log in.`,
    );
    return failed;
  }
  if (after.length === 0) {
    deps.err(`qcr login: pi holds no login in ${agentDir} yet; run qcr login again to log in.`);
    return failed;
  }
  // A named provider is the login asked for: another provider's credential in
  // the store is not it. pi matches the name in any case (provider-matching).
  if (provider !== undefined && !after.some((p) => p.toLowerCase() === provider.toLowerCase())) {
    deps.err(
      `qcr login: pi holds no ${provider} login in ${agentDir} (it holds ${after.join(", ")}); run qcr login ${provider} again to log in.`,
    );
    return failed;
  }
  deps.out(
    added.length > 0
      ? `qcr login: logged in to ${added.join(", ")} (pi's agent dir ${agentDir}).`
      : `qcr login: pi holds logins for ${after.join(", ")} (pi's agent dir ${agentDir}).`,
  );
  return { code: status, login: true };
}

/** `qcr update`: the package manager that installed qcr updates it. A local
 * (project) install, a checkout and the release image each say how they
 * update instead; nothing runs. */
export function cmdUpdate(args: readonly string[], deps: NpmVerbDeps): number {
  if (args.length > 0) {
    deps.err("usage: qcr update");
    return 2;
  }
  let root = deps.pkgRoot;
  try {
    root = realpathSync(root);
  } catch {
    // an unresolvable root is judged as given
  }
  const install = detectInstall(root, deps.env);
  switch (install.kind) {
    case "image":
      deps.err(
        "qcr update: this is the release image, which updates as a release, never in place.",
      );
      return 1;
    case "checkout":
      deps.err(
        `qcr update: this qcr runs from a checkout (${install.root}): update it with git pull, then npm run build.`,
      );
      return 1;
    case "local":
      deps.err(
        `qcr update: this qcr is a dependency of a project: update it there (in ${install.project}), with ${install.installer} (${updateCommand(install.installer).join(" ").replace(" -g", "")}).`,
      );
      return 1;
    case "global": {
      const argv = updateCommand(install.installer);
      deps.out(`qcr update: ${argv.join(" ")}`);
      const r = deps.run(argv[0]!, argv.slice(1), {});
      if (r.error) {
        deps.err(`qcr update: ${install.installer} could not start: ${r.error.message}`);
        return 1;
      }
      if (r.status === 0)
        deps.out(
          "qcr update: done. The pi plugin inside pi updates with pi (`pi update`), if you installed it there.",
        );
      return r.status ?? 1;
    }
  }
}
