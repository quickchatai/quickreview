// The pane's side of a takeover: what runs inside tmux `takeover-pr-<n>`.
//
// The daemon (src/takeover.ts) starts
//
//     node dist/src/ipc/launcher.js <launch-file> -- node dist/src/takeoverpi.js <spec-file>
//
// so this process already holds the takeover's IPC capability on fd 3 (the
// launcher claimed it). It then
//
//   1. reads the spec file the daemon wrote (0600, no secret) and removes it;
//   2. makes the pi its OWN agent dir: the owner's login BORROWED as a
//      refresh-blanked copy (packages/pi-plugin/src/engine/auth.ts), never the refresher's file
//      and never a write to it, plus the model and settings files. The pi cannot
//      refresh, so it can neither rotate the grant nor hold a file the refresher
//      reads; the copy is refused when its token would expire inside the lease's
//      idle window;
//   3. runs interactive pi on the PR's REAL session JSONL (`--session`, which
//      appends: not a fork) in the production tree's root even when the JSONL's
//      header names the legacy tree (src/picwd.ts), with bash-guard (its takeover policy blocks the post
//      scripts), the read tools and bash, and no write tools. The bash is the
//      pane's (extensions/pane-bash.ts): its commands get the reviewer's
//      allowlist of the pi's env, as the bot's own session's bash does, never
//      the model env the pi is started on. `--model` is
//      passed only for a model the config pins: with none, pi resumes the
//      session on the model it last ran on, which is the one the worker's
//      route resolved. The login route (extensions/login-route.ts) rides
//      along with its prompt off: a session whose model has no credential in
//      the borrowed copy is moved by the route's rule, and one with no route
//      at all is told why, never offered a `/login` the copy would lose;
//   4. returns pi's exit code. The tmux session ends with this process, and the
//      daemon's sweep frees the lease.
//
// The pi runs as the separate tool uid where the image has one, as a debug
// round's does. The env it gets is an allowlist: no GitHub token of any name.
// The model environment (the secrets dir's `model-env/`, src/modelenv.ts) is
// read here, in the pane's own process, from the directory the spec's env
// names: the spec file holds the path and never a value. With one, an owner
// with no stored login is no refusal: the pi runs on the key. The key is the
// pi's alone: its credential lookup reads it, and the model's bash does not
// (`PANE_BASH_ALLOWLIST`).
import { spawn } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  unlinkSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { GITHUB_TOKEN_ENVS } from "@quickchatai/pi-quickreview/src/envstrip.js";
import { MODEL_CHOICE_FILE } from "@quickchatai/pi-quickreview/src/modelchoice.js";
import { piModelFlags } from "./config.js";
import { CAP_FD_INDEX } from "./ipc/capability.js";
import { modelEnvFrom } from "./modelenv.js";
import {
  PI_REFRESH_MARGIN_MS,
  ENGINE_AUTH_WORDS,
  copyPiAuth,
  loginSummary,
  readOwnerAuth,
  specProvider,
} from "@quickchatai/pi-quickreview/src/engine/auth.js";
import {
  TOOL_UMASK,
  checkToolUid,
  shareWithToolGroup,
  toolIsolation,
  toolUidEnv,
} from "@quickchatai/pi-quickreview/src/engine/tooluid.js";
import { takeoverSession, type TakeoverSpec } from "./takeover.js";

/** The env names the pane's pi may inherit. Everything else is dropped. */
export const TAKEOVER_ENV_ALLOW: readonly string[] = [
  "PATH",
  "HOME",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TZ",
  "TMPDIR",
  "TERM",
  "COLORTERM",
  "NODE_EXTRA_CA_CERTS",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "NO_PROXY",
  "http_proxy",
  "https_proxy",
  "no_proxy",
  "QCR_TOOL_UID",
  "QCR_TOOL_GID",
  "QCR_TOOL_UID_REQUIRED",
  "QCR_ALLOW_SHARED_TOOL_UID",
  // The capability fd's index: the launcher sets it, the post shims read it.
  "QCR_IPC_CAP_FD",
];

/** The agent-dir files the pi needs besides the login: copied, not linked.
 * `models-store.json` is the catalog pi learned since its build: a route
 * resolved in the pane reads the same models the owner's pi does. */
const AGENT_FILES = ["models.json", "models-store.json", "settings.json"] as const;

/** The files kept beside the login, wherever that is: the remembered model
 * choice, so a route resolved in the pane is the owner's. Copied, and the
 * copy is the pane's own: nothing it writes there goes back to the owner. */
const LOGIN_FILES = [MODEL_CHOICE_FILE] as const;

