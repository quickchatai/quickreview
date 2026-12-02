// Memory keys — mint, place, prove.
//
// A new operator gets working, CONFINED memory without ever learning what a
// memory key is: this step issues and places all three keys, and the one
// placement mistake that matters (the companion key landing where review
// sessions can read it) is a check, not a paragraph of prose.
//
// THE THREE KEYS AND WHERE EACH ONE MAY LIVE. This is the whole point of the
// step, and it is absolute (the companion boundary, docs/architecture/memory.md, "Keys and confinement"):
//
//   root      the SERVER's own credential. ONLY <secrets>/openviking_root_key,
//             0600, on the daemon host. Never a client credential, never in the
//             operator key file, never handed to a session or the companion.
//   reviewer  the one USER key the daemon and every review session hold.
//             <secrets>/openviking_reviewer_key AND the operator key file.
//   companion the companion's own USER key. ONLY the operator key file (0600).
//             NEVER on the daemon side: review sessions run in that container,
//             and a companion key they could read would defeat the confinement
//             this whole design exists to enforce.
//
// The compose route mounts the WHOLE secrets dir into the container read-only,
// so the key file must never sit inside it. Its documented home is the
// operator home, outside every mounted dir; `resolveKeysFile` refuses any
// layout that would put it inside a dir the container mounts anyway (the
// secrets dir, the config home, the live config's directory, the checkout,
// the shared login dir — `keysFileConfinement`), rather than writing a key
// into a mounted directory.
//
// IDEMPOTENT BY CONSTRUCTION. An existing key is left exactly alone: minting
// asks the server for the key a user ALREADY has instead of issuing a second
// one, and a local file that already holds a value is never overwritten. A
// rotation would orphan every copy already distributed — the daemon's secrets
// mount, the operator's key file — so nothing here rotates, ever. A local value
// that disagrees with the server is reported red, not "fixed".
//
// TWO PHASES, because the two halves need different things:
//   A. the root key is minted and placed OFFLINE — it must be in the secrets
//      dir BEFORE the daemon container boots, since the entrypoint renders it
//      into ov.conf (no root key ⇒ the server degrades to auth_mode=dev and
//      confinement is not enforced);
//   B. the USER keys can only come from a RUNNING server (it mints them), so
//      that half needs the stack up. Running this step before bring-up lands
//      phase A and says plainly that phase B is waiting; re-run it after
//      bring-up and it completes. The engine's resume re-verification is what
//      makes that a normal flow rather than a special case.
//
// VERIFICATION IS THE EXISTING FOUR-CELL CONFINEMENT MATRIX
// (scripts/companion-memory-forward.mjs `runVerify`) — not a second proof.
// A FAILED row fails the step; an INCONCLUSIVE row also fails it. Inconclusive
// means the probe could not tell (a 404, a 5xx, a 200 carrying an error
// envelope), and "could not tell" has never been a pass for this matrix.
//
// DECLINING IS LEGAL AND LOUD. An operator who says no to memory setup gets the
// documented memory-less mode — rounds still run (context assembly resolves
// empty and never blocks or delays a round), the TUI's Memory tab paints its
// store row red, the EOD curator and the [feedback] sink have nowhere to write.
// The step records the choice, mints and places nothing, and writes exactly ONE
// thing: `[openviking] enabled = false` in config.toml — the daemon's word for
// "off". Without it the daemon cannot tell a declined install from
// a broken one: memory health reads a missing reviewer key as the credential
// failure it would be on an install that wanted memory, and wakes the overseer,
// paints the board and files a ticket for a choice. Configuring memory later
// switches it back on. It never wedges and never crashes.
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import {
  OPENVIKING_DEFAULTS,
  isBareFileName,
  parseConfig,
  sandboxRoot as appRoot,
} from "../../config.js";
import { configHome, locateKeysFile, locateSecrets } from "../../install.js";
import { tuiMemoryBaseUrl } from "../../tui/memoryurl.js";
import { shellQuote } from "../../tui/remote.js";
import { COMPOSE_MEMORY_CONTAINER, composeMemoryFor } from "../../tui/route.js";
import { CHOICE_KEYS, MEMORY_CHOICE_IDS, type MemoryChoice } from "../choices.js";
import { deliverConfigChange } from "./configdelivery.js";
import {
  BROUGHT_UP_CHOICE_KEY,
  configMountOf,
  MEMORY_HOST,
  memoryEndpointPatch,
} from "./bringup.js";
import {
  MEMORY_SERVICE,
  composeArgs,
  composePs,
  memoryOn,
  configPath,
  interviewConfigPath,
  isUp,
  nodeStreamRunner,
  readEnvText,
  readTextOrNull,
  rootOf,
  secretsDirFor,
  serviceRow,
  writeAtomic,
} from "./compose.js";
import { assertNoDryRunEdit, patchToml, type TomlEdit } from "./configfill.js";
import { readEnvKey, readTomlKey } from "./ingress.js";
import { COMPANION_VARS, REVIEWER_VAR, parseKeysEnv } from "../../memory/keysenv.js";
import { PI_LOGIN_DIR_ENV } from "./loginshare.js";
import { topologyOf } from "./topology.js";
import {
  remoteFactsFor,
  stackTransportFor,
  vmMemoryContainer,
  type RemoteFacts,
  type TransportOptions,
} from "./transport.js";
import type { CheckResult, OnboardingStep, StepContext, StepReport } from "../engine.js";
import type { StepForwardRequest } from "../stepforward.js";

export const MEMORY_STEP_ID = "memory";
/** Recorded choice: "configure" (default) | "declined". */
export const MEMORY_CHOICE_KEY = CHOICE_KEYS.memory;
export const MEMORY_RESTART_CHOICE_KEY = CHOICE_KEYS.memoryRestartOwed;
/** The restart obligation as a file in the state dir, written before the
 * switch reaches config.toml and removed once its delivery is done: choices
 * and step data are saved only when the run returns, so a run interrupted
 * during the delivery leaves this file behind and the restart stays owed. */
function restartOwedMarker(ctx: StepContext): string {
  return join(ctx.adapters.paths.stateDir, "onboarding", "memory.restart-owed");
}

/** Whether a memory switch's daemon restart is still owed: the marker an
 * interrupted run leaves behind, else the recorded choice, else (no choice
 * recorded) the step data's flag. */
function restartOwedNow(ctx: StepContext): boolean {
  if (existsSync(restartOwedMarker(ctx))) return true;
  const recorded = ctx.choices[MEMORY_RESTART_CHOICE_KEY];
  return typeof recorded === "boolean" ? recorded : ctx.data.restart_owed === true;
}

/** Private placement bookkeeping; verification follows the current locator. */
export const KEYS_FILE_CHOICE_KEY = "openviking_keys_file";

export const REVIEWER_USER = "reviewer";
export const COMPANION_USER = "companion";

/** Secret FILE NAMES — taken from the one config authority so this step cannot
 * drift from the entrypoint, ansible and the secrets wizard. These are the
 * defaults; `keyFileNames` reads the ones the live config.toml sets. */
export const ROOT_KEY_FILE = OPENVIKING_DEFAULTS.root_key_file;
export const REVIEWER_KEY_FILE = OPENVIKING_DEFAULTS.reviewer_key_file;

/** The root and reviewer key file names in the secrets dir. */
export interface KeyFileNames {
  root: string;
  reviewer: string;
}

/** The names the memory sidecar's entrypoint and the daemon's loader read:
 * config.toml's `[openviking] root_key_file` / `reviewer_key_file`, else the
 * defaults (a missing config reads as the defaults there too). A config that
 * does not load gives the names as written, when it writes them: the config
 * refuses a name that is not bare (`isBareFileName`), and this step must say
 * which, never write the keys under the defaults it does not name. */
export function keyFileNames(configText: string | null): KeyFileNames {
  if (configText !== null) {
    try {
      const ov = parseConfig(configText).openviking;
      return { root: ov.root_key_file, reviewer: ov.reviewer_key_file };
    } catch {
      return {
        root: readTomlKey(configText, "openviking", "root_key_file") ?? ROOT_KEY_FILE,
        reviewer: readTomlKey(configText, "openviking", "reviewer_key_file") ?? REVIEWER_KEY_FILE,
      };
    }
  }
  return { root: ROOT_KEY_FILE, reviewer: REVIEWER_KEY_FILE };
}

/** The configured names that are not one plain file name inside the secrets
 * dir (the config's own rule, `isBareFileName`), as `key = "value"` for a
 * check detail. */
function nonBareKeyFileNames(names: KeyFileNames): string[] {
  return (
    [
      ["root_key_file", names.root],
      ["reviewer_key_file", names.reviewer],
    ] as const
  )
    .filter(([, v]) => !isBareFileName(v))
    .map(([k, v]) => `${k} = ${JSON.stringify(v)}`);
}

