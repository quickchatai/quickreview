// The scan sandbox: where `qcr scan start` (and `stage2 start`) drives a run
// when `[scan] sandbox = "docker"` — the default. Instead of a detached host
// process, the launch runs the same `qcr scan … --foreground` driver in a
// throwaway container (`docker run --rm`) from the scan sandbox image, which
// carries the built app at /opt/qcr (docker/companion/Dockerfile; the local
// companion is now the release image, so this image is the scan's
// alone, `qcr-scan` by default). The
// container sees only what a scan needs:
//
//   the reviewed repo         /reviewed-repo         read-only
//   (a worktree's git dir     at its own host path   read-only)
//   the install's state home  /qcr-state             read-write — the run
//                             record, findings, ledger, transcripts, lease,
//                             stop channel and driver log stay on the host,
//                             so every other `qcr scan` verb reads them there
//   the companion's pi agent  /pi-agent-src          read-only (its sessions
//   dir (its login)                                  hidden under a tmpfs)
//   the scan's pi home        /home/companion/.pi    a tmpfs, private to the run
//   a copy of the live config /qcr-config/live       read-only
//   the repo profiles         /qcr-config/profiles   read-only
//
// The login is the companion's: one login, refreshed by the companion alone.
// Before every case the driver copies its auth.json into the tmpfs pi home
// with the refresh token neutralised (packages/pi-plugin/src/engine/auth.ts), so the scan never
// refreshes and never writes anything the companion reads; a case the access
// token would not outlive is refused.
//
// No /workspace, no ssh, no tracker, no GitHub token, no evidence. The network
// is unrestricted (the model provider), and the memory wiring is the
// companion's own (its docker network and key file), so the run's memory
// notes are written as they are from the companion.
//
// The started handshake: the driver inside writes its start outcome to a
// file in the state home named by its env (`writeStartedFile`); the launch
// polls for it, watching the container, and gives up after the same bound as
// a host launch — removing the container. A run ends with the container
// (`--rm`); `qcr scan stop` reaches it through the stop channel, and a
// container that dies lets the driver lease lapse, as a host driver does.
//
// Before any of that, the image's build stamp must be the checkout's
// (src/appstamp.ts): a container never drives a scan with other code.
//
// The model. The login a sandboxed scan runs on is in the companion's pi
// home, which the host does not read. So a plan made on the host asks the
// image which model a scan there runs on (`askOnLogin`): one module script,
// over the same read-only login mounts and env a scan container's driver
// gets, with no network and nothing else mounted. The driver inside resolves
// the same route by the same function when the run starts, and the plan's
// key holds only when the two agree.
//
// This launch is the clone route's (the operator's TUI and companion). A scan
// started through the host wrapper (scripts/qcr-host.sh, docs/host-wrapper.md)
// never gets here: the wrapper's per-call release-image container IS the
// sandbox, so it sets IN_SANDBOX_ENV and `--foreground`, and the driver runs in
// that container with no docker of its own.
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { writeAtomic } from "./channelfs.js";
import { loginInPi } from "./pilogin.js";
import { piCliIn, piCliPath } from "./picli.js";
import { IMAGE_APP_ROOT } from "./installkind.js";
import { appStamp } from "./appstamp.js";
import { isInside } from "@quickchatai/pi-quickreview/src/pathinside.js";
import type { ScanSandboxConfig } from "./config.js";
import type { LaunchOutcome } from "@quickchatai/pi-quickreview/src/scan/scanverbs.js";
import { isPinned } from "@quickchatai/pi-quickreview/src/reviewconfig.js";
import { CATALOG_FILES } from "@quickchatai/pi-quickreview/src/reviewhost.js";
import type { LoginSummary } from "@quickchatai/pi-quickreview/src/engine/auth.js";
import {
  PI_REFRESH_MARGIN_MS,
  SCAN_AUTH_FIX,
  SCAN_AUTH_PROVIDERS_ENV,
  SCAN_AUTH_SRC_ENV,
  SCAN_CASE_AUTH_BUDGET_MS,
  SCAN_COMPANION_LOGIN_ENV,
  expiryText,
  scanAuthExpiring,
  scanAuthMissing,
} from "@quickchatai/pi-quickreview/src/engine/auth.js";
import {
  COMPANION_COMMANDS_DIR,
  configHome,
  installName,
  oneShotConfigFile,
  operatorStateHome,
  PROFILES_DIR,
  scanConfigMirrorDir,
  stateHome,
  type InstallEnv,
} from "./install.js";
import { DETACH_TIMEOUT_MS, DRIVER_LOG, prepareDriverLog } from "./scandriverlog.js";
import {
  CONTAINER,
  dockerFailureLine,
  IN_COMPANION_ENV,
  memoryEnvArgv,
  mirrorConfigFile,
  PUBLIC_DNS,
  runCommand,
  type ConfigMirrorOutcome,
  type DockerResult,
  type DockerRunner,
  type MemoryWiring,
} from "./tui/companion.js";
import { IN_SANDBOX_ENV } from "./scanenv.js";

export { loginInPi } from "./pilogin.js";

/** What a launch answers: the run the driver recorded (as `qcr scan`'s
 * `DetachOutcome` carries it — `R` is its run record), its log and, from a
 * sandbox, its container; or a refusal. */
export type StartOutcome<R = unknown> = LaunchOutcome<R>;

/** In-container paths of a scan sandbox. The image fixes the app's and the
 * pi home's; the rest are the companion's own mount points, so code inside
 * resolves the same homes either way. */
export const SCANBOX = {
  app: "/opt/qcr",
  cli: "/opt/qcr/dist/src/cli.js",
  reviewedRepo: CONTAINER.reviewedRepo,
  stateHome: CONTAINER.stateHome,
  configHome: CONTAINER.configHome,
  configLive: CONTAINER.configLive,
  configFile: CONTAINER.configFile,
  profiles: CONTAINER.profiles,
  /** The scan image's own fixed HOME (docker/companion/Dockerfile): not the
   * companion's, which is the release image's. */
  piHome: "/home/companion/.pi",
  /** The companion's agent dir, read-only: the login the scan copies. */
  authSrc: "/pi-agent-src",
  /** The scan's own pi agent dir, on the tmpfs pi home. */
  agentDir: "/home/companion/.pi/agent",
} as const;

/** The companion's pi home is its login: only its `agent/` dir is mounted. */
const AGENT_SUBPATH = "agent";

/** The image label carrying the build stamp. */
export const STAMP_LABEL = "qcr.build-sha";
/** Set in a scan sandbox (src/scanenv.ts, which reads it before any scan
 * state is chosen). */
export { IN_SANDBOX_ENV };
/** Where the driver inside writes its start outcome. */
export const STARTED_FILE_ENV = "QCR_SCAN_STARTED_FILE";
/** Where the entrypoint sends the container's output (the driver log). */
export const DRIVER_LOG_ENV = "QCR_DRIVER_LOG";
/** Under the state home: the started handshake files. */
export const STARTED_DIR = "scan/started";
/** How often the launch looks for the outcome. */
export const STARTED_POLL_MS = 500;
/** The doctor's one-shot pi answers within this. */
export const PI_PROBE_TIMEOUT_MS = 90_000;
export const PI_PROBE_PROMPT = "Reply with the single word OK.";