/** Read the spec the daemon wrote and remove the file. Throws on anything that is
 * not a v1 takeover spec. */
export function readTakeoverSpec(file: string): TakeoverSpec {
  const raw = JSON.parse(readFileSync(file, "utf8")) as Partial<TakeoverSpec> | null;
  try {
    unlinkSync(file);
  } catch {
    /* removed by someone else */
  }
  if (
    !raw ||
    raw.v !== 1 ||
    typeof raw.pr !== "number" ||
    raw.session !== takeoverSession(raw.pr) ||
    typeof raw.session_file !== "string" ||
    typeof raw.agent_dir !== "string" ||
    (raw.login_dir !== undefined && typeof raw.login_dir !== "string") ||
    typeof raw.borrow_dir !== "string" ||
    typeof raw.model !== "string" ||
    typeof raw.cwd !== "string" ||
    typeof raw.idle_ms !== "number" ||
    !Array.isArray(raw.extensions) ||
    typeof raw.env !== "object" ||
    raw.env === null
  )
    throw new Error("not a takeover spec");
  return raw as TakeoverSpec;
}

/** The login route's env shim under the production tree `root`. A pane's pi
 * loads it after the daemon's own extensions (bash-guard stays first). */
export function loginRouteExtension(root: string): string {
  return join(root, "extensions", "cli", "login-route.ts");
}

/** The pane-bash shim under the production tree `root`: pi's bash in its own
 * place, whose commands get the allowlist `PANE_BASH_ALLOWLIST` names
 * (extensions/pane-bash.ts). After bash-guard, which judges every bash call
 * whichever tool runs it. */
export function paneBashExtension(root: string): string {
  return join(root, "extensions", "cli", "pane-bash.ts");
}

/** What a pane's pi tells its bash (extensions/pane-bash.ts `bashAllowOf`): the
 * reviewer's allowlist, the one the bot's main session's bash has
 * (packages/pi-plugin/src/engine/bashenv.ts BOT_BASH_ENV_ALLOW). The pi's own env
 * carries the model env for its credential lookup; the model's commands get the
 * routing, the memory identity and the basics of it, never a key. A debug round's
 * pane builds on this env (src/debugroundpi.ts), and its debug extension reads the
 * same name. */
export const PANE_BASH_ALLOWLIST = { QCR_DEBUG_BASH_ALLOWLIST: "bot" } as const;

/** The name the login route's shim reads, and the value that says "this pi
 * runs on a borrowed copy of a login": no `/login` is opened or prefilled. */
export const LOGIN_OPEN_ENV = "QCR_LOGIN_OPEN";
export const LOGIN_OPEN_BORROWED = "none";

/** The name a session's env gives the secrets dir under (src/sessions.ts
 * `buildEnv`): a path, which is all a spec file holds of the model env. */
export const SECRETS_DIR_ENV = "QCR_SECRETS_DIR";

/** The model environment a pane's pi is given: the one loader's read of the
 * secrets dir the spec's env names, made in the pane's process. No directory
 * named: none. */
export function paneModelEnv(spec: Pick<TakeoverSpec, "env">): Record<string, string> {
  const dir = spec.env[SECRETS_DIR_ENV];
  return dir ? modelEnvFrom(dir) : {};
}

/**
 * Which of the owner's logins a pane's copy takes, and is judged by: every
 * login that lasts the pane's window. One that does not is left out, never a
 * refusal: it is another provider's, and the pi the pane starts runs on the
 * session's model or the route's (the login route's step says so, in the
 * pane, when no model is left usable). Two logins still refuse the pane, by
 * being kept in the list the copy checks: the one the pinned model is on, and
 * the last one there is when the pi is handed no key either (`undefined`: the
 * whole file, as a copy with no list judges it).
 */
export function paneLogins(
  raw: string,
  o: { needMs: number; now: number; pin: string | null; keyed: boolean },
): string[] | undefined {
  const lasting: string[] = [];
  const short: string[] = [];
  for (const [provider, login] of Object.entries(loginSummary(raw)))
    (login.expires !== null && login.expires < o.now + o.needMs ? short : lasting).push(provider);
  if (lasting.length === 0 && !o.keyed) return undefined;
  return o.pin !== null && short.includes(o.pin) ? [...lasting, o.pin] : lasting;
}

/**
 * The pi's own agent dir: the owner's login borrowed as a refresh-blanked copy
 * (0600; the logins that last the lease's idle window plus pi's refresh margin,
 * `paneLogins`, refused when the pinned model's own would not), the model and
 * settings files, and the remembered model choice from beside the login.
 * Nothing is written to the owner's dir.
 *
 * `keyed` says the pi is handed a model environment: an owner with no stored
 * login is then an empty login (the agent dir holds no auth file), not a
 * refusal. A login that is there is borrowed, and checked, as ever.
 */