/** The operator key file's three variables (docs/architecture/memory.md, "Keys and confinement").
 * `OPENVIKING_API_KEY` is the companion extension's own identity. */
export { COMPANION_VARS, REVIEWER_VAR };

/** Where the daemon container mounts the secrets dir, read-only — the same
 * path on both routes (docker-compose.yml, the playbook's container task). */
export const CONTAINER_SECRETS_DIR = "/opt/quickreview/secrets";

// ---- the two script modules this step drives (never reimplemented) ----------

/** The slice of `scripts/openviking-provision.mjs` used here. The script is
 * untyped, build-free ESM (the container entrypoint runs it before any build),
 * so this interface IS the contract — `tests/onboard-memory.test.ts` checks the
 * real module still satisfies it. */
export interface ProvisionModule {
  readyButEmbedding?(body: unknown): string | null;
  mintRootKey(): string;
  mintUserKeys(opts: {
    base: string;
    account: string;
    users: string[];
    rootKey: string;
    fetchFn: typeof fetch;
    log?: (line: string) => void;
  }): Promise<{
    keys: Record<string, string>;
    created: string[];
    kept: string[];
    missing: string[];
    ok: boolean;
    detail: string;
  }>;
}

/** The slice of `scripts/companion-memory-forward.mjs` used here: the ONE
 * four-cell confinement matrix in the repo. */
export interface MatrixModule {
  runVerify(opts: {
    base: string;
    keys: { companion?: string; reviewer?: string };
    env?: NodeJS.ProcessEnv;
    fetchFn: typeof fetch;
    write?: boolean;
    log?: (line: string) => void;
  }): Promise<{ rows: MatrixRow[]; failed: number; unclear: number }>;
}

export interface MatrixRow {
  who: string;
  ns: string;
  want: string;
  why: string;
  observed: string;
  verdict: string;
  detail: string;
}

export interface MemoryStepOptions {
  /** Daemon-side secrets dir (default `$QC_SECRETS_DIR`, else the install locator's answer). */
  secretsDir?: string;
  /** Operator-side key file (default: the install locator's answer; refused
   * when it would sit inside a dir the container mounts). */
  keysFile?: string;
  /** OpenViking endpoint. Default: `$QCR_OV_BASE`, else the endpoint the TUI
   * reaches memory at (`tuiMemoryBaseUrl` — the memory forward's loopback
   * listener, `QCR_MEMORY_PORT` honoured). */
  base?: string;
  account?: string;
  env?: NodeJS.ProcessEnv;
  home?: string;
  transport?: TransportOptions;
  loadProvision?: () => Promise<ProvisionModule>;
  loadMatrix?: () => Promise<MatrixModule>;
}

// ---- path rules -------------------------------------------------------------

/** The install locator's answer: a set `[github] secrets_dir`
 * first — exactly as the daemon's loader and the compose mount read it — then
 * `$QC_SECRETS_DIR`, then `<config home>/secrets`. */
export function resolveSecretsDir(
  env: NodeJS.ProcessEnv,
  home: string,
  configured?: string | null,
): string {
  return resolve(
    locateSecrets({ configured, override: env.QC_SECRETS_DIR, env: { ...env, HOME: home } }).path,
  );
}

/** The documented key-file location — the install locator's, the
 * same one `keysFilePath` in the TUI and the forward read. */
export function documentedKeysFile(env: NodeJS.ProcessEnv, home: string): string {
  return resolve(locateKeysFile({ env: { ...env, HOME: home } }).path);
}

/** The absolute path with symlinks resolved through its nearest existing
 * ancestor, so a path that reaches a mounted dir through a link is seen there. */
function canonical(path: string): string {
  const abs = resolve(path);
  const tail: string[] = [];
  let at = abs;
  for (;;) {
    try {
      return join(realpathSync(at), ...tail.reverse());
    } catch {
      const up = dirname(at);
      if (up === at) return abs;
      tail.push(at.slice(up.length).replace(/^[\\/]+/, ""));
      at = up;
    }
  }
}

/** Is `file` inside `dir`? (A file IN the daemon-side secrets dir is readable by
 * every review session on the compose route — the whole dir is bind-mounted.) */
export function isInside(dir: string, file: string): boolean {
  const d = canonical(dir).replace(new RegExp(`${sep}$`), "");
  const f = canonical(file);
  return f === d || f.startsWith(`${d}${sep}`);
}

export interface KeysFileChoice {
  path: string;
  /** The key file would sit inside a dir the container mounts — refused. */
  unsafe: boolean;
  note: string;
}

/**
 * Where the operator key file goes.
 *
 * The companion key lives in that file, so the file must not be inside the
 * daemon-side secrets dir (`docker-compose.yml` mounts `$QCR_SECRETS_DIR`
 * read-only at `/opt/quickreview/secrets`) nor inside the install's config home
 * (mounted read-only too), or it would be one `cat` away from every review
 * session. Its default home is the operator home, outside both. A
 * layout that puts it inside either anyway — a pinned `QCR_OPENVIKING_KEYS`,
 * or a secrets dir that contains the operator home — is refused rather than
 * quietly moved: there is no other documented place to move it to.
 */
export function resolveKeysFile(
  secretsDir: string,
  env: NodeJS.ProcessEnv,
  home: string,
  mounted: readonly string[] = [],
): KeysFileChoice {
  const pinned = (env.QCR_OPENVIKING_KEYS ?? "").trim() !== "";
  const candidate = documentedKeysFile(env, home);
  return keysFileConfinement(candidate, secretsDir, env, home, mounted, pinned);
}

/**
 * Is a key file at `path` confined — outside EVERY directory the daemon
 * container mounts? Those are the secrets dir, the install's config home,
 * and whatever the caller adds: bring-up mounts the directory of
 * the live config.toml (wherever `QCR_CONFIG` points, `configMountOf`), the
 * whole checkout (read-write, at /opt/quickreview/sandbox) and the host login
 * dir the project `.env` shares (`QCR_PI_LOGIN_DIR`). A key file inside any of
 * them is one `cat` away from every review session.
 */
export function keysFileConfinement(
  path: string,
  secretsDir: string,
  env: NodeJS.ProcessEnv,
  home: string,
  mounted: readonly string[] = [],
  pinned = true,
): KeysFileChoice {
  const fix = pinned
    ? "Point it at a path outside that directory and run this step again."
    : "Point the secrets dir elsewhere, or set QCR_OPENVIKING_KEYS to a path outside it, and run this step again.";
  const what = pinned ? "QCR_OPENVIKING_KEYS points" : `the key file's home ${path} sits`;
  if (isInside(secretsDir, path)) {
    return {
      path,
      unsafe: true,
      note:
        `${what} inside the daemon-side secrets dir (${secretsDir}), which the container mounts read-only — ` +
        `a review session could read the companion key there. ${fix}`,
    };
  }
  const cfgHome = configHome({ ...env, HOME: home });
  const places: Array<[string, string]> = [
    [cfgHome, `the install's config home (${cfgHome}), which the container mounts read-only`],
    ...mounted.map((dir): [string, string] => [dir, `${dir}, which the daemon container mounts`]),
  ];
  for (const [dir, label] of places) {
    if (isInside(dir, path)) {
      return {
        path,
        unsafe: true,
        note: `${what} inside ${label} — a review session could read the companion key there. ${fix}`,
      };
    }
  }
  return { path, unsafe: false, note: "" };
}

// ---- small file helpers (0600 everywhere) -----------------------------------