export interface ScanMount {
  dest: string;
  /** A host path (bind), a volume name, or "" for a tmpfs. */
  source: string;
  mode?: "ro" | "rw";
  /** The volume's sub-directory mounted, not the whole volume. */
  subpath?: string;
  tmpfs?: true;
  /** A tmpfs's permission bits, octal. */
  tmpfsMode?: string;
}

/** One container's worth of resolved inputs. */
export interface ScanBoxPlan {
  name: string;
  image: string;
  pihomeVolume: string;
  /** Host path of the reviewed checkout. */
  reviewedRepo: string;
  /** Host git dirs outside the checkout (a worktree's), mounted where they sit. */
  gitDirs: string[];
  stateHome: string;
  configMirror: string;
  profiles: string;
  /** The profiles beside an explicit QCR_CONFIG, a second place the locator looks. */
  adjacentProfiles?: string;
  /** The install has no config of its own: the container is named none and
   * reads its image's shipped defaults, as the host's scan reads them. */
  shippedConfig?: true;
  install: string;
  token: string;
  /** The memory env's non-secret half comes from `memory`; its key is this
   * file's alone — the reviewer key, never the companion's whole key file. */
  keysFile?: string;
  memory: MemoryWiring;
}

/** The login mounts: the companion's agent dir read-only at the source path
 * (its sessions hidden under an empty tmpfs) and a private tmpfs pi home the
 * copy is made in — never the companion's pi home at the pi home. */
export function loginMounts(pihomeVolume: string): ScanMount[] {
  return [
    { dest: SCANBOX.authSrc, source: pihomeVolume, subpath: AGENT_SUBPATH, mode: "ro" },
    { dest: `${SCANBOX.authSrc}/sessions`, source: "", tmpfs: true },
    // World-writable: docker makes a tmpfs root's, and the image's user
    // makes the agent dir in it.
    { dest: SCANBOX.piHome, source: "", tmpfs: true, tmpfsMode: "1777" },
  ];
}

/** The env that points the container's pi and driver at the copy, and says
 * the login is the companion's: a refusal then names `qcr scan login`. */
function loginEnvArgv(): string[] {
  return [
    "--env",
    `${SCAN_AUTH_SRC_ENV}=${SCANBOX.authSrc}`,
    "--env",
    `PI_CODING_AGENT_DIR=${SCANBOX.agentDir}`,
    "--env",
    `${SCAN_COMPANION_LOGIN_ENV}=1`,
  ];
}

/** Every mount a scan container gets, in `docker run` order. */
export function scanMounts(p: ScanBoxPlan): ScanMount[] {
  return [
    { dest: SCANBOX.reviewedRepo, source: p.reviewedRepo, mode: "ro" },
    ...p.gitDirs.map((d) => ({ dest: d, source: d, mode: "ro" as const })),
    { dest: SCANBOX.stateHome, source: p.stateHome, mode: "rw" },
    // The companion's commands/ is forwarded by the TUI at the companion's
    // tier (rule 8): a scan's models must never reach it, so it is covered
    // by an empty tmpfs only root can write.
    { dest: `${SCANBOX.stateHome}/${COMPANION_COMMANDS_DIR}`, source: "", tmpfs: true },
    ...loginMounts(p.pihomeVolume),
    { dest: SCANBOX.configLive, source: p.configMirror, mode: "ro" },
    { dest: SCANBOX.profiles, source: p.profiles, mode: "ro" },
    // The container's config is the mirror, so `profiles/` beside it is the
    // place the locator searches for a config outside the config home.
    ...(p.adjacentProfiles
      ? [
          {
            dest: `${SCANBOX.configLive}/profiles`,
            source: p.adjacentProfiles,
            mode: "ro" as const,
          },
        ]
      : []),
  ];
}

/** One mount as docker's `--mount` spells it. Unlike `--volume`, a bind
 * whose source is missing fails rather than being created, and nothing in a
 * path can be read as a mode. A path holding a comma cannot be spelled
 * (`commaProblem` refuses it first). */
export function mountSpec(m: ScanMount): string {
  if (m.tmpfs)
    return [
      `type=tmpfs`,
      `dst=${m.dest}`,
      ...(m.tmpfsMode ? [`tmpfs-mode=${m.tmpfsMode}`] : []),
    ].join(",");
  const bind = m.source.startsWith("/");
  return [
    `type=${bind ? "bind" : "volume"}`,
    `src=${m.source}`,
    `dst=${m.dest}`,
    ...(m.subpath ? [`volume-subpath=${m.subpath}`] : []),
    ...(m.mode === "ro" ? ["readonly"] : []),
  ].join(",");
}

/** The reviewed checkout a launch mounts and the doctor checks: the
 * configured path, absolute. `--mount` reads a source that is not absolute
 * as a volume name (`mountSpec`), so a relative path the host found would
 * reach the container as a volume docker makes by that name, not as the
 * checkout; it is resolved where the host looked for it, the cwd. */
function hostCheckout(configured: string): string {
  return resolve(configured.trim());
}

/** The reviewed checkout's presence, one check for the launch and the doctor:
 * a repo that is set and is there. `docker run` would invent an empty
 * directory for a missing source, and a scan of an empty tree reads as a
 * clean repo. */
function reviewedRepoPresence(
  configured: string,
):
  | { ok: true; repo: string }
  | { ok: false; why: "unset" }
  | { ok: false; why: "missing"; repo: string } {
  if (configured.trim() === "") return { ok: false, why: "unset" };
  const repo = hostCheckout(configured);
  return existsSync(repo) ? { ok: true, repo } : { ok: false, why: "missing", repo };
}

/** A path `--mount` cannot take, or null. */
function commaProblem(paths: readonly string[]): string | null {
  const bad = paths.find((p) => p.includes(","));
  return bad === undefined
    ? null
    : `the path ${bad} holds a comma, which docker's --mount cannot take — move or link it`;
}

/** The container's path of a state-home file. */
function inState(rel: string): string {
  return `${SCANBOX.stateHome}/${rel}`;
}

/** `docker run` for one scan driver: `argv` is the `qcr scan` subcommand
 * the host was given; the driver runs it in the foreground inside. */
export function scanRunArgv(p: ScanBoxPlan, argv: readonly string[]): string[] {
  const out = [
    "run",
    "--rm",
    "--detach",
    // A real PID 1: signals reach the driver, and the pi children it
    // leaves behind are reaped.
    "--init",
    "--name",
    p.name,
    "--label",
    `qcr.scan=${p.install}`,
  ];
  if (p.memory.network !== "") out.push("--network", p.memory.network);
  for (const ip of PUBLIC_DNS) out.push("--dns", ip);
  for (const m of scanMounts(p)) out.push("--mount", mountSpec(m));
  const env: Array<[string, string]> = [
    ["QCR_ROOT", SCANBOX.app],
    // No config of the install's own: the locator inside finds none (the
    // mirror is empty) and stands the image's shipped defaults in.
    ...(p.shippedConfig ? [] : [["QCR_CONFIG", SCANBOX.configFile] as [string, string]]),
    ["QCR_CONFIG_HOME", SCANBOX.configHome],
    ["QCR_STATE_HOME", SCANBOX.stateHome],
    ["QCR_REVIEWED_REPO", SCANBOX.reviewedRepo],
    ["QCR_INSTALL", p.install],
    [IN_SANDBOX_ENV, "1"],
    [STARTED_FILE_ENV, inState(`${STARTED_DIR}/${p.token}.json`)],
    [DRIVER_LOG_ENV, inState(DRIVER_LOG)],
  ];
  for (const [k, v] of env) out.push("--env", `${k}=${v}`);
  out.push(...loginEnvArgv());
  out.push(...memoryEnvArgv({ ...p.memory, keysFile: undefined }));
  if (p.keysFile) out.push("--env-file", p.keysFile);
  out.push(p.image, "node", SCANBOX.cli, "scan", ...argv, "--foreground", "--json");
  return out;
}