export function prepareBorrowedAgent(
  spec: Pick<TakeoverSpec, "agent_dir" | "login_dir" | "borrow_dir" | "idle_ms"> &
    Partial<Pick<TakeoverSpec, "model">>,
  now?: () => number,
  keyed = false,
): { expiresAt: number | null } {
  const loginDir = spec.login_dir ?? spec.agent_dir;
  const authFile = join(loginDir, "auth.json");
  let expiresAt: number | null = null;
  if (keyed && !existsSync(authFile)) {
    mkdirSync(spec.borrow_dir, { recursive: true, mode: 0o700 });
    // An earlier borrow's copy is not this owner's login any more.
    rmSync(join(spec.borrow_dir, "auth.json"), { force: true });
  } else {
    const needMs = spec.idle_ms + PI_REFRESH_MARGIN_MS;
    // No file: the copy below says so, in the owner's words.
    const providers = existsSync(authFile)
      ? paneLogins(readOwnerAuth(authFile), {
          needMs,
          now: (now ?? Date.now)(),
          pin: specProvider(spec.model ?? ""),
          keyed,
        })
      : undefined;
    ({ expiresAt } = copyPiAuth({
      srcDir: loginDir,
      dstDir: spec.borrow_dir,
      needMs,
      words: ENGINE_AUTH_WORDS,
      ...(now ? { now } : {}),
      ...(providers ? { providers } : {}),
    }));
  }
  const copy = (srcDir: string, name: string): void => {
    const from = join(srcDir, name);
    const to = join(spec.borrow_dir, name);
    // The borrow dir outlives one takeover: a source the owner has since
    // removed leaves no stale copy to be honoured.
    if (!existsSync(from)) {
      rmSync(to, { force: true });
      return;
    }
    copyFileSync(from, to);
    chmodSync(to, 0o600);
  };
  for (const name of AGENT_FILES) copy(spec.agent_dir, name);
  for (const name of LOGIN_FILES) copy(spec.login_dir ?? spec.agent_dir, name);
  return { expiresAt };
}

/** The entry that runs pi's CLI in its own cwd (src/picwd.ts), beside this file. */
export const PICWD_MAIN = fileURLToPath(new URL("./picwd.js", import.meta.url));

/** How a pane starts its pi: pi's own CLI through src/picwd.ts, so a session the
 * legacy bot wrote (its header names the legacy tree) still runs its tools in the
 * pane's cwd, the production tree's root, where bash-guard sanctions the scripts.
 * An explicit `piBin` (a test's or a dev's own pi) is started as given. Pure. */
export function paneLaunch(
  piArgv: string[],
  piBin?: string,
  node: string = process.execPath,
): { bin: string; argv: string[] } {
  return piBin !== undefined
    ? { bin: piBin, argv: piArgv }
    : { bin: node, argv: [PICWD_MAIN, ...piArgv] };
}

/** pi's argv for a takeover. Pure. */
export function takeoverArgv(spec: TakeoverSpec): string[] {
  return [
    // Pre-trust the cwd's project resources: the modal would stall the pane.
    "--approve",
    // pi discovers no extension or skill of its own.
    "-ne",
    "-ns",
    // Only a pin: with none, the session resumes on the model it last ran on.
    ...piModelFlags(spec.model),
    // The PR's real session, written to (not forked).
    "--session",
    spec.session_file,
    "--tools",
    spec.tools,
    ...(spec.system_prompt_file ? ["--system-prompt", spec.system_prompt_file] : []),
    ...[...spec.extensions, paneBashExtension(spec.root), loginRouteExtension(spec.root)].flatMap(
      (e) => ["--extension", e],
    ),
    "--name",
    spec.session,
  ];
}

/** The env the pi is started with: the model environment (`paneModelEnv`; it
 * goes in first, so no name below is ever replaced by one of its), the
 * allowlisted part of the pane's env, then the daemon's spec env, then the
 * agent dir, the login route's word that the login is a borrowed copy, and the
 * bash's word that its commands get the reviewer's allowlist of this env. No
 * GitHub token of any name. */