function writePrivate(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = join(dirname(path), `.${path.split(sep).at(-1)}.tmp`);
  writeFileSync(tmp, content, { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, path);
  chmodSync(path, 0o600);
}

/** A secret file's value, or "" (an unreadable secret is a degraded mode). */
export function readSecretFile(path: string): string {
  try {
    return readFileSync(path, "utf8").trim();
  } catch {
    return "";
  }
}

/** Why a file that EXISTS could not be read (its errno code), or null when it
 * is absent or readable. The readers above fold both into "empty" — right for
 * reporting, wrong before a write: an unreadable key is not a missing one, and
 * replacing it would rotate a key (or drop variables) we could not even see. */
export function unreadableReason(path: string): string | null {
  try {
    readFileSync(path);
    return null;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return code === "ENOENT" ? null : (code ?? String(err));
  }
}

function unreadableCheck(name: string, path: string, why: string): CheckResult {
  return {
    name,
    ok: false,
    detail:
      `${path} exists but cannot be read (${why}) — left untouched: writing over it would rotate or drop keys that are ` +
      "already in use. Fix its ownership/permissions and run this step again.",
  };
}

/** `KEY=value` lines → map: the one shared parser (`src/memory/keysenv.ts`). */
export const parseKeysFile = parseKeysEnv;

export function readKeysFile(path: string): Record<string, string> {
  try {
    return parseKeysFile(readFileSync(path, "utf8"));
  } catch {
    return {};
  }
}

/** Render the key file, preserving any variables already in it that we do not
 * own. Values already present are never replaced — that is the no-rotation rule
 * at the file level. */
export function renderKeysFile(
  existing: Record<string, string>,
  next: Record<string, string>,
): string {
  const merged: Record<string, string> = { ...existing };
  for (const [k, v] of Object.entries(next)) {
    if (v && !merged[k]) merged[k] = v;
  }
  const head = [
    "# OpenViking USER keys — the operator's copy (written by qcr onboard).",
    "# BOTH user keys, and never a root or admin key: an admin key lists every",
    "# user key in plaintext. The companion key must never reach the daemon-side",
    "# secrets dir — review sessions run in that container.",
    "# 0600. Read by the TUI, the companion container (--env-file) and",
    "# scripts/companion-memory-forward.mjs.",
  ];
  const body = Object.entries(merged).map(([k, v]) => `${k}=${v}`);
  return `${[...head, ...body].join("\n")}\n`;
}

/** An existing key file with the variables it lacks added at the end: every
 * line already there (comments, and assignments `parseKeysFile` does not read,
 * such as lowercase names) is kept byte for byte, and no value is replaced. An
 * empty or absent file is rendered whole, with the header. */
export function mergeKeysFile(existingText: string, next: Record<string, string>): string {
  if (existingText.trim() === "") return renderKeysFile({}, next);
  const existing = parseKeysFile(existingText);
  const added = Object.entries(next)
    .filter(([k, v]) => v && !existing[k])
    .map(([k, v]) => `${k}=${v}`);
  if (added.length === 0) return existingText;
  const sep = existingText.endsWith("\n") ? "" : "\n";
  return `${existingText}${sep}${added.join("\n")}\n`;
}

/** Every file under `dir`, at any depth (the whole tree is bind-mounted),
 * whose contents contain `value`. The companion-key negative assertion runs
 * through this. A symlinked directory is not descended: its target is not
 * part of the mount. */
export function filesContaining(dir: string, value: string): string[] {
  if (!value || !existsSync(dir)) return [];
  const hits: string[] = [];
  const walk = (at: string): void => {
    let names: string[];
    try {
      names = readdirSync(at);
    } catch {
      return;
    }
    for (const name of names) {
      const path = join(at, name);
      try {
        if (lstatSync(path).isDirectory()) {
          walk(path);
          continue;
        }
        if (!statSync(path).isFile()) continue;
        if (readFileSync(path, "utf8").includes(value)) hits.push(path);
      } catch {
        /* unreadable file — cannot leak what we cannot read here either */
      }
    }
  };
  walk(dir);
  return hits;
}

function modeOk(path: string): boolean {
  try {
    return (statSync(path).mode & 0o077) === 0;
  } catch {
    return false;
  }
}

// ---- choices ----------------------------------------------------------------

export type { MemoryChoice };

/** The two answers — the tool schema's enum, the guards and the refusal text
 * all read this one list. */
export { MEMORY_CHOICE_IDS } from "../choices.js";

function isMemoryChoice(value: unknown): value is MemoryChoice {
  return (MEMORY_CHOICE_IDS as readonly unknown[]).includes(value);
}

/**
 * Read a typed answer as a choice, or `null` when it is neither a yes nor a
 * no. An empty answer is the [Y/n] prompt's default, "configure"; anything
 * unrecognised is null, so the step refuses with the options rather than
 * guessing — a guessed "configure" mints keys and turns memory on, and a
 * guessed "declined" turns memory off. Each word must be whole: "need more
 * information" is not a no.
 */
export function normalizeMemoryChoice(answer: string | undefined): MemoryChoice | null {
  const text = (answer ?? "").trim();
  if (text === "") return "configure";
  if (/^(n|no|nope|skip|declin(e|ed|ing)?|later|without)\b/i.test(text)) return "declined";
  if (/^(y|yes|yep|yeah|sure|ok|okay|configure|set ?up)\b/i.test(text)) return "configure";
  return null;
}

/** The refusal for an answer that is not a recognised choice. */
export function memoryChoiceOfferCheck(answer: string): CheckResult {
  return {
    name: "choice",
    ok: false,
    detail:
      `"${answer.trim()}" is not a recognised answer — pick one of ${MEMORY_CHOICE_IDS.join(" | ")} and call this ` +
      'step again with it (choice: "<id>"): "configure" sets memory up, "declined" runs the reviewer memory-less.',
  };
}

export const DECLINED_CHECKS: readonly CheckResult[] = [
  {
    name: "memory",
    ok: true,
    detail:
      "memory setup DECLINED — running memory-less, which is a legal mode: rounds still run (context assembly resolves " +
      "empty and never blocks or delays a round), the TUI's Memory tab paints its MEMORY STORE row red, and the EOD " +
      "curator and the [feedback] sink have nowhere to write. No key was minted or placed. Re-run this step with " +
      'choice "configure" to set memory up later.',
  },
];

/** The check row that reports the daemon's on/off switch. */
export const MEMORY_SWITCH_CHECK = "memory-switch";

/** The check row that says phase B waits on a server not answering yet. */
export const MEMORY_SERVER_CHECK = "memory-server";

/** The check row that refuses to send the root key to an endpoint not shown
 * to be this installation's. */
export const MEMORY_ENDPOINT_CHECK = "memory-endpoint";

/** Why the root key was not sent to `base`, and the two ways forward. */
function endpointUnprovenDetail(base: string): string {
  return (
    `the server answering at ${base} is not shown to be this installation's memory engine: this step did not open the ` +
    "forward there (something else already listens — `qcr tui`, the forward's systemd unit, or a forward to another " +
    "install), so the server's root key was not sent to it. Stop that forward and run this step again: the step opens " +
    `its own, to this installation. If it is this installation's, name it with QCR_OV_BASE=${base} and run this step again.`
  );
}

/** A run that landed phase A (the root key) and stopped only because the
 * server is not up yet: on a stack not running memory, the bring-up starts
 * it and the memory_user_keys step finishes phase B. Any other failure is a
 * failure. */
export function waitsOnServer(checks: readonly CheckResult[]): boolean {
  const failed = checks.filter((c) => !c.ok);
  return (
    failed.length > 0 &&
    failed.every((c) => c.name === MEMORY_SERVER_CHECK) &&
    checks.some((c) => c.name === "root-key" && c.ok)
  );
}

/**
 * Tell the DAEMON the operator's answer: `[openviking] enabled =
 * false` on a decline — its word for "off", under which memory health reports
 * "not monitored" and raises nothing — and back to `true` when memory is
 * configured over an earlier decline. Configuring never ADDS the key: an
 * install that never said "off" stays exactly as it is, except that on a
 * compose stack already brought up the daemon is pointed at the memory
 * sidecar when it is not yet. The patched text is
 * parsed by the daemon's own loader before it is written, like every other
 * wizard config write. Returns the row to report, or null when there is
 * nothing to say (configuring an install that is already on).
 */
function switchMemory(ctx: StepContext, on: boolean): CheckResult | null {
  const path = interviewConfigPath(ctx);
  const text = readTextOrNull(path);
  if (text === null) {
    return on
      ? null
      : {
          name: MEMORY_SWITCH_CHECK,
          ok: false,
          detail:
            `${path} does not exist yet, so the daemon cannot be told memory is OFF — without that it reads the missing ` +
            "reviewer key as a credential failure and wakes the overseer about it. Run the config_fill step, then this step again",
        };
  }
  const current = readTomlKey(text, "openviking", "enabled");
  // Switching on, on this computer: bring-up leaves a memory-off config's
  // endpoint as it was, so the daemon is also pointed at the compose stack's
  // memory sidecar here (the server route's endpoint is the inventory step's)
  // — over a decline, and on a stack brought up while memory was off whose
  // `enabled` already says on again.
  const flip = on ? current === "false" : true;
  const stackUp = typeof ctx.choices[BROUGHT_UP_CHOICE_KEY] === "string";
  const point = on && topologyOf(ctx.choices) === "local" && (flip || stackUp);
  if (on && !flip && (!point || memoryEndpointPatch(text) === null)) return null;
  if (!on && current === "false") {
    return {
      name: MEMORY_SWITCH_CHECK,
      ok: true,
      detail: `[openviking] enabled = false already in ${path} — the daemon reports memory "not monitored" and raises no memory alert`,
    };
  }
  const edits: TomlEdit[] = flip
    ? [{ section: "openviking", key: "enabled", value: on ? "true" : "false" }]
    : [];
  assertNoDryRunEdit(edits);
  let patched = flip ? patchToml(text, edits) : text;
  const pointed = point ? memoryEndpointPatch(patched) : null;
  if (pointed !== null) patched = pointed;
  try {
    parseConfig(patched);
  } catch (err) {
    return {
      name: MEMORY_SWITCH_CHECK,
      ok: false,
      detail: `[openviking] ${flip ? `enabled = ${on ? "true" : "false"}` : `endpoint = "remote" / host = "${MEMORY_HOST}"`} would not load in ${path}: ${String(err)} — nothing was written`,
    };
  }
  writeAtomic(restartOwedMarker(ctx), `${ctx.adapters.clock().toISOString()}\n`);
  writeAtomic(path, patched);
  return {
    name: MEMORY_SWITCH_CHECK,
    ok: true,
    detail: !on
      ? `[openviking] enabled = false written to ${path} — the daemon's word for "off": memory health reports "not monitored" ` +
        "and raises no memory alert after the daemon reloads it"
      : flip
        ? `[openviking] enabled = true written to ${path} (it said false from an earlier decline)` +
          `${pointed !== null ? `, with endpoint = "remote" and host = "${MEMORY_HOST}" for the memory sidecar` : ""} — ready for the daemon to reload`
        : `[openviking] endpoint = "remote" and host = "${MEMORY_HOST}" written to ${path} — the stack's daemon still ` +
          "pointed at an engine of its own (bring-up leaves that alone while memory is off); ready for the daemon to reload",
  };
}

/**
 * Deliver the memory switch to the compose stack's memory sidecar: it reads
 * `[openviking] enabled` once, at boot (off, it idles), so a running sidecar
 * is recreated to read the value on disk. null when it is not running: it
 * reads the value when it starts. A Docker that cannot be asked is a red row,
 * and the caller keeps the restart owed.
 */
async function recreateMemorySidecar(
  ctx: StepContext,
  options: TransportOptions | undefined,
): Promise<CheckResult | null> {
  const name = "memory-restart";
  const root = rootOf(ctx.adapters);
  const ps = await composePs(ctx.adapters.runner, root);
  if (!ps.ok)
    return {
      name,
      ok: false,
      detail: `could not ask Docker whether the memory sidecar runs (${ps.detail}) — the config is on disk; run this step again`,
    };
  if (!isUp(serviceRow(ps.rows, MEMORY_SERVICE))) return null;
  const argv = composeArgs(root, ["up", "-d", "--no-deps", "--force-recreate", MEMORY_SERVICE]);
  const line = `docker compose ${argv.slice(3).join(" ")}`;
  const r = await (options?.stream ?? nodeStreamRunner).run("docker", argv, (l) =>
    ctx.adapters.log?.(l),
  );
  return r.code === 0
    ? { name, ok: true, detail: "the memory sidecar was recreated and reads the value on disk" }
    : {
        name,
        ok: false,
        detail:
          `\`${line}\` exited ${r.code}: ${(r.stderr || r.stdout).trim().slice(0, 400) || "no output"} — ` +
          "the sidecar still runs with the old value; run this step again",
      };
}

/** Verify's half of the switch for a configured install: the daemon must not
 * have been told memory is OFF since. */
function switchStillOn(ctx: StepContext): CheckResult | null {
  const path = interviewConfigPath(ctx);
  const text = readTextOrNull(path);
  if (text === null || memoryOn(text)) return null;
  return {
    name: MEMORY_SWITCH_CHECK,
    ok: false,
    detail:
      `memory is configured, but ${path} says [openviking] enabled = false — the daemon runs memory-less whatever the ` +
      'keys prove. Run this step again with choice "configure" to switch it back on',
  };
}

/** Verify's half of the switch: a declined install must still SAY off. */
function switchStillOff(ctx: StepContext): CheckResult {
  const path = interviewConfigPath(ctx);
  const text = readTextOrNull(path);
  return text !== null && !memoryOn(text)
    ? { name: MEMORY_SWITCH_CHECK, ok: true, detail: `[openviking] enabled = false in ${path}` }
    : {
        name: MEMORY_SWITCH_CHECK,
        ok: false,
        detail:
          text === null
            ? `${path} is not readable — the daemon cannot be told memory is OFF; run this step again`
            : `memory was declined but ${path} does not say [openviking] enabled = false — the daemon will read the missing ` +
              "reviewer key as a credential failure and wake the overseer; run this step again",
      };
}

// ---- the step ---------------------------------------------------------------

/** The forward script the operator runs, under the app's own package root
 * (src/config.ts `sandboxRoot`): the checkout, the installed package or the
 * image tree, never the stack dir a package-manager install keeps its state
 * in, which holds no scripts/. */
const forwardScript = (): string => join(appRoot(), "scripts", "companion-memory-forward.mjs");

/** The two scripts, from the app's own package root (as `forwardScript`). */
function defaultLoaders(): {
  provision: () => Promise<ProvisionModule>;
  matrix: () => Promise<MatrixModule>;
} {
  // Dynamic, by file URL, for the same reason src/tui/memforward.ts does it:
  // both scripts are dependency-free ESM outside tsconfig's include, and a
  // static import would either drag them into the build or fork their logic.
  return {
    provision: () =>
      import(
        pathToFileURL(join(appRoot(), "scripts", "openviking-provision.mjs")).href
      ) as Promise<ProvisionModule>,
    matrix: () => import(pathToFileURL(forwardScript()).href) as Promise<MatrixModule>,
  };
}

async function serverReady(
  fetchFn: typeof fetch,
  base: string,
  provision: ProvisionModule,
): Promise<{ ok: boolean; detail: string; answering: boolean }> {
  try {
    const res = await fetchFn(`${base}/ready`, { signal: AbortSignal.timeout(10_000) });
    let ok = res.status >= 200 && res.status < 300;
    let detail = `HTTP ${res.status}`;
    if (!ok) {
      try {
        const text =
          typeof res.text === "function" ? await res.text() : JSON.stringify(await res.json());
        if (text.trim()) detail += `: ${text.trim().slice(0, 500)}`;
        const embedding = provision.readyButEmbedding?.(JSON.parse(text));
        if (embedding != null) {
          ok = true;
          detail += "; user provisioning can use the admin API despite the embedder failure";
        }
      } catch {
        /* The HTTP answer still establishes reachability. */
      }
    }
    return { ok, detail, answering: true };
  } catch (err) {
    return {
      ok: false,
      detail: err instanceof Error ? err.message : String(err),
      answering: false,
    };
  }
}

interface Resolved {
  secretsDir: string;
  keys: KeysFileChoice;
  base: string;
  /** `base` is the operator's own choice (`QCR_OV_BASE`, or the option). */
  pinned: boolean;
  account: string;
  env: NodeJS.ProcessEnv;
  home: string;
  mounted: string[];
}

function resolvePaths(opts: MemoryStepOptions, ctx: StepContext): Resolved {
  const env = opts.env ?? process.env;
  const home = opts.home ?? homedir();
  // The dir the compose bring-up mounts (`secretsDirFor`): the same
  // precedence, and a relative value resolved against the stack root.
  const secretsDir = opts.secretsDir
    ? resolve(opts.secretsDir)
    : secretsDirFor(ctx.adapters, ctx.choices, { ...env, HOME: home });
  const mounted = daemonMounts(ctx, home);
  const keys = opts.keysFile
    ? keysFileConfinement(resolve(opts.keysFile), secretsDir, env, home, mounted)
    : resolveKeysFile(secretsDir, env, home, mounted);
  // The endpoint is the memory forward's loopback listener on both routes —
  // the engine is never published on a host port (docker-compose.yml, the
  // playbook) — so this step reaches memory exactly where the TUI does.
  const named = (env.QCR_OV_BASE ?? "").trim();
  const base = opts.base ?? (named || tuiMemoryBaseUrl(env));
  const account = opts.account ?? ((env.QCR_OV_ADMIN_ACCOUNT ?? "").trim() || "default");
  const pinned = opts.base !== undefined || named !== "";
  return { secretsDir, keys, base, pinned, account, env, home, mounted };
}

/** The host dirs bring-up mounts into the daemon container besides the
 * secrets dir and the config home: the live config's directory
 * (`configMountOf`), the checkout, and the host login dir the project `.env`
 * shares with the daemon (`QCR_PI_LOGIN_DIR`, mounted at /opt/qcr/login). */
function daemonMounts(ctx: StepContext, home: string): string[] {
  const root = rootOf(ctx.adapters);
  const login = loginMountOf(root, home);
  return [configMountOf(ctx.adapters.paths.configPath).dir, root, ...(login ? [login] : [])];
}

/** The host directory `QCR_PI_LOGIN_DIR` in the project `.env` names, read as
 * Compose reads a volume source: an absolute path, `~`, or a path starting
 * with `.` (against the project dir) is a bind mount; anything else (unset,
 * or a name) is a named volume, no host directory. */
function loginMountOf(root: string, home: string): string | null {
  const raw = (readEnvKey(readEnvText(root), PI_LOGIN_DIR_ENV) ?? "").trim();
  if (raw.startsWith("/")) return raw;
  if (raw === "~" || raw.startsWith("~/")) return join(home, raw.slice(1));
  if (raw.startsWith(".")) return resolve(root, raw);
  return null;
}

/**
 * The forward's own flags for THIS install: the alias, container and sudo the
 * transport reads from config.toml ([tui] container / sudo_docker), on the
 * laptop route the compose memory sidecar's container name (the engine runs
 * there, not in the daemon). Rendered in full — the
 * script's built-in defaults name the maintainers' own host, never yours —
 * and `install` writes the same flags into the systemd unit.
 */
export function forwardFlags(ctx: StepContext): string {
  const facts = remoteFactsFor(ctx.adapters, ctx.choices);
  const sudo = facts.sudo ? [] : ["--no-sudo"];
  const enginePort = configuredEnginePort(ctx);
  const port = enginePort !== undefined ? ["--remote-port", String(enginePort)] : [];
  if (topologyOf(ctx.choices) === "vm") {
    return [
      "--ssh-host",
      shellQuote(facts.alias || "<your-ssh-alias>"),
      "--container",
      shellQuote(facts.memoryContainer),
      ...sudo,
      ...port,
    ].join(" ");
  }
  // The memory sidecar's container NAME (stable across a recreate, unlike its
  // id), resolved by the operator's shell from the repo root.
  return [
    "--local",
    "--container",
    `"$(${facts.sudo ? "sudo " : ""}docker compose ps --format '{{.Name}}' ${MEMORY_SERVICE})"`,
    ...sudo,
    ...port,
  ].join(" ");
}

/** `[openviking] port` when the live config names one other than the
 * default: where the engine listens inside its container, which the forward
 * dials (the script's `--remote-port`). Undefined for the default, a config
 * not written yet or one that does not load — the script's default is the
 * config's default. */
function configuredEnginePort(ctx: Pick<StepContext, "adapters">): number | undefined {
  const text = readTextOrNull(configPath(ctx.adapters));
  if (text === null) return undefined;
  let port: number;
  try {
    port = parseConfig(text).openviking.port;
  } catch {
    return undefined;
  }
  return port === OPENVIKING_DEFAULTS.port ? undefined : port;
}

/** What a forward request is built from: the wizard's adapters (the config,
 * the stack root) and its recorded choices (the topology, the ssh alias). */
type ForwardPlace = Pick<StepContext, "adapters" | "choices">;

/**
 * The memory forward this install's engine is reached through, as this step
 * opens it: its listener at `baseUrl`, the app's forward script, the memory
 * container, the docker privilege, the engine's port and, on the server
 * route, the ssh alias. Null on the server route with no alias recorded:
 * there is nowhere to forward to. The home opens the same forward for the
 * reviews it starts (src/home/memory.ts).
 */
export function memoryForwardRequest(at: ForwardPlace, baseUrl: string): StepForwardRequest | null {
  const vm = topologyOf(at.choices) === "vm";
  const facts = remoteFactsFor(at.adapters, at.choices);
  if (vm && facts.alias === "") return null;
  const enginePort = configuredEnginePort(at);
  return {
    baseUrl,
    repoRoot: appRoot(),
    container: forwardMemoryContainer(at, facts),
    sudoDocker: facts.sudo,
    ...(enginePort !== undefined ? { remotePort: enginePort } : {}),
    ...(vm ? { sshHost: facts.alias } : {}),
  };
}

/** The container the step's own forward relays into: on the server route,
 * the deploy's memory sidecar by the server transport's rule
 * (transport.ts `vmMemoryContainer`); on this machine, by the TUI's own rule
 * (src/tui/route.ts): `[tui] memory_container` when the config names one,
 * else the `-memory-N` sidecar of a compose `-daemon-N` container, else the
 * bundled compose project's. Never the daemon's container: the engine runs in
 * the sidecar (a config the fill step has not written yet names the daemon's
 * default). */
function forwardMemoryContainer(ctx: ForwardPlace, facts: RemoteFacts): string {
  if (topologyOf(ctx.choices) === "vm") return vmMemoryContainer(rootOf(ctx.adapters), facts);
  if (facts.memoryContainer !== facts.container) return facts.memoryContainer;
  return composeMemoryFor(facts.container) || COMPOSE_MEMORY_CONTAINER;
}

/** Why nothing answered at `base`, and the one thing that makes it answer: the
 * memory forward, in the mode this topology needs, with this install's own
 * flags. The engine listens on its own container's loopback (the compose
 * `memory` sidecar on the laptop route) and is never published. */
function serverUnreachableDetail(ctx: StepContext, base: string, why: string): string {
  // from the stack dir (the compose lookup in the flags), the app's own script
  const root = shellQuote(rootOf(ctx.adapters));
  const script = shellQuote(forwardScript());
  const flags = forwardFlags(ctx);
  const cmd = (sub: string): string => `\`cd ${root} && node ${script} ${sub} ${flags}\``;
  if (topologyOf(ctx.choices) !== "vm")
    return (
      `no OpenViking answering at ${base} (${why}). The root key is in place, which is what the daemon needs at boot. ` +
      "Before the bring-up that is expected, and nothing is needed from you: the bring-up step starts the memory engine, " +
      "and the memory_user_keys step after it reaches it through a memory forward the wizard opens itself, then mints " +
      "the two user keys. If the stack is already up, the memory container is the thing to check " +
      "(`docker compose ps memory`, `docker compose logs memory`); a forward that stays up outside the wizard is " +
      `${cmd("install")} (the systemd unit) or \`qcr tui\`, which starts one.`
    );
  return (
    `no OpenViking answering at ${base} (${why}). The root key is in place, which is what the daemon needs at boot. ` +
    "The memory engine listens only on its own container's loopback on the server, so this machine reaches it through a memory " +
    "forward the wizard opens itself over ssh for each step call: deploy the stack if it is not, check that ssh to the server " +
    "works without a prompt and the memory container runs, then run this step again — the two user keys are minted and placed. " +
    `Nothing is lost by waiting. The same forward by hand is ${cmd("run")}; one that stays up for the companion is ` +
    `${cmd("install")} (the systemd unit) or \`qcr tui\`. While one of those listens at ${base}, this step sends the root ` +
    "key through it only when QCR_OV_BASE names it."
  );
}

/**
 * The server route's daemon reads ITS copy of the reviewer key: the one a
 * deploy shipped into the VM's secrets dir, and only `provision` ships secrets
 * (`deploy.sh release` starts past those tasks). The operator copy proven here
 * says nothing about it, so ask the container for the hash of its copy — a
 * hash, never the key — and compare. null on the compose route, where the
 * container mounts this machine's secrets dir itself.
 */
async function daemonReviewerCopyCheck(
  ctx: StepContext,
  localPath: string,
  reviewerKeyFile: string,
): Promise<CheckResult | null> {
  if (topologyOf(ctx.choices) !== "vm") return null;
  const name = "reviewer-key-on-server";
  const remotePath = `${CONTAINER_SECRETS_DIR}/${reviewerKeyFile}`;
  const ship =
    'run the vm_deploy step with mode "provision" (`bash scripts/deploy.sh provision`) — only provision copies the ' +
    "secrets dir to the server; a release never does — then run this step again";
  let local: string;
  try {
    local = createHash("sha256").update(readFileSync(localPath)).digest("hex");
  } catch (err) {
    return { name, ok: false, detail: `cannot read ${localPath} to compare: ${String(err)}` };
  }
  const r = await stackTransportFor(ctx).exec(["sha256sum", remotePath]);
  const remote = /^([0-9a-f]{64})\b/.exec(r.stdout.trim())?.[1];
  if (r.code === 0 && remote !== undefined) {
    return remote === local
      ? {
          name,
          ok: true,
          detail: `the daemon on the server holds the same reviewer key as ${localPath}`,
        }
      : {
          name,
          ok: false,
          detail: `the daemon on the server holds a DIFFERENT reviewer key than ${localPath} — it authenticates with a key the matrix never proved. Fix: ${ship}`,
        };
  }
  const said = (r.stderr || r.stdout).trim().slice(0, 200) || `exit ${r.code}`;
  return /no such file/i.test(said)
    ? {
        name,
        ok: false,
        detail: `the daemon on the server has no reviewer key yet (${remotePath}), so it runs memory-less. Fix: ${ship}`,
      }
    : {
        name,
        ok: false,
        detail: `could not ask the server's daemon container for its reviewer key (${said}) — not proven either way; check the deploy step, then run this step again`,
      };
}

/** Placement: root + reviewer daemon-side, both USER keys operator-side, the
 * companion key operator-side ONLY. Returns one check per rule; writes nothing
 * a rule forbids. */
export function placeKeys(args: {
  secretsDir: string;
  keysFile: string;
  rootKey: string;
  reviewerKey: string;
  companionKey: string;
  /** The file names in the secrets dir (default: the knob defaults). */
  names?: KeyFileNames;
}): CheckResult[] {
  const checks: CheckResult[] = [];
  const { secretsDir, keysFile, rootKey, reviewerKey, companionKey } = args;
  const names = args.names ?? { root: ROOT_KEY_FILE, reviewer: REVIEWER_KEY_FILE };
  mkdirSync(secretsDir, { recursive: true, mode: 0o700 });

  // --- daemon side: root + reviewer, and NOTHING else ---
  for (const [name, file, value] of [
    ["root", names.root, rootKey],
    ["reviewer", names.reviewer, reviewerKey],
  ] as const) {
    if (!value) continue;
    const path = join(secretsDir, file);
    const existing = readSecretFile(path);
    const unreadable = existing === "" ? unreadableReason(path) : null;
    if (unreadable !== null) {
      checks.push(unreadableCheck(`${name}-key-placed`, path, unreadable));
    } else if (existing === "") {
      writePrivate(path, `${value}\n`);
      checks.push({
        name: `${name}-key-placed`,
        ok: true,
        detail: `${file} written 0600 in ${secretsDir}`,
      });
    } else if (existing === value) {
      if (!modeOk(path)) chmodSync(path, 0o600);
      checks.push({
        name: `${name}-key-placed`,
        ok: true,
        detail: `${file} already holds this key — left untouched (keys are never rotated)`,
      });
    } else {
      checks.push({
        name: `${name}-key-placed`,
        ok: false,
        detail:
          `${path} holds a DIFFERENT ${name} key than the server has. Nothing was rotated: a rotation orphans every copy ` +
          "already distributed. Restore the correct value, or remove that file and run this step again to adopt the server's key.",
      });
    }
  }

  // --- operator side: both USER keys, 0600, outside the secrets dir ---
  if (isInside(secretsDir, keysFile)) {
    checks.push({
      name: "companion-key-confinement",
      ok: false,
      detail:
        `refusing to write the key file at ${keysFile}: it is inside the daemon-side secrets dir (${secretsDir}), which the ` +
        "container mounts read-only — a review session could read the companion key. Point QCR_OPENVIKING_KEYS outside it.",
    });
    return checks;
  }
  const keysUnreadable = unreadableReason(keysFile);
  if (keysUnreadable !== null) {
    checks.push(unreadableCheck("key-file", keysFile, keysUnreadable));
    return checks;
  }
  const existingText = existsSync(keysFile) ? readFileSync(keysFile, "utf8") : "";
  const existingKeys = parseKeysFile(existingText);
  const next: Record<string, string> = {};
  for (const v of COMPANION_VARS) next[v] = companionKey;
  next[REVIEWER_VAR] = reviewerKey;
  const conflicts = Object.entries(next).filter(
    ([k, v]) => v && existingKeys[k] && existingKeys[k] !== v,
  );
  writePrivate(keysFile, mergeKeysFile(existingText, next));
  const after = readKeysFile(keysFile);
  const haveBoth = Boolean(after[COMPANION_VARS[0]] && after[REVIEWER_VAR]);
  checks.push({
    name: "key-file",
    ok: haveBoth && conflicts.length === 0,
    detail:
      conflicts.length > 0
        ? `${keysFile} already defines ${conflicts.map(([k]) => k).join(", ")} with a different value — left as it was (never rotated). ` +
          "Remove the stale line and run this step again to adopt the server's key."
        : haveBoth
          ? `${keysFile} holds both USER keys, 0600 (no root or admin key ever goes here)`
          : `${keysFile} is missing ${[...COMPANION_VARS, REVIEWER_VAR].filter((v) => !after[v]).join(", ")}`,
  });

  // --- the negative assertion: the companion key is NOWHERE on the daemon side ---
  const leaked = companionKey ? filesContaining(secretsDir, companionKey) : [];
  checks.push({
    name: "companion-key-confinement",
    ok: leaked.length === 0,
    detail:
      leaked.length === 0
        ? `the companion key is not in any file under ${secretsDir} — review sessions run in that container and must never read it`
        : `THE COMPANION KEY IS IN ${leaked.join(", ")} — remove those files: review sessions can read the secrets mount`,
  });
  return checks;
}

export function memoryStep(opts: MemoryStepOptions = {}): OnboardingStep {
  // A choice, or the answer that was not one (the step refuses with the options).
  const askChoice = async (ctx: StepContext): Promise<MemoryChoice | { unrecognised: string }> => {
    const read = (answer: string) => normalizeMemoryChoice(answer) ?? { unrecognised: answer };
    // The operator's answer through the tool call wins: it is how the pi
    // wizard, which has no prompter, says yes or no, and how an earlier
    // decline is reversed.
    const given = ctx.input.choice;
    if (isMemoryChoice(given)) return given;
    if (typeof given === "string" && given.trim() !== "") return read(given);
    const recorded = ctx.choices[MEMORY_CHOICE_KEY];
    if (isMemoryChoice(recorded)) return recorded;
    const prompter = ctx.adapters.prompter;
    if (!prompter) return "configure";
    let answer: string;
    try {
      answer = await prompter(
        "Set up memory now? The reviewer remembers what it learned across PRs. Saying no is fine — it runs memory-less. [Y/n]",
      );
    } catch {
      return "configure";
    }
    return read(answer);
  };

  // The step calls whose memory endpoint is a forward the call opened itself,
  // to this installation's memory engine (`withForward`).
  const ownForward = new WeakSet<StepContext>();

  const loaders = () => {
    const fallback = defaultLoaders();
    return {
      provision: opts.loadProvision ?? fallback.provision,
      matrix: opts.loadMatrix ?? fallback.matrix,
    };
  };

  const step: OnboardingStep = {
    id: MEMORY_STEP_ID,
    title: "Memory: mint, place and confine the OpenViking keys",
    explain:
      "Memory is what lets the reviewer remember what it learned about your repo. Three keys make it work, and where each " +
      "one lives is a security boundary: the server's own root key stays on the daemon host, the reviewer key goes to the " +
      "daemon and every review session, and the companion key goes only to your own machine — review sessions must never " +
      "be able to read it. This step mints whatever does not exist yet (never re-issuing a key you already have), puts each " +
      "one where it belongs, and then proves the confinement with the four-cell matrix. The root key is placed first because " +
      "the daemon needs it at boot; the two user keys can only be minted by a running server, so if the stack is not up yet " +
      "this step lands the root key, says so, and finishes when you re-run it after bring-up. Declining memory entirely is a " +
      "supported answer — the reviewer then runs memory-less.",
    order: 60,
    parameters: {
      type: "object",
      properties: {
        choice: {
          type: "string",
          enum: [...MEMORY_CHOICE_IDS],
          description:
            'The operator\'s answer: "configure" to set memory up, "declined" to run memory-less. Omit to keep the ' +
            "recorded answer (configure when none is recorded).",
        },
      },
    },

    async run(ctx): Promise<StepReport> {
      let restartOwed = restartOwedNow(ctx);
      const perform = async (): Promise<StepReport> => {
        const choice = await askChoice(ctx);
        if (typeof choice !== "string")
          return { ok: false, checks: [memoryChoiceOfferCheck(choice.unrecognised)] };
        ctx.recordChoice(CHOICE_KEYS.memory, choice);
        const before = readTextOrNull(interviewConfigPath(ctx));
        const switched = switchMemory(ctx, choice === "configure");
        if (switched?.ok && before !== readTextOrNull(interviewConfigPath(ctx))) restartOwed = true;
        const switchChecks: CheckResult[] = switched ? [switched] : [];
        const delivery = await deliverConfigChange(
          ctx,
          opts.transport,
          restartOwed,
          MEMORY_STEP_ID,
        );
        restartOwed = delivery.restartOwed;
        switchChecks.push(...delivery.checks);
        // The daemon has the switch; a running memory sidecar reads it only at boot.
        if (delivery.checks.length > 0 && !restartOwed && topologyOf(ctx.choices) === "local") {
          const sidecar = await recreateMemorySidecar(ctx, opts.transport);
          if (sidecar !== null) {
            switchChecks.push(sidecar);
            if (!sidecar.ok) restartOwed = true;
          }
        }
        if (!restartOwed) rmSync(restartOwedMarker(ctx), { force: true });
        if (choice === "declined") {
          const declined = [...DECLINED_CHECKS, ...switchChecks];
          return { ok: declined.every((c) => c.ok), checks: declined, data: { declined: true } };
        }

        const { secretsDir, keys, base, pinned, account, env, home, mounted } = resolvePaths(
          opts,
          ctx,
        );
        // A failed switch-on stays in `checks` and turns the step red at the end;
        // the keys are still worth placing.
        const checks: CheckResult[] = [...switchChecks];
        if (keys.unsafe) {
          checks.push({ name: "key-file-location", ok: false, detail: keys.note });
          return { ok: false, checks };
        }
        const names = keyFileNames(readTextOrNull(interviewConfigPath(ctx)));
        const nonBare = nonBareKeyFileNames(names);
        if (nonBare.length > 0) {
          checks.push({
            name: "key-file-names",
            ok: false,
            detail:
              `[openviking] ${nonBare.join(", ")} in ${interviewConfigPath(ctx)} is not a bare file name inside the secrets dir — ` +
              "nothing was written. Set it to one plain file name and run this step again.",
          });
          return { ok: false, checks };
        }
        // A key file this step placed on an earlier run, somewhere the locator no
        // longer points, still holds the companion key: re-check it before
        // forgetting it (verify does the same).
        const earlier = typeof ctx.data.keys_file === "string" ? ctx.data.keys_file : null;
        if (earlier !== null && resolve(earlier) !== resolve(keys.path) && existsSync(earlier)) {
          const exposed = keysFileConfinement(earlier, secretsDir, env, home, mounted);
          if (exposed.unsafe) {
            checks.push({
              name: "companion-key-confinement",
              ok: false,
              detail: `the key file this step placed earlier, ${earlier}, still holds the companion key and now sits somewhere review sessions can read: ${exposed.note} Move or delete it.`,
            });
            return { ok: false, checks };
          }
        }
        ctx.recordChoice(KEYS_FILE_CHOICE_KEY, keys.path);

        // --- phase A: the root key (offline; needed before the daemon boots) ---
        const rootPath = join(secretsDir, names.root);
        let rootKey = readSecretFile(rootPath);
        const { provision, matrix } = loaders();
        let prov: ProvisionModule;
        try {
          prov = await provision();
        } catch (err) {
          checks.push({
            name: "provisioning-machinery",
            ok: false,
            detail: `could not load scripts/openviking-provision.mjs: ${String(err)}`,
          });
          return { ok: false, checks };
        }
        const rootUnreadable = rootKey === "" ? unreadableReason(rootPath) : null;
        if (rootUnreadable !== null) {
          checks.push(unreadableCheck("root-key", rootPath, rootUnreadable));
          return { ok: false, checks };
        }
        if (rootKey === "") {
          rootKey = prov.mintRootKey();
          mkdirSync(secretsDir, { recursive: true, mode: 0o700 });
          writePrivate(rootPath, `${rootKey}\n`);
          checks.push({
            name: "root-key",
            ok: true,
            detail: `minted the server root key and wrote ${rootPath} (0600). It is the SERVER's credential: never a client's, never in the key file.`,
          });
          // A running engine read its root key at boot: a new key reaches it only on a restart.
          // The local stack is ours to restart, so the obligation is paid in this run (left owed
          // it would hold verify red until a second run); a server's engine is the provision step's.
          if (topologyOf(ctx.choices) === "local") {
            writeAtomic(restartOwedMarker(ctx), `${ctx.adapters.clock().toISOString()}\n`);
            const paid = await deliverConfigChange(ctx, opts.transport, true, MEMORY_STEP_ID);
            restartOwed = paid.restartOwed;
            checks.push(...paid.checks);
            if (!restartOwed) {
              const sidecar = await recreateMemorySidecar(ctx, opts.transport);
              if (sidecar !== null) {
                checks.push(sidecar);
                if (!sidecar.ok) restartOwed = true;
              }
            }
            if (!restartOwed) rmSync(restartOwedMarker(ctx), { force: true });
          }
        } else {
          checks.push({
            name: "root-key",
            ok: true,
            detail: `${rootPath} already holds a root key — left untouched (nothing is ever rotated)`,
          });
        }

        // --- phase B: the two USER keys (the server mints them) ---
        const ready = await serverReady(ctx.adapters.fetch, base, prov);
        if (!ready.ok) {
          checks.push({
            name: MEMORY_SERVER_CHECK,
            ok: false,
            detail: ready.answering
              ? `OpenViking answers at ${base} but is not ready (${ready.detail}). Check the engine and embedder logs, then run this step again; the memory forward already reaches it.`
              : serverUnreachableDetail(ctx, base, ready.detail),
          });
          return { ok: false, checks, data: { root_key_placed: true, keys_file: keys.path } };
        }

        // Minting sends the server's root key: only to an endpoint shown to
        // be this installation's — one the operator named, or a forward this
        // step call opened itself to this installation's memory engine.
        if (!pinned && !ownForward.has(ctx)) {
          checks.push({
            name: MEMORY_ENDPOINT_CHECK,
            ok: false,
            detail: endpointUnprovenDetail(base),
          });
          return { ok: false, checks, data: { root_key_placed: true, keys_file: keys.path } };
        }

        const minted = await prov.mintUserKeys({
          base,
          account,
          users: [REVIEWER_USER, COMPANION_USER],
          rootKey,
          fetchFn: ctx.adapters.fetch,
          log: (line) => ctx.adapters.log?.(line),
        });
        const reviewerKey = minted.keys[REVIEWER_USER] ?? "";
        const companionKey = minted.keys[COMPANION_USER] ?? "";
        checks.push({
          name: "user-keys",
          ok: minted.ok && reviewerKey !== "" && companionKey !== "",
          detail:
            minted.ok && reviewerKey && companionKey
              ? `${minted.created.length > 0 ? `minted ${minted.created.join(", ")}` : "no user needed creating"}` +
                `${minted.kept.length > 0 ? `; kept the existing key for ${minted.kept.join(", ")} (never rotated)` : ""}`
              : `could not obtain a key for ${minted.missing.join(", ") || "every user"}${minted.detail ? ` (${minted.detail})` : ""} — ` +
                "nothing was rotated. Check that the daemon restarted after the root key landed (the server reads it at boot, and " +
                "without it runs auth_mode=dev), then run this step again.",
        });
        if (!reviewerKey || !companionKey)
          return { ok: false, checks, data: { root_key_placed: true, keys_file: keys.path } };

        checks.push(
          ...placeKeys({
            secretsDir,
            keysFile: keys.path,
            rootKey,
            reviewerKey,
            companionKey,
            names,
          }),
        );
        if (!checks.every((c) => c.ok))
          return { ok: false, checks, data: { root_key_placed: true, keys_file: keys.path } };

        // --- the proof ---
        checks.push(
          ...(await matrixChecks(
            matrix,
            base,
            { companion: companionKey, reviewer: reviewerKey },
            ctx,
            opts,
          )),
        );
        // --- the daemon's own copy, where it is not this machine's file ---
        const onServer = await daemonReviewerCopyCheck(
          ctx,
          join(secretsDir, names.reviewer),
          names.reviewer,
        );
        if (onServer) checks.push(onServer);
        return {
          ok: checks.every((c) => c.ok),
          checks,
          data: {
            root_key_placed: true,
            keys_file: keys.path,
            users: [REVIEWER_USER, COMPANION_USER],
          },
        };
      };
      const report = await perform();
      ctx.recordChoice(CHOICE_KEYS.memoryRestartOwed, restartOwed);
      return { ...report, data: { ...report.data, restart_owed: restartOwed } };
    },

    async verify(ctx): Promise<StepReport> {
      const delivery: CheckResult[] = restartOwedNow(ctx)
        ? [
            {
              name: "daemon-restart",
              ok: false,
              detail:
                "memory config is on disk but its restart is still owed (the daemon, then a running memory sidecar); run this step again",
            },
          ]
        : [];
      // The recorded choice is authoritative: a run's data is merged into the
      // step record, so an earlier decline's `declined` flag outlives a later
      // configure. The flag counts only when no choice is recorded.
      const recorded = ctx.choices[MEMORY_CHOICE_KEY];
      if (recorded === "declined" || (recorded === undefined && ctx.data.declined === true)) {
        const declined = [...DECLINED_CHECKS, switchStillOff(ctx), ...delivery];
        return { ok: declined.every((c) => c.ok), checks: declined };
      }
      const { secretsDir, keys, base, env, home, mounted } = resolvePaths(opts, ctx);
      // The file the TUI, the companion and the forward read NOW is the one
      // that must hold the keys: a file this step wrote earlier, somewhere the
      // locator no longer points, serves nobody. That earlier copy is still
      // checked for confinement below — it holds the companion key.
      const keysPath = keys.path;
      const placedPath =
        typeof ctx.data.keys_file === "string" && resolve(ctx.data.keys_file) !== resolve(keysPath)
          ? ctx.data.keys_file
          : null;
      // Confinement against the CURRENT mounts: the layout may have moved
      // since this step placed the file (a new config location, a new pin).
      const placed =
        placedPath !== null && existsSync(placedPath)
          ? keysFileConfinement(placedPath, secretsDir, env, home, mounted)
          : null;
      const checks: CheckResult[] = [...delivery];
      const switched = switchStillOn(ctx);
      if (switched) checks.push(switched);

      const names = keyFileNames(readTextOrNull(interviewConfigPath(ctx)));
      const rootPath = join(secretsDir, names.root);
      const reviewerPath = join(secretsDir, names.reviewer);
      for (const [name, path] of [
        ["root-key", rootPath],
        ["reviewer-key", reviewerPath],
      ] as const) {
        const value = readSecretFile(path);
        checks.push({
          name,
          ok: value !== "" && modeOk(path),
          detail:
            value === ""
              ? `${path} is missing or empty — run this step to mint and place it`
              : modeOk(path)
                ? `${path} present, 0600`
                : `${path} is readable by others — chmod 600 it`,
        });
      }

      const fileKeys = readKeysFile(keysPath);
      // Both companion spellings are written with the same key, and each has a
      // reader (the companion extension takes OPENVIKING_API_KEY, the TUI the
      // specific one first): proving one while the other disagrees proves a
      // key one of them never sends.
      const companionValues = [...new Set(COMPANION_VARS.map((v) => fileKeys[v] ?? ""))];
      const companionSplit = companionValues.length > 1;
      const companionKey = companionSplit ? "" : (companionValues[0] ?? "");
      const reviewerKey = fileKeys[REVIEWER_VAR] ?? "";
      checks.push({
        name: "key-file",
        ok: companionKey !== "" && reviewerKey !== "" && modeOk(keysPath),
        detail: companionSplit
          ? `${keysPath} defines ${COMPANION_VARS.join(" and ")} with different values (or only one of them) — both must hold ` +
            "the companion key. Remove the stale line and run this step again to adopt the server's key"
          : companionKey === "" || reviewerKey === ""
            ? `${keysPath} must define ${COMPANION_VARS.join("/")} and ${REVIEWER_VAR} — run this step to write them`
            : modeOk(keysPath)
              ? `${keysPath} holds both USER keys, 0600`
              : `${keysPath} is readable by others — chmod 600 it`,
      });

      // The matrix proves the operator copy of the reviewer key; the daemon
      // reads its own copy from the secrets dir. Only when the two agree does
      // that proof cover the key the daemon and its sessions actually hold.
      const daemonReviewerKey = readSecretFile(reviewerPath);
      if (daemonReviewerKey !== "" && reviewerKey !== "") {
        const same = daemonReviewerKey === reviewerKey;
        checks.push({
          name: "reviewer-key-match",
          ok: same,
          detail: same
            ? `${reviewerPath} holds the same reviewer key as ${keysPath}`
            : `${reviewerPath} holds a DIFFERENT reviewer key than ${REVIEWER_VAR} in ${keysPath} — the daemon would ` +
              "authenticate with a key the matrix never proved. Nothing is rotated: restore the correct value, or remove " +
              "the stale copy and run this step again to adopt the server's key.",
        });
      }

      const leaked = [
        ...companionValues.flatMap((v) => (v ? filesContaining(secretsDir, v) : [])),
        ...[keysPath, ...(placedPath !== null ? [placedPath] : [])].filter((p) =>
          isInside(secretsDir, p),
        ),
      ];
      // The file the locator names now, then an earlier placement still on
      // disk (their secrets-dir cases are already in `leaked`).
      const misplaced =
        keys.unsafe && !isInside(secretsDir, keysPath)
          ? keys
          : placed?.unsafe && placedPath !== null && !isInside(secretsDir, placedPath)
            ? placed
            : undefined;
      checks.push({
        name: "companion-key-confinement",
        ok: leaked.length === 0 && misplaced === undefined,
        detail:
          leaked.length > 0
            ? `the companion key is reachable from the daemon-side secrets dir (${leaked.join(", ")}) — remove it and re-run this step`
            : misplaced !== undefined
              ? `the key file ${misplaced.path} is no longer confined: ${misplaced.note}`
              : `no companion key under ${secretsDir}, and the key file sits outside every directory the daemon container mounts`,
      });

      if (!companionKey || !reviewerKey) {
        checks.push({
          name: "confinement-matrix",
          ok: false,
          detail: "not run: both USER keys are needed to probe the four cells",
        });
        return { ok: false, checks };
      }
      const { matrix } = loaders();
      checks.push(
        ...(await matrixChecks(
          matrix,
          base,
          { companion: companionKey, reviewer: reviewerKey },
          ctx,
          opts,
        )),
      );
      const onServer = await daemonReviewerCopyCheck(ctx, reviewerPath, names.reviewer);
      if (onServer) checks.push(onServer);
      return { ok: checks.every((c) => c.ok), checks };
    },
  };

  // The engine is reachable from this machine only through the memory
  // forward (a local `docker exec` on the compose route, ssh to the recorded
  // alias on the server route), and the wizard runs before any TUI has opened
  // one: each call holds one open for its own duration (adopting a running
  // forward, closing one it started). A call that started its own is marked
  // in `ownForward`: only through it does `run` send the root key. A declined
  // memory needs no server.
  const withForward = async (
    ctx: StepContext,
    body: () => Promise<StepReport>,
  ): Promise<StepReport> => {
    const open = ctx.adapters.memoryForward;
    const declined =
      ctx.input.choice === "declined" ||
      (ctx.input.choice === undefined && ctx.choices[MEMORY_CHOICE_KEY] === "declined");
    const req = open && !declined ? memoryForwardRequest(ctx, resolvePaths(opts, ctx).base) : null;
    if (!open || req === null) return body();
    let forward: Awaited<ReturnType<typeof open>> = null;
    try {
      forward = await open({ ...req, log: (line) => ctx.adapters.log?.(line) });
    } catch {
      forward = null;
    }
    if (forward?.started) ownForward.add(ctx);
    try {
      const report = await body();
      return forward?.started
        ? {
            ...report,
            checks: [
              { name: "memory-forward", ok: true, detail: forward.detail },
              ...report.checks,
            ],
          }
        : report;
    } finally {
      ownForward.delete(ctx);
      forward?.stop();
    }
  };

  return {
    ...step,
    run: (ctx) => withForward(ctx, () => step.run(ctx)),
    verify: (ctx) => withForward(ctx, () => step.verify(ctx)),
  };
}

/**
 * The four-cell confinement matrix as onboarding checks.
 *
 * One check per row plus a summary. A FAILED row is a boundary violation; an
 * INCONCLUSIVE row is NOT a pass — it means the probe could not tell (a 404, a
 * 5xx, a 200 carrying an error envelope), and the guidance says exactly that.
 */
async function matrixChecks(
  load: () => Promise<MatrixModule>,
  base: string,
  keys: { companion: string; reviewer: string },
  ctx: StepContext,
  opts: MemoryStepOptions,
): Promise<CheckResult[]> {
  let mod: MatrixModule;
  try {
    mod = await load();
  } catch (err) {
    return [
      {
        name: "confinement-matrix",
        ok: false,
        detail: `could not load scripts/companion-memory-forward.mjs: ${String(err)}`,
      },
    ];
  }
  let report: { rows: MatrixRow[]; failed: number; unclear: number };
  try {
    report = await mod.runVerify({
      base,
      keys,
      env: opts.env ?? process.env,
      fetchFn: ctx.adapters.fetch,
      write: false,
      log: () => {},
    });
  } catch (err) {
    return [
      {
        name: "confinement-matrix",
        ok: false,
        detail: `the confinement matrix could not run: ${String(err)}`,
      },
    ];
  }
  const checks: CheckResult[] = report.rows.map((row) => ({
    name: `matrix:${row.who}-key→${row.ns}`,
    ok: row.verdict === "PASS",
    detail:
      row.verdict === "PASS"
        ? `${row.want} — ${row.why}`
        : row.verdict === "INCONCLUSIVE"
          ? `INCONCLUSIVE (${row.detail}): the probe could not tell reach from refusal, which is NEVER a pass. ` +
            "Usually the request shape does not match this server — the probe's QCR_OV_READ_PATH / QCR_OV_READ_URI / " +
            "QCR_OV_WRITE_PATH overrides are read by scripts/companion-memory-forward.mjs — or the memory forward is not up."
          : `FAILED: expected ${row.want}, got ${row.observed} (${row.detail}). ${row.why}`,
  }));
  checks.push({
    name: "confinement-matrix",
    ok: report.failed === 0 && report.unclear === 0 && report.rows.length > 0,
    detail:
      report.rows.length === 0
        ? "the matrix produced no rows — it did not run"
        : `${report.rows.length - report.failed - report.unclear} pass, ${report.failed} fail, ${report.unclear} inconclusive` +
          (report.failed === 0 && report.unclear === 0
            ? ` (run \`node ${shellQuote(forwardScript())} verify --write\` for the write half)`
            : " — an inconclusive cell is not a pass"),
  });
  return checks;
}