/** How `qcr scan login` reaches the companion's pi: the argv after
 * `docker`, which route, and the line saying so. */
export interface ScanLoginRoute {
  route: "exec" | "run";
  argv: string[];
  say: string;
}

/** `qcr scan login` opens pi on the companion's pi home — the login every
 * scan reads — with `/login` already sent. With the companion container
 * running, inside it (`docker exec`), so the companion stays the one process
 * that writes its login; the companion is the release image, whose one pi is
 * node_modules/.bin/pi under its app root (it has no pi on the PATH).
 * Otherwise in a throwaway scan-image container over its pi home volume,
 * read-write, on that image's `pi`. A `[scan] pihome_volume` that is not the
 * companion's is logged in the throwaway way. */
export async function scanLoginRoute(
  docker: DockerRunner,
  s: ScanSandboxConfig,
  companion: { container_name: string; pihome_volume: string; model: string },
  provider?: string,
): Promise<ScanLoginRoute> {
  const vol = s.pihome_volume;
  const pi = loginInPi(provider);
  if (vol === companion.pihome_volume) {
    const name = companion.container_name;
    const st = await docker(["inspect", "--format", "{{.State.Running}}", name]);
    if (st.ok && st.stdout.trim() === "true") {
      return {
        route: "exec",
        argv: ["exec", "-it", name, ...loginInPi(provider, piCliIn(IMAGE_APP_ROOT))],
        say: `scan login: the companion container ${name} is running — opening its pi with /login (pi home ${vol}, the login every scan reads).`,
      };
    }
  }
  return {
    route: "run",
    argv: [
      "run",
      "--rm",
      "-it",
      ...PUBLIC_DNS.flatMap((d) => ["--dns", d]),
      "--mount",
      mountSpec({ dest: SCANBOX.piHome, source: vol }),
      // A pinned `[companion] model` is the default the entrypoint writes;
      // with none pinned nothing is passed, and nothing is written.
      ...(isPinned(companion.model) ? ["--env", `QCR_PI_DEFAULT_MODEL=${companion.model}`] : []),
      s.image,
      ...pi,
    ],
    say:
      vol === companion.pihome_volume
        ? `scan login: the companion container ${companion.container_name} is not running — opening pi with /login in a throwaway container over its pi home ${vol} (the login every scan reads).`
        : `scan login: [scan] pihome_volume ${vol} is not the companion's — opening pi with /login in a throwaway container over it (the login every scan reads).`,
  };
}

// ---- the companion's login, read-only --------------------------------------------

/** Prints the login summary of the agent dir named by its argument
 * (`loginSummary`: providers and expiries, never a token). Both scripts import
 * the container's built dist by path: src/piauthcopy.js and src/scanauth.js are
 * re-exports of packages/pi-plugin/src/engine/auth.js until the companion image is rebuilt.
 * Only an auth.json that is not there is no login: one that is there and
 * cannot be read exits non-zero with the reason on its last stderr line, so
 * the reader reports it as unreadable, never as "never logged in". */
export const LOGIN_SUMMARY_SCRIPT =
  `const { readFileSync } = await import("node:fs");` +
  `const { loginSummary } = await import("${SCANBOX.app}/dist/src/piauthcopy.js");` +
  `const file = process.argv[1] + "/auth.json";` +
  `let raw = "{}";` +
  `try { raw = readFileSync(file, "utf8"); } catch (e) {` +
  ` if (e?.code !== "ENOENT") {` +
  ` console.error(file + " cannot be read: " + (e instanceof Error ? e.message : String(e)));` +
  ` process.exit(1); } }` +
  `console.log(JSON.stringify(loginSummary(raw)));`;

/** Makes the refresh-disabled copy where the env says (`syncScanAuthFromEnv`),
 * for a token that outlives the doctor's probe. */
export const SCAN_AUTH_COPY_SCRIPT =
  `const { syncScanAuthFromEnv } = await import("${SCANBOX.app}/dist/src/scanauth.js");` +
  `syncScanAuthFromEnv(process.env, ${PI_PROBE_TIMEOUT_MS});` +
  // The route is resolved over the login's whole catalog (`CATALOG_FILES`,
  // `copyCatalogFiles`), and the SDK runner copies the same files beside
  // auth.json; so does the probe, or its pi may not know the route's model.
  `const { copyFileSync, existsSync } = await import("node:fs");` +
  `for (const name of ${JSON.stringify(CATALOG_FILES)}) {` +
  ` const from = process.env.${SCAN_AUTH_SRC_ENV} + "/" + name;` +
  ` if (existsSync(from)) copyFileSync(from, process.env.PI_CODING_AGENT_DIR + "/" + name); }`;

/** `docker run` reading the companion's login summary over a read-only mount. */
export function loginSummaryArgv(image: string, pihomeVolume: string): string[] {
  return [
    "run",
    "--rm",
    "--mount",
    mountSpec(loginMounts(pihomeVolume)[0]!),
    image,
    "node",
    "--input-type=module",
    "-e",
    LOGIN_SUMMARY_SCRIPT,
    SCANBOX.authSrc,
  ];
}

/** The companion's login, as the image reads it, or why it cannot be read. */
export async function readLoginSummary(
  docker: DockerRunner,
  image: string,
  pihomeVolume: string,
): Promise<{ ok: true; summary: LoginSummary } | { ok: false; error: string }> {
  const r = await docker(loginSummaryArgv(image, pihomeVolume), { timeoutMs: 60_000 });
  if (!r.ok) return { ok: false, error: dockerFailureLine(r) };
  const last = r.stdout.trim().split("\n").pop() ?? "";
  try {
    const parsed = JSON.parse(last) as unknown;
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
      throw new Error("not an object");
    return { ok: true, summary: parsed as LoginSummary };
  } catch {
    return { ok: false, error: `the login summary could not be read: ${last.slice(0, 200)}` };
  }
}

/** Whether the companion's pi home volume is there, asked, never assumed:
 * `docker run` would create it empty, and an empty login reads as "never
 * logged in". Only docker's "no such volume" says it is missing; any other
 * failed inspect says nothing of it, and is said as such. */
async function pihomeVolume(
  docker: DockerRunner,
  vol: string,
): Promise<{ ok: true } | { ok: false; missing: boolean; error: string }> {
  const r = await docker(["volume", "inspect", vol]);
  if (r.ok) return { ok: true };
  const why = dockerFailureLine(r);
  return /no such volume/i.test(why)
    ? {
        ok: false,
        missing: true,
        error: `the companion's pi home volume ${vol} does not exist — run \`qcr scan login\` to log the companion's pi in`,
      }
    : {
        ok: false,
        missing: false,
        error: `the companion's pi home volume ${vol} cannot be inspected: ${why}`,
      };
}

// ---- asking the image, over the read-only login ----------------------------------