export function takeoverEnv(
  base: Readonly<Record<string, string | undefined>>,
  spec: Pick<TakeoverSpec, "env" | "borrow_dir">,
  modelEnv: Readonly<Record<string, string>> = {},
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...modelEnv };
  for (const name of TAKEOVER_ENV_ALLOW) if (base[name] !== undefined) env[name] = base[name];
  Object.assign(env, spec.env);
  env["PI_CODING_AGENT_DIR"] = spec.borrow_dir;
  env[LOGIN_OPEN_ENV] = LOGIN_OPEN_BORROWED;
  Object.assign(env, PANE_BASH_ALLOWLIST);
  for (const name of GITHUB_TOKEN_ENVS) delete env[name];
  return env;
}

export interface TakeoverRunDeps {
  piBin?: string;
  env?: Readonly<Record<string, string | undefined>>;
  now?: () => number;
  /** Runs pi on the terminal with the capability fd inherited; resolves its exit
   * code. Omitted: a child with the terminal's stdio. */
  run?: (cmd: {
    bin: string;
    args: string[];
    cwd: string;
    env: NodeJS.ProcessEnv;
  }) => Promise<number>;
  log?: (line: string) => void;
}

export function onTerminal(cmd: {
  bin: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
}): Promise<number> {
  return new Promise((resolve) => {
    // stdio[3] is the capability fd the launcher passed to this process.
    const child = spawn(cmd.bin, cmd.args, {
      cwd: cmd.cwd,
      env: cmd.env,
      stdio: ["inherit", "inherit", "inherit", CAP_FD_INDEX],
    });
    // The terminal's ^C reaches pi and this process alike; pi decides what it means.
    const ignore = (): void => {};
    const forward = (sig: NodeJS.Signals) => () => child.kill(sig);
    const relays: Array<[NodeJS.Signals, () => void]> = [
      ["SIGINT", ignore],
      ["SIGTERM", forward("SIGTERM")],
      ["SIGHUP", forward("SIGHUP")],
    ];
    for (const [sig, fn] of relays) process.on(sig, fn);
    const done = (code: number): void => {
      for (const [sig, fn] of relays) process.off(sig, fn);
      resolve(code);
    };
    child.on("error", (e) => {
      console.error(`could not start ${cmd.bin}: ${e.message}`);
      done(1);
    });
    child.on("close", (code) => done(code ?? 1));
  });
}

/** Run the takeover the spec describes; resolves pi's exit code. A login that
 * cannot be borrowed is a one-line failure and no pi: the pane ends, and the
 * daemon's sweep frees the lease. */
export async function runTakeover(specFile: string, deps: TakeoverRunDeps = {}): Promise<number> {
  const log = deps.log ?? ((line: string) => console.error(line));
  const procEnv = deps.env ?? process.env;
  let spec: TakeoverSpec;
  try {
    spec = readTakeoverSpec(specFile);
  } catch (e) {
    log(`takeover: ${(e as Error).message}`);
    return 2;
  }
  const modelEnv = paneModelEnv(spec);
  try {
    // The pi's bash runs in pi's uid: where the image asks for a separate tool uid
    // the pi is started as that uid (below); where it asked and could not arrange
    // it, there is no takeover.
    checkToolUid(procEnv, {
      what: "a takeover in pi",
      instead: "none; the image must arrange the tool uid",
      isolated: true,
    });
    prepareBorrowedAgent(spec, deps.now, Object.keys(modelEnv).length > 0);
  } catch (e) {
    log(`takeover: ${(e as Error).message}`);
    return 3;
  }
  const env = takeoverEnv(procEnv, spec, modelEnv);
  const pi = paneLaunch(takeoverArgv(spec), deps.piBin ?? spec.pi_bin);
  const launch = toolIsolation(pi.bin, pi.argv, procEnv);
  if ("refused" in launch) {
    log(`takeover: ${launch.refused}`);
    return 3;
  }
  // The pi, as the tool uid, reads the agent dir the run uid made private, and
  // appends to the PR's JSONL, which the run uid's worker wrote. What it
  // writes stays group-writable for the worker of the next round.
  const isolated = launch.isolated;
  if (isolated) {
    shareWithToolGroup(spec.borrow_dir);
    shareWithToolGroup(dirname(spec.session_file));
    process.umask(TOOL_UMASK);
  }
  return (deps.run ?? onTerminal)({
    bin: launch.bin,
    args: launch.argv,
    cwd: spec.cwd,
    env: isolated ? toolUidEnv(env) : env,
  });
}

// Run only as the entry point, not when a test imports runTakeover.
if (process.argv[1]?.endsWith("takeoverpi.js")) {
  const file = process.argv[2];
  if (!file) {
    console.error("usage: takeoverpi <spec-file>");
    process.exit(2);
  }
  void runTakeover(file).then((code) => process.exit(code));
}