/** Where a script run by `askOnLogin` may write: the run's private tmpfs pi
 * home. */
export const SCANBOX_SCRATCH = `${SCANBOX.piHome}/tmp`;
/** How long the image is given to answer. */
export const LOGIN_SCRIPT_TIMEOUT_MS = 90_000;

/** `docker run` of one module script in the scan image, over the companion's
 * login as a scan container's driver sees it (`loginMounts`, `loginEnvArgv`):
 * read-only, its sessions hidden, a private tmpfs pi home. No network: what
 * the script learns, it reads. Its arguments are the script's own
 * (`process.argv.slice(1)`). */
export function loginScriptArgv(
  image: string,
  pihomeVolume: string,
  script: string,
  args: readonly string[],
): string[] {
  return [
    "run",
    "--rm",
    "--network",
    "none",
    ...loginMounts(pihomeVolume).flatMap((m) => ["--mount", mountSpec(m)]),
    ...loginEnvArgv(),
    image,
    "node",
    "--input-type=module",
    "-e",
    script,
    ...args,
  ];
}

/**
 * Run `script` in the scan image over the companion's login and read its
 * answer: the JSON value on its last output line. Checked first, as a launch
 * checks: the image carries this checkout's code (the script imports it), and
 * the pi home volume exists (`docker run` would create it empty, and an empty
 * login would then be read as "never logged in"). Why it cannot be asked, or
 * did not answer, is the error: never a guess.
 */
export async function askOnLogin(
  docker: DockerRunner,
  o: {
    sandbox: Pick<ScanSandboxConfig, "image" | "pihome_volume">;
    /** The build stamp the image must carry. */
    stamp: () => string;
    script: string;
    args: readonly string[];
    timeoutMs?: number;
  },
): Promise<{ ok: true; answer: unknown } | { ok: false; error: string }> {
  const problem = await imageProblem(docker, o.sandbox.image, o.stamp());
  if (problem !== null) return { ok: false, error: problem };
  const vol = o.sandbox.pihome_volume;
  const volume = await pihomeVolume(docker, vol);
  if (!volume.ok) return { ok: false, error: volume.error };
  const r = await docker(loginScriptArgv(o.sandbox.image, vol, o.script, o.args), {
    timeoutMs: o.timeoutMs ?? LOGIN_SCRIPT_TIMEOUT_MS,
  });
  if (!r.ok) return { ok: false, error: dockerFailureLine(r) };
  const last = r.stdout.trim().split("\n").pop() ?? "";
  try {
    return { ok: true, answer: JSON.parse(last) as unknown };
  } catch {
    return { ok: false, error: `the scan image's answer could not be read: ${last.slice(0, 200)}` };
  }
}

/** The earliest OAuth expiry in a login, the token a copy must outlive:
 * among `providers` when given, else over every login. */
function earliestExpiry(
  s: LoginSummary,
  providers?: readonly string[],
): { provider: string; expiresAt: number } | null {
  let out: { provider: string; expiresAt: number } | null = null;
  for (const [provider, c] of Object.entries(s)) {
    if (providers !== undefined && !providers.includes(provider)) continue;
    if (c.type === "oauth" && c.expires !== null && (out === null || c.expires < out.expiresAt))
      out = { provider, expiresAt: c.expires };
  }
  return out;
}

/** "3h 12m" — a token's remaining life. */
export function lifeWords(ms: number): string {
  if (ms <= 0) return "expired";
  const m = Math.floor(ms / 60_000);
  const d = Math.floor(m / 1440);
  const h = Math.floor((m % 1440) / 60);
  return d > 0 ? `${d}d ${h}h` : `${h}h ${m % 60}m`;
}

/**
 * Why a scan cannot run on this login now, or null.
 *
 * With `providers` (the route's, `scanProviders`): a token of one of those
 * providers that would expire inside a case's budget. Nothing else is judged:
 * a route was resolved, so a credential exists, and it may be one the login
 * file does not hold (a key in the environment), so an empty login file is no
 * problem here; another provider's short login is not the scan's.
 *
 * Without (no route is known): the whole login, as before a scan had a
 * route: no login at all, or any token that would expire inside the budget.
 */
export function loginProblem(
  s: LoginSummary,
  now: number,
  providers?: readonly string[],
): string | null {
  if (providers === undefined && Object.keys(s).length === 0)
    return scanAuthMissing(`${SCANBOX.authSrc}/auth.json`);
  const e = earliestExpiry(s, providers);
  // The scan's SDK runner admits a token only past the budget plus pi's
  // refresh margin (the borrow a case is built on), so launch and doctor ask
  // the same.
  const needMs = SCAN_CASE_AUTH_BUDGET_MS + PI_REFRESH_MARGIN_MS;
  if (e !== null && e.expiresAt < now + needMs) return scanAuthExpiring({ ...e, needMs });
  return null;
}

/** The driver's side of the handshake: its start outcome, written whole
 * (aside, then renamed into place). */
export function writeStartedFile(path: string, outcome: StartOutcome): void {
  writeAtomic(path, `${JSON.stringify(outcome)}\n`);
}

// ---- the checks both the launch and the doctor make ------------------------------

/** The image's build stamp, or why it cannot be read. */
export async function imageStamp(
  docker: DockerRunner,
  image: string,
): Promise<{ ok: true; stamp: string | null } | { ok: false; missing: boolean; error: string }> {
  const r = await docker([
    "image",
    "inspect",
    "--format",
    `{{index .Config.Labels "${STAMP_LABEL}"}}`,
    image,
  ]);
  if (!r.ok) {
    const why = dockerFailureLine(r);
    return /no such image/i.test(why)
      ? { ok: false, missing: true, error: `the image ${image} is not built` }
      : { ok: false, missing: false, error: why };
  }
  const v = r.stdout.trim();
  return { ok: true, stamp: v === "" || v === "<no value>" ? null : v };
}

/** Why the image cannot drive a scan with this checkout's code, or null. */
export async function imageProblem(
  docker: DockerRunner,
  image: string,
  stamp: string,
): Promise<string | null> {
  const s = await imageStamp(docker, image);
  if (!s.ok)
    return s.missing
      ? `${s.error} — run \`qcr scan rebuild\``
      : `docker is not reachable (${s.error}) — the scan sandbox needs it; or set [scan] sandbox = "host"`;
  if (s.stamp === null)
    return `the image ${image} carries no build stamp — run \`qcr scan rebuild\``;
  if (s.stamp !== stamp)
    return `the image ${image} was built from other code (stamp ${s.stamp}; this checkout is ${stamp}) — run \`qcr scan rebuild\``;
  return null;
}

export type GitDirs = { ok: true; mounts: string[] } | { ok: false; error: string };

/** The git dirs a container needs mounted beside the checkout: none for a
 * plain clone; for a worktree, the repository's common dir (and its own
 * git dir when that sits elsewhere), each where it is on the host. */
export function hostGitDirs(repo: string): GitDirs {
  let out: string;
  try {
    out = execFileSync(
      "git",
      [
        "-c",
        `safe.directory=${repo}`,
        "-C",
        repo,
        "rev-parse",
        "--path-format=absolute",
        "--git-dir",
        "--git-common-dir",
      ],
      { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
    );
  } catch (err) {
    const e = err as { stderr?: string | Buffer; message?: string };
    const why =
      String(e.stderr ?? "")
        .trim()
        .split("\n")[0] ||
      e.message ||
      String(err);
    return { ok: false, error: why };
  }
  const [gitDir = "", common = ""] = out.trim().split("\n");
  const mounts: string[] = [];
  for (const d of [common, gitDir].map((x) => resolve(x))) {
    if (isInside(d, repo) || mounts.some((m) => isInside(d, m))) continue;
    mounts.push(d);
  }
  return { ok: true, mounts };
}

// ---- the launch -------------------------------------------------------------------

export interface ScanBoxDeps {
  docker: DockerRunner;
  /** The host's install env (the homes are located from it). */
  env: InstallEnv;
  sandbox: ScanSandboxConfig;
  /** Host path of the reviewed checkout; "" when none is set. */
  reviewedRepo: string;
  /** The app root whose build stamp the image must carry. */
  appRoot: string;
  /** The config the container is handed (`scanConfigSource`): the
   * install's own file, copied in; null when it has none and the shipped
   * defaults stand in; or why there is no config to run on. */
  configSource: () => string | null | { error: string };
  stamp?: () => string;
  gitDirs?: (repo: string) => GitDirs;
  /** The memory wiring (the companion's; degrades, never refuses). */
  memory?: () => Promise<MemoryWiring>;
  /** Copy `source` into `dir`; undefined clears a copy left there. */
  mirror?: (source: string | undefined, dir: string) => ConfigMirrorOutcome;
  /** The providers the planned scan's models are on (`scanProviders`), when
   * a route is known for the start's arguments (its `--model` among them):
   * the only logins the launch then judges. Omitted, or answering nothing:
   * the whole login is judged. */
  providers?: (
    argv: readonly string[],
  ) => readonly string[] | undefined | Promise<readonly string[] | undefined>;
  token?: () => string;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  timeoutMs?: number;
  pollMs?: number;
  logMax?: number;
}

/** Under the operator state home: the scan container's key file — the
 * reviewer key alone (`reviewerKeyFile`). */
export const SCAN_KEYS_FILE = "scan-memory-keys.env";
/** The one key a scan writes memory with (src/setup/adapters.ts
 * `reviewerMemoryFromEnv`). */
const REVIEWER_KEY = "OPENVIKING_REVIEWER_KEY";

/** Write the reviewer key line of the wiring's key file, alone, to `dest`
 * (0600, written aside and renamed into place); "" when there is none to
 * pass — no key file, or no reviewer key in it (a stale `dest` is removed). */
export function reviewerKeyFile(memory: MemoryWiring, dest: string): string | { failed: string } {
  try {
    const text = memory.keysFile ? readFileSync(memory.keysFile, "utf8") : "";
    const line = text.split("\n").find((l) => l.startsWith(`${REVIEWER_KEY}=`));
    if (line === undefined) {
      rmSync(dest, { force: true });
      return "";
    }
    mkdirSync(dirname(dest), { recursive: true });
    const tmp = `${dest}.${process.pid}.tmp`;
    writeFileSync(tmp, `${line}\n`, { mode: 0o600 });
    renameSync(tmp, dest);
    return dest;
  } catch (err) {
    return { failed: `the scan container's memory key could not be prepared: ${String(err)}` };
  }
}

/** Remove the handshake files no launch can still be waiting for: older
 * than the launch bound. Best effort. */
function sweepStarted(dir: string, olderThanMs: number): void {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return;
  }
  const cutoff = Date.now() - olderThanMs;
  for (const n of names) {
    const p = join(dir, n);
    try {
      if (statSync(p).mtimeMs < cutoff) rmSync(p, { force: true });
    } catch {
      // Gone already.
    }
  }
}

/** `docker rm -f` of a launch's container, and what is left when docker did
 * not confirm it: a container that is not there is gone; any other failure
 * may have left it running, and says how to remove it. */
async function removeContainer(
  docker: DockerRunner,
  name: string,
): Promise<{ ok: true } | { ok: false; left: string }> {
  const r = await docker(["rm", "-f", name]);
  if (r.ok) return { ok: true };
  const why = dockerFailureLine(r);
  if (/no such container/i.test(why)) return { ok: true };
  return {
    ok: false,
    left: `its container ${name} could not be removed (${why}) and may still be running — remove it with \`docker rm -f ${name}\``,
  };
}

/** The config a scan container is handed, as the host's own scan reads it
 * (`oneShotConfigFile`, the file `loadScanConfig` reads): the install's own
 * file; null when the install has none and the shipped defaults stand in (a
 * preview prices them, so a start runs them); or why there is none to run on
 * (a `$QCR_CONFIG` naming a missing file, a config stranded in the checkout). */
export function scanConfigSource(env: InstallEnv, root: string): string | null | { error: string } {
  try {
    return oneShotConfigFile({ root, env }).path;
  } catch (err) {
    return { error: err instanceof Error ? err.message : String(err) };
  }
}

/** A container name docker accepts, unique per launch. */
export function scanContainerName(install: string, token: string): string {
  return `qcr-scan-${install}-${token}`;
}

/** The scan sandbox's `detach`: check, launch the container, and resolve
 * with the driver's own start outcome (its log the host path, its container
 * named) — or a refusal. */
export function dockerDetach<R = unknown>(
  deps: ScanBoxDeps,
): (argv: string[]) => Promise<StartOutcome<R>> {
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const now = deps.now ?? (() => Date.now());
  const timeoutMs = deps.timeoutMs ?? DETACH_TIMEOUT_MS;
  const pollMs = deps.pollMs ?? STARTED_POLL_MS;
  const refuse = (...errors: string[]): StartOutcome<R> => ({ ok: false, errors });
  return async (argv) => {
    const present = reviewedRepoPresence(deps.reviewedRepo);
    if (!present.ok)
      return refuse(
        present.why === "unset"
          ? "no reviewed repo is set — set [companion] reviewed_repo_dir (or QCR_REVIEWED_REPO) to the checkout to scan"
          : `no reviewed repo at ${present.repo} — set [companion] reviewed_repo_dir (or QCR_REVIEWED_REPO)`,
      );
    const repo = present.repo;
    const repoComma = commaProblem([repo]);
    if (repoComma !== null) return refuse(repoComma);
    const source = deps.configSource();
    if (source !== null && typeof source === "object") return refuse(source.error);
    const problem = await imageProblem(
      deps.docker,
      deps.sandbox.image,
      (deps.stamp ?? (() => appStamp(deps.appRoot)))(),
    );
    if (problem !== null) return refuse(problem);
    // Asked, never assumed: `docker run` would create the volume empty, and
    // every case would then fail on a pi that is not logged in.
    const vol = deps.sandbox.pihome_volume;
    const volume = await pihomeVolume(deps.docker, vol);
    if (!volume.ok) return refuse(volume.error);
    // The login is read before anything starts: a token the first case
    // would not outlive is refused here, not case by case.
    const login = await readLoginSummary(deps.docker, deps.sandbox.image, vol);
    if (!login.ok)
      return refuse(`the companion's pi login in ${vol} cannot be read: ${login.error}`);
    const loginWhy = loginProblem(login.summary, now(), await deps.providers?.(argv));
    if (loginWhy !== null) return refuse(loginWhy);
    const git = (deps.gitDirs ?? hostGitDirs)(repo);
    if (!git.ok) return refuse(`git cannot read the reviewed repo at ${repo}: ${git.error}`);
    const home = stateHome(deps.env);
    const mirrorDir = scanConfigMirrorDir(deps.env);
    // No config of the install's own clears the copy a former one left.
    const mirrored = (deps.mirror ?? mirrorConfigFile)(source ?? undefined, mirrorDir);
    if (typeof mirrored === "object")
      return refuse(`the config could not be copied for the container: ${mirrored.failed}`);
    const log = prepareDriverLog(home, deps.logMax);
    if (!log.ok) return refuse(log.error);
    const profiles = join(configHome(deps.env), PROFILES_DIR);
    // Absolute, as every bind source must be (`mountSpec`).
    const adjacentDir =
      (deps.env.QCR_CONFIG ?? "").trim() && source !== null
        ? resolve(dirname(source), PROFILES_DIR)
        : "";
    const adjacentProfiles =
      adjacentDir !== "" && adjacentDir !== profiles && existsSync(adjacentDir) ? adjacentDir : "";
    const comma = commaProblem([
      ...git.mounts,
      home,
      mirrorDir,
      profiles,
      ...(adjacentProfiles ? [adjacentProfiles] : []),
    ]);
    if (comma !== null) return refuse(comma);
    sweepStarted(join(home, STARTED_DIR), timeoutMs);
    try {
      // Created here, never by docker: a source docker invents is root-owned.
      for (const d of [join(home, STARTED_DIR), join(home, COMPANION_COMMANDS_DIR), profiles])
        mkdirSync(d, { recursive: true });
    } catch (err) {
      return refuse(`the scan container's directories cannot be made: ${String(err)}`);
    }
    const token = (deps.token ?? (() => randomBytes(4).toString("hex")))();
    const install = installName(deps.env);
    const memory = deps.memory
      ? await deps.memory()
      : { network: "", endpoint: "", notes: ["memory wiring not resolved"] };
    const keys = reviewerKeyFile(memory, join(operatorStateHome(deps.env), SCAN_KEYS_FILE));
    // Memory degrades, never refuses: a key that cannot be prepared leaves the
    // scan without memory writes, and the wiring's notes say why.
    if (typeof keys === "object") memory.notes = [...(memory.notes ?? []), keys.failed];
    const plan: ScanBoxPlan = {
      name: scanContainerName(install, token),
      image: deps.sandbox.image,
      pihomeVolume: deps.sandbox.pihome_volume,
      reviewedRepo: repo,
      gitDirs: git.mounts,
      stateHome: home,
      configMirror: mirrorDir,
      profiles,
      ...(adjacentProfiles ? { adjacentProfiles } : {}),
      ...(source === null ? { shippedConfig: true as const } : {}),
      install,
      token,
      ...(typeof keys === "string" && keys !== "" ? { keysFile: keys } : {}),
      memory,
    };
    const started = join(home, STARTED_DIR, `${token}.json`);
    // One bound over the whole launch: what `docker run` takes is gone from
    // the wait for the driver.
    const t0 = now();
    const left = (): number => Math.max(0, timeoutMs - (now() - t0));
    const run = await deps.docker(scanRunArgv(plan, argv), { timeoutMs: Math.max(1, left()) });
    if (!run.ok) {
      // A run that timed out may still have made its container: removed, and
      // a removal docker did not confirm is said, never assumed.
      const removed = await removeContainer(deps.docker, plan.name);
      return refuse(
        `the scan container could not start: ${dockerFailureLine(run)}` +
          (removed.ok ? "" : ` — ${removed.left}`),
      );
    }
    const read = (): StartOutcome<R> | null => {
      let text: string;
      try {
        text = readFileSync(started, "utf8");
      } catch {
        return null;
      }
      rmSync(started, { force: true });
      try {
        const o = JSON.parse(text) as StartOutcome<R>;
        return o.ok ? { ...o, log: log.path, container: plan.name } : o;
      } catch {
        return refuse(`the scan driver's start outcome could not be read: ${started}`);
      }
    };
    for (;;) {
      const o = read();
      if (o) return o;
      const st = await deps.docker(["inspect", "--format", "{{.State.Running}}", plan.name], {
        timeoutMs: Math.max(1, left()),
      });
      // An inspect that failed for any reason but a missing container says
      // nothing about the driver: keep waiting, bounded by the timeout below.
      const gone = st.ok
        ? st.stdout.trim() !== "true"
        : /no such (object|container)/i.test(st.stderr);
      if (gone) {
        // It may have written its outcome just before it went.
        const last = read();
        if (last) return last;
        return refuse(
          `the scan container ${plan.name} exited before the driver started — see ${log.path}`,
        );
      }
      if (left() <= 0) {
        // It may have answered while the inspect above ran: an answer on disk
        // is the outcome, and a driver that gave one is never removed.
        const answered = read();
        if (answered) return answered;
        const removed = await removeContainer(deps.docker, plan.name);
        // It may have answered while it was being removed. A refusal stands
        // either way; a start stands only when the removal failed, since the
        // driver that said it may then still be running.
        const late = read();
        if (late && (!late.ok || !removed.ok)) return late;
        return refuse(
          `the scan driver did not say it started within ${Math.round(timeoutMs / 1000)}s — ` +
            (removed.ok ? "its container was removed" : removed.left) +
            `; see ${log.path}`,
        );
      }
      await sleep(Math.min(pollMs, Math.max(1, left())));
    }
  };
}

// ---- where, and with what image ----------------------------------------------------

/** What the companion container's CLI is told about its sandbox. */
export const IN_COMPANION_NOTE =
  "inside the companion container — [scan] sandbox defaults to host there";

/** The sandbox a run here uses: the configured one, except that an unset
 * `[scan] sandbox` is `host` inside the companion container — which its env
 * says (`IN_COMPANION_ENV`), or which a `/workspace` mount with no docker
 * reachable gives away. There, `host` is the container itself. */
export async function effectiveSandbox(
  s: ScanSandboxConfig,
  o: {
    env: NodeJS.ProcessEnv;
    exists: (path: string) => boolean;
    docker: DockerRunner;
  },
): Promise<{ sandbox: ScanSandboxConfig; note?: string }> {
  if (s.sandbox_set || s.sandbox === "host") return { sandbox: s };
  const host = { sandbox: { ...s, sandbox: "host" as const }, note: IN_COMPANION_NOTE };
  if (o.env[IN_COMPANION_ENV]?.trim()) return host;
  if (!o.exists(CONTAINER.workspace)) return { sandbox: s };
  const v = await o.docker(["version", "--format", "{{.Server.Version}}"], { timeoutMs: 10_000 });
  return v.ok ? { sandbox: s } : host;
}

/** Why the scan image cannot be built from `ctx`, or null: it copies the
 * built app, so `dist/` must be there. */
export function scanBuildProblem(ctx: string, exists: (p: string) => boolean): string | null {
  return exists(join(ctx, "dist", "src", "cli.js"))
    ? null
    : `the image copies the built app, and ${join(ctx, "dist")} has none — run \`npm run build\` in ${ctx} first`;
}

/** `docker build` of the scan sandbox image (docker/companion/Dockerfile) from
 * the app root `ctx`, as `image`, stamped. Builds an image and nothing else. */
export function scanImageBuildArgv(image: string, ctx: string, stamp: string): string[] {
  const uid = typeof process.getuid === "function" ? process.getuid() : 1000;
  return [
    "build",
    "-t",
    image,
    "-f",
    join(ctx, "docker", "companion", "Dockerfile"),
    "--build-arg",
    `COMPANION_UID=${uid}`,
    "--build-arg",
    `BUILD_SHA=${stamp}`,
    ctx,
  ];
}

/** `qcr scan rebuild`: build `[scan] image` from the app root, stamped, and
 * nothing else — no container is removed, stopped or started, so a running
 * companion keeps running (the scan image is not the companion's). */
export async function buildScanImage(o: {
  docker: DockerRunner;
  image: string;
  buildContext: string;
  exists: (path: string) => boolean;
  stamp: (root: string) => string;
  onProgress?: (line: string) => void;
}): Promise<{ ok: true; image: string; stamp: string } | { ok: false; errors: string[] }> {
  const problem = scanBuildProblem(o.buildContext, o.exists);
  if (problem !== null) return { ok: false, errors: [problem] };
  const stamp = o.stamp(o.buildContext);
  o.onProgress?.(`building ${o.image} (stamp ${stamp}) — takes a few minutes…`);
  const r = await o.docker(scanImageBuildArgv(o.image, o.buildContext, stamp), {
    timeoutMs: 1_800_000,
  });
  if (!r.ok)
    return { ok: false, errors: [`docker build ${o.image} failed: ${dockerFailureLine(r)}`] };
  return { ok: true, image: o.image, stamp };
}

// ---- doctor -----------------------------------------------------------------------

export interface DoctorCheck {
  check: string;
  ok: boolean;
  detail: string;
  fix?: string;
}

export interface DoctorReport {
  ok: boolean;
  sandbox: string;
  /** Why the sandbox is not the configured one, when it is not. */
  note?: string;
  reviewed_repo: string;
  checks: DoctorCheck[];
}

/** What the doctor needs of the scan's route, or why there is none. */
export type DoctorRoute =
  | {
      ok: true;
      /** The spec stage 1 runs on, as pi's `--model` takes it. */
      model: string;
      /** The provider `model` is on, and pi's name for it (the id, for a
       * tier pinned to a provider the route is not on). */
      provider: string;
      providerName: string;
      /** Whose credential `model` runs on, in words (never a value). */
      credential: string;
      /** The providers the scan's models are on (`scanProviders`). */
      providers: readonly string[];
    }
  | { ok: false; error: string };

export interface DoctorDeps {
  sandbox: ScanSandboxConfig;
  /** Why `sandbox` is not the configured one (`effectiveSandbox`). */
  note?: string;
  docker: DockerRunner;
  stamp: () => string;
  reviewedRepo: string;
  gitDirs?: (repo: string) => GitDirs;
  /** Whether a unit cut is saved, and what made it unreadable. */
  cut: () => { saved: boolean; problems: readonly string[] };
  /** The scan's route where it would run (the scan image's answer for a
   * sandboxed scan, this machine's for a host one): the model the probe
   * asks, and the logins it needs. Asked once the image is known to match. */
  route: () => Promise<DoctorRoute>;
  /** `pi …` on this machine (sandbox = "host"); default the pinned pi
   * (`hostPiProbe`). */
  hostPi?: (argv: string[], opts: { timeoutMs: number }) => Promise<DockerResult>;
  /** The environment the default host probe's pi runs in: the one the route
   * was resolved over (this process's, with the secrets dir's model env), so
   * the probe finds the credential the route names. Unset: this process's. */
  hostPiEnv?: NodeJS.ProcessEnv;
  piTimeoutMs?: number;
  now?: () => number;
}

/** The host probe's command: the pinned pi's own bin (src/picli.ts
 * `piCliPath`, the pi a host scan runs) under this node, never a `pi` on the
 * PATH, which may be another version or, in the release image, none. `bin`
 * replaces it whole (a test's stand-in). */
export function hostProbeCommand(
  bin?: string,
  cli: () => string = piCliPath,
): { command: string; prefix: string[] } {
  return bin !== undefined
    ? { command: bin, prefix: [] }
    : { command: process.execPath, prefix: [cli()] };
}

/** The host probe: the pinned pi (`hostProbeCommand`) with `argv…`, in `env`
 * when one is given. The model env reaches the probe's child alone, never
 * this process's own environment. It runs in an empty private directory,
 * removed after: pi reads its context files, project settings, skills and
 * prompts from its cwd, and the doctor is typed in the checkout it scans. */
export function hostPiProbe(
  env?: NodeJS.ProcessEnv,
  bin?: string,
  cli: () => string = piCliPath,
): NonNullable<DoctorDeps["hostPi"]> {
  return async (argv, o) => {
    let cmd: { command: string; prefix: string[] };
    try {
      cmd = hostProbeCommand(bin, cli);
    } catch (err) {
      return {
        ok: false,
        stdout: "",
        stderr: `the pinned pi cannot be found: ${err instanceof Error ? err.message : String(err)}`,
        code: null,
      };
    }
    let cwd: string;
    try {
      cwd = mkdtempSync(join(tmpdir(), "qcr-scan-probe-"));
    } catch (err) {
      return {
        ok: false,
        stdout: "",
        stderr: `the probe's private directory cannot be made: ${err instanceof Error ? err.message : String(err)}`,
        code: null,
      };
    }
    try {
      return await runCommand(cmd.command, [...cmd.prefix, ...argv], {
        ...o,
        cwd,
        ...(env !== undefined ? { env } : {}),
      });
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  };
}

/** pi's one-shot probe arguments: the one fixed line, and nothing else for
 * the model to read or act with — no session, extension, tool, context file
 * (AGENTS.md, CLAUDE.md), skill, prompt template or MCP server. */
function probeArgv(model: string): string[] {
  return [
    "-p",
    "--no-session",
    "--no-extensions",
    "--no-tools",
    "--no-context-files",
    "--no-skills",
    "--no-prompt-templates",
    "--no-mcp",
    "--model",
    model,
    PI_PROBE_PROMPT,
  ];
}

/** `qcr scan doctor`: is this machine ready to run a scan where `[scan]
 * sandbox` says? Every check runs (a failed one never hides the next),
 * each failure naming its fix. */
export async function scanDoctor(d: DoctorDeps): Promise<DoctorReport> {
  const checks: DoctorCheck[] = [];
  const timeoutMs = d.piTimeoutMs ?? PI_PROBE_TIMEOUT_MS;
  const LOGIN = "qcr scan login";
  if (d.sandbox.sandbox === "docker") {
    const v = await d.docker(["version", "--format", "{{.Server.Version}}"]);
    const reachable = v.ok;
    checks.push(
      reachable
        ? { check: "docker", ok: true, detail: `docker ${v.stdout.trim()}` }
        : {
            check: "docker",
            ok: false,
            detail: `docker is not reachable: ${dockerFailureLine(v)}`,
            fix: 'start docker (or set [scan] sandbox = "host")',
          },
    );
    if (!reachable) {
      checks.push(
        { check: "image", ok: false, detail: "not checked — docker is not reachable" },
        { check: "pihome", ok: false, detail: "not checked — docker is not reachable" },
      );
    } else {
      const problem = await imageProblem(d.docker, d.sandbox.image, d.stamp());
      checks.push(
        problem === null
          ? { check: "image", ok: true, detail: `${d.sandbox.image} matches this checkout` }
          : { check: "image", ok: false, detail: problem, fix: "qcr scan rebuild" },
      );
      checks.push(await pihomeCheck(d, problem === null, timeoutMs, LOGIN));
    }
  } else {
    const pi = d.hostPi ?? hostPiProbe(d.hostPiEnv);
    const route = await askRoute(d);
    if (!route.ok) {
      // No model to ask: nothing is probed, and nothing is guessed.
      checks.push({
        check: "pi",
        ok: false,
        detail: `no model for a scan on this machine: ${route.error}`,
        fix: "qcr login (or run `pi` and /login), then qcr model",
      });
    } else {
      const r = await pi(probeArgv(route.model), { timeoutMs });
      const on = `${route.model} (${route.providerName}, ${route.credential})`;
      checks.push(
        r.ok
          ? { check: "pi", ok: true, detail: `pi on this machine answers on ${on}` }
          : {
              check: "pi",
              ok: false,
              detail: `pi on this machine did not answer on ${on}: ${dockerFailureLine(r)}`,
              fix: "qcr login, then qcr model",
            },
      );
    }
  }
  checks.push(repoCheck(d));
  const cut = d.cut();
  checks.push(
    cut.saved
      ? { check: "unit_cut", ok: true, detail: "a unit cut is saved" }
      : {
          check: "unit_cut",
          ok: false,
          detail:
            cut.problems.length > 0
              ? `the saved unit cut cannot be read: ${cut.problems.join("; ")}`
              : "no unit cut is saved — a scan reads by unit",
          fix: "qcr scan units propose, then qcr scan units show and qcr scan units save",
        },
  );
  return {
    ok: checks.every((c) => c.ok),
    sandbox: d.sandbox.sandbox,
    ...(d.note ? { note: d.note } : {}),
    reviewed_repo: d.reviewedRepo.trim() === "" ? d.reviewedRepo : hostCheckout(d.reviewedRepo),
    checks,
  };
}

/** The route, or why it could not be asked: a port that throws is an answer. */
async function askRoute(d: DoctorDeps): Promise<DoctorRoute> {
  try {
    return await d.route();
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

async function pihomeCheck(
  d: DoctorDeps,
  imageOk: boolean,
  timeoutMs: number,
  login: string,
): Promise<DoctorCheck> {
  const vol = d.sandbox.pihome_volume;
  // Asked first: `docker run` would create an empty volume. Only docker's
  // "no such volume" is a volume that is not there.
  const exists = await pihomeVolume(d.docker, vol);
  if (!exists.ok)
    return exists.missing
      ? {
          check: "pihome",
          ok: false,
          detail: `the companion's pi home volume ${vol} does not exist — never logged in`,
          fix: login,
        }
      : {
          check: "pihome",
          ok: false,
          detail: exists.error,
          fix: `make \`docker volume inspect ${vol}\` work here, then run qcr scan doctor again`,
        };
  if (!imageOk)
    return { check: "pihome", ok: false, detail: "not checked — the image must match first" };
  const read = await readLoginSummary(d.docker, d.sandbox.image, vol);
  if (!read.ok)
    return {
      check: "pihome",
      ok: false,
      detail: `the login in ${vol} cannot be read: ${read.error}`,
      fix: login,
    };
  // The model is the route's, asked where the scan would run: over this same
  // login, read-only. No provider is assumed and none is looked up by name.
  const route = await askRoute(d);
  if (!route.ok)
    return {
      check: "pihome",
      ok: false,
      detail: `${vol}: no model for a scan on this login: ${route.error}`,
      fix: login,
    };
  const now = (d.now ?? Date.now)();
  // The probed model's own login, when the login file holds one: a model may
  // also be on a credential pi found elsewhere (a key in the container's
  // environment), and then the route's words for it are all there is.
  const cred = read.summary[route.provider];
  const life =
    cred === undefined
      ? route.credential
      : cred.expires === null
        ? `a ${cred.type} login (no expiry)`
        : `access token good for ${lifeWords(cred.expires - now)} (until ${expiryText(cred.expires)})`;
  const on = `${route.providerName} ${life}`;
  // Only the logins the scan's models are on: another provider's short login
  // in the same pi home is not the scan's to refuse.
  const why = loginProblem(read.summary, now, route.providers);
  if (why !== null)
    return {
      check: "pihome",
      ok: false,
      detail: `${vol}: ${on} — ${why}`,
      fix: SCAN_AUTH_FIX,
    };
  // The probe runs the scan's own route: a refresh-disabled copy of the
  // read-only login in a private pi home, never the volume itself.
  const r = await d.docker(
    [
      "run",
      "--rm",
      ...PUBLIC_DNS.flatMap((x) => ["--dns", x]),
      ...loginMounts(vol).flatMap((m) => ["--mount", mountSpec(m)]),
      ...loginEnvArgv(),
      // The copy judges the logins the narrowed check above judged, and no
      // other: without this the probe would refuse on a login the scan
      // never uses.
      "--env",
      `${SCAN_AUTH_PROVIDERS_ENV}=${JSON.stringify(route.providers)}`,
      d.sandbox.image,
      "sh",
      "-c",
      'node --input-type=module -e "$0" && exec pi "$@"',
      SCAN_AUTH_COPY_SCRIPT,
      ...probeArgv(route.model),
    ],
    { timeoutMs },
  );
  return r.ok
    ? {
        check: "pihome",
        ok: true,
        detail: `${vol}: ${on}; pi on a read-only copy answers on ${route.model}`,
      }
    : {
        check: "pihome",
        ok: false,
        detail: `${vol}: ${on}; pi on a read-only copy did not answer on ${route.model}: ${dockerFailureLine(r)}`,
        fix: login,
      };
}

function repoCheck(d: DoctorDeps): DoctorCheck {
  const fix = "set [companion] reviewed_repo_dir (or QCR_REVIEWED_REPO) to the checkout to scan";
  const present = reviewedRepoPresence(d.reviewedRepo);
  if (!present.ok)
    return {
      check: "reviewed_repo",
      ok: false,
      detail:
        present.why === "unset" ? "no reviewed repo is set" : `no checkout at ${present.repo}`,
      fix,
    };
  const repo = present.repo;
  const git = (d.gitDirs ?? hostGitDirs)(repo);
  if (!git.ok)
    return {
      check: "reviewed_repo",
      ok: false,
      detail: `${repo} is not a git checkout git can read: ${git.error}`,
      fix,
    };
  return {
    check: "reviewed_repo",
    ok: true,
    detail:
      git.mounts.length > 0
        ? `${repo} (a worktree; its git dir ${git.mounts.join(", ")} is mounted read-only beside it)`
        : repo,
  };
}

/** The doctor's report in words: one line per check, its fix under it. */
export function renderDoctor(r: DoctorReport): string {
  const lines = [`Scan sandbox: ${r.sandbox}${r.note ? ` (${r.note})` : ""}`];
  for (const c of r.checks) {
    lines.push(`${c.ok ? "✓" : "✗"} ${c.check} — ${c.detail}`);
    if (!c.ok && c.fix) lines.push(`  fix: ${c.fix}`);
  }
  const failed = r.checks.filter((c) => !c.ok).length;
  lines.push(failed === 0 ? "All checks pass." : `${failed} check(s) failed.`);
  return lines.join("\n");
}
