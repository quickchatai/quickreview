// The companion without Docker: the same pi, on the host.
//
// Docker answering → the container companion, exactly as before
// (companion.ts). No Docker → this: a pi on the host, in a tmux server of its
// own (`tmux -L`), started with the very argv the container's pi gets — every
// extension in it, the guards included (companion-guard, inline-bash, the
// lens tool, the inject bridge, the tui-view tools) — so its bright lines are
// the same vetoes. What it does NOT have is the container: it runs as this
// user, it can read whatever this user can, and nothing structural keeps it
// out of the config home's secrets. That is said, every start, as an
// "unsandboxed" warning in the TUI. The companion boundary binds it all the same: it
// reaches the daemon only through the TUI-validated files, makes no GitHub
// write, and never touches the gate or `dry_run`.
//
// The container's paths become host paths by one table, the container's own
// mount table read backwards (`nativePathMap`): /workspace is the checkout,
// /opt/qcr the app root, the pi home the user's pi agent dir, and so on. The
// pi argv and its env are rewritten through it once, at spawn; the rollover's
// shell scripts are rewritten through it as they run (`nativeRunner`), so the
// sidebar, the rollover and the lifecycle keep speaking the one
// `docker exec <container> tmux …` dialect they already speak.
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { LENS_LEDGER_FILE } from "@quickchatai/pi-quickreview/src/engine/openable.js";
import { piCliPath } from "../picli.js";
import {
  companionSessionDir,
  CONTAINER,
  runCommand,
  SSH,
  type CompanionLifecycle,
  type ConfigMirrorOutcome,
  type DockerResult,
  type DockerRunner,
  type EnsureOutcome,
} from "./companion.js";

/** Which companion this TUI runs. */
export type CompanionKind = "docker" | "native";

/** The tmux server label (`tmux -L`) of the native companion with the
 * default container name: a server of its own, never the user's default one. */
export const NATIVE_TMUX_LABEL = "qcr-companion";

/**
 * The tmux server label for `[companion] container_name`: one server per
 * configured name, as the container route has one container per name. Two
 * installs that both call their session `companion` would otherwise share
 * one server, and the second would adopt, type into and kill the first one's
 * pi. The default name keeps `NATIVE_TMUX_LABEL` (the server an earlier start
 * left is still found); any other is prefixed with it — so never the user's
 * default server — and escaped to a plain socket name, one label per name.
 */
export function nativeTmuxLabel(containerName: string): string {
  if (containerName === NATIVE_TMUX_LABEL) return NATIVE_TMUX_LABEL;
  const safe = containerName.replace(
    /[^A-Za-z0-9_.-]/g,
    (c) => `%${c.codePointAt(0)!.toString(16).padStart(2, "0")}`,
  );
  return `${NATIVE_TMUX_LABEL}-${safe}`;
}

/** What the column and the notices say about a native companion. */
export const UNSANDBOXED_WARNING =
  "UNSANDBOXED: no Docker here, so the companion runs as you on this host — its guards still veto, but no container walls it in";

/** The one choice: Docker answering → the container, else native. A probe
 * that throws is a Docker that did not answer. */
export async function chooseCompanionKind(
  dockerUp: () => Promise<boolean>,
): Promise<CompanionKind> {
  let up = false;
  try {
    up = await dockerUp();
  } catch {
    up = false;
  }
  return up ? "docker" : "native";
}

/** Is a Docker daemon answering? `docker info` through the given runner,
 * bounded; anything but a version on stdout is "no". */
export async function probeDocker(docker: DockerRunner): Promise<boolean> {
  const res = await docker(["info", "--format", "{{.ServerVersion}}"], { timeoutMs: 5_000 });
  return res.ok && res.stdout.trim() !== "";
}

/** The pi agent dir the native companion uses: the user's own (where
 * `qcr login` logs in), `PI_CODING_AGENT_DIR` when set. */
export function nativeAgentDir(env: NodeJS.ProcessEnv = process.env): string {
  const set = env["PI_CODING_AGENT_DIR"]?.trim();
  return set ? set : join(env["HOME"] || homedir(), ".pi", "agent");
}

/**
 * Container path → host path, longest container path first: the companion
 * container's mount table (`CompanionLifecycle.mountSpec`) read backwards,
 * plus the three paths the image provides itself (the app root, the pi home
 * and its agent dir) and the config home the mounts sit inside. The ssh
 * mounts are left out: on the host, ssh is the host's own.
 *
 * The pi home is two things in the container, and they part on the host.
 * Its login, settings and models are the user's own pi agent dir — one per
 * login, the same for every install. Its conversation (`agent/sessions`) and
 * the rollover's dated copies of it (`archive`) belong to this install, as
 * the container's own pihome volume does: they live in `stateDir`, or the
 * rollover, which carries "the newest .jsonl" forward, would hand one install
 * another's conversation.
 */
export function nativePathMap(
  lc: Pick<CompanionLifecycle, "mountSpec" | "cfg">,
  host: { appRoot: string; agentDir: string; configHome: string; stateDir: string },
): Array<[string, string]> {
  const map = new Map<string, string>();
  const skip = new Set<string>([
    CONTAINER.piHome,
    CONTAINER.tmuxDir,
    SSH.agent,
    SSH.config,
    SSH.knownHosts,
  ]);
  for (const m of lc.mountSpec()) if (!skip.has(m.dest)) map.set(m.dest, m.source);
  // The reviewed repo is mounted only when it is there; on the host its
  // configured path stands either way, and an absent one is refused by the
  // tools that read it, as the container's empty path is.
  if (!map.has(CONTAINER.reviewedRepo) && lc.cfg.reviewed_repo_dir !== "")
    map.set(CONTAINER.reviewedRepo, lc.cfg.reviewed_repo_dir);
  map.set(CONTAINER.app, host.appRoot);
  map.set(`${CONTAINER.piHome}/agent`, host.agentDir);
  map.set(CONTAINER.piHome, dirname(host.agentDir));
  map.set(`${CONTAINER.piHome}/agent/sessions`, join(host.stateDir, "sessions"));
  map.set(`${CONTAINER.piHome}/archive`, join(host.stateDir, "archive"));
  if (!map.has(CONTAINER.configHome)) map.set(CONTAINER.configHome, host.configHome);
  return [...map.entries()].sort((a, b) => b[0].length - a[0].length);
}

const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Rewrite every container path in `text` that stands as a path — at the
 * start, or after whitespace, `=`, `'`, `"` or `:`, and ending at a `/`, a
 * quote, whitespace or the end — to its host path. One pass, so a host path
 * is never rewritten again. */
export function toHostPaths(text: string, map: Array<[string, string]>): string {
  if (map.length === 0) return text;
  const lookup = new Map(map);
  return text.replace(
    hostPathRe(map),
    (_m, lead: string, dest: string) => `${lead}${lookup.get(dest) ?? dest}`,
  );
}

/** A container path standing as a path: group 1 the lead, group 2 the path. */
function hostPathRe(map: Array<[string, string]>): RegExp {
  const alt = map.map(([dest]) => escapeRe(dest)).join("|");
  return new RegExp(`(^|[\\s='":])(${alt})(?=$|[/\\s'":;])`, "g");
}

/** Where a shell word is being read: bare, inside '…', or inside "…". */
type ShellQuoting = "bare" | "single" | "double";

/** `host` written so the shell reads it back verbatim in `quoting`. */
function quotedFor(quoting: ShellQuoting, host: string): string {
  if (quoting === "single") return host.replaceAll("'", `'\\''`);
  if (quoting === "double") return host.replace(/[\\"$`]/g, "\\$&");
  return /^[\w./:=@+-]*$/.test(host) ? host : `'${host.replaceAll("'", `'\\''`)}'`;
}

/**
 * `toHostPaths` for a `sh -c` script. A host path is quoted for the shell
 * context its container path stood in — inside '…' an apostrophe becomes
 * `'\''`, inside "…" a backslash, quote, dollar or backtick is escaped, and
 * a bare one is single-quoted
 * — so a host path holding a quote, a space or a `$` stays one word and the
 * script still parses (a home dir named o'brien must not break the
 * rollover). The quoting is tracked from the start of the script; a container
 * path holds no quote of its own, so it never changes it.
 */
export function toHostPathsInScript(script: string, map: Array<[string, string]>): string {
  if (map.length === 0) return script;
  const lookup = new Map(map);
  let quoting: ShellQuoting = "bare";
  let pos = 0;
  const advance = (to: number): void => {
    while (pos < to) {
      const c = script[pos];
      if (quoting === "single") {
        if (c === "'") quoting = "bare";
      } else if (c === "\\")
        pos++; // the next character is escaped
      else if (quoting === "double") {
        if (c === '"') quoting = "bare";
      } else if (c === "'") quoting = "single";
      else if (c === '"') quoting = "double";
      pos++;
    }
  };
  return script.replace(hostPathRe(map), (_m, lead: string, dest: string, offset: number) => {
    advance(offset + lead.length);
    return `${lead}${quotedFor(quoting, lookup.get(dest) ?? dest)}`;
  });
}

/** `toHostPaths` for prose (a system prompt): a path also stands as one
 * after a backtick or an opening parenthesis, and ends at a backtick, a
 * closing parenthesis or a comma too. */
export function toHostProse(text: string, map: Array<[string, string]>): string {
  if (map.length === 0) return text;
  const alt = map.map(([dest]) => escapeRe(dest)).join("|");
  const re = new RegExp(`(^|[\\s='":\`(])(${alt})(?=$|[/\\s'":;\`),])`, "gm");
  const lookup = new Map(map);
  return text.replace(re, (_m, lead: string, dest: string) => `${lead}${lookup.get(dest) ?? dest}`);
}

/** What the native pi is told before its prompt: where it runs, and the host
 * path of every container path it may still meet — in a skill, an agent
 * definition, a delivered message — which no rewrite of its own prompt
 * reaches. */
export function nativePathNote(map: Array<[string, string]>): string {
  const rows = [...map]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([dest, host]) => `- \`${dest}\` → \`${host}\``);
  return [
    "## Where you run",
    "",
    "This start is native: you run as a pi on the owner's own host, as their user, not in the companion container — no container walls you in. The prompt below names this host's paths. Anything else you read (a skill, an agent definition, a delivered message, a file) may name a container path: on this host it is the path beside it here.",
    "",
    ...rows,
    "",
    "",
  ].join("\n");
}

/** tmux commands that start a server when none is listening. */
const SERVER_STARTING = new Set(["new-session", "new", "start-server", "start"]);

export interface NativeRunnerDeps {
  /** Runs `bin argv…`; the real one spawns it. Injectable so tests never do. */
  run?: (bin: string, argv: string[], opts?: { timeoutMs?: number }) => Promise<DockerResult>;
  /** The tmux config a starting server reads (the image's own,
   * docker/vm/tmux.conf), when it exists. */
  tmuxConf?: string;
}

const refuse = (stderr: string): DockerResult => ({ ok: false, stdout: "", stderr, code: null });

/**
 * The `DockerRunner` the sidebar, the rollover and the lifecycle drive the
 * native companion through:
 *
 *   exec <name> tmux <args…>    →  tmux -L <label of name> [-f <conf>] <args…>
 *   exec <name> sh -c <script>  →  sh -c <script, container paths rewritten>
 *
 * The tmux args are passed as they are (send-keys carries what the operator
 * typed, and that is never rewritten). Anything else is refused by name: there
 * is no container to inspect, start or stop.
 */
export function nativeRunner(
  containerName: string,
  map: Array<[string, string]>,
  deps: NativeRunnerDeps = {},
): DockerRunner {
  const run = deps.run ?? runCommand;
  const label = nativeTmuxLabel(containerName);
  return async (argv, opts) => {
    if (argv[0] !== "exec" || argv[1] !== containerName)
      return refuse(
        `docker ${argv[0] ?? ""} is not available: no Docker here — the companion runs on the host`,
      );
    const [bin, ...rest] = argv.slice(2);
    if (bin === "tmux") {
      const word = rest.find((a) => !a.startsWith("-"));
      const conf =
        word !== undefined && SERVER_STARTING.has(word) && deps.tmuxConf
          ? ["-f", deps.tmuxConf]
          : [];
      return run("tmux", ["-L", label, ...conf, ...rest], opts);
    }
    if (bin === "sh" && rest[0] === "-c" && rest.length === 2)
      return run("sh", ["-c", toHostPathsInScript(rest[1]!, map)], opts);
    return refuse(
      `exec ${bin ?? ""} is not available on the native companion — only tmux and sh -c reach it`,
    );
  };
}

/** The skill dirs the companion container's pi settings register — the
 * entrypoint's `provision_companion_settings` (docker/entrypoint.sh), each
 * only when it is there. */
const COMPANION_SKILL_DIRS = [
  `${CONTAINER.workspace}/.claude/skills`,
  `${CONTAINER.workspace}/skills/companion`,
] as const;

export interface NativeCompanionDeps {
  /** The app root: where extensions/, prompts/ and docker/ live. */
  appRoot: string;
  /** The pi agent dir (`nativeAgentDir`). */
  agentDir: string;
  /** The install's config home (src/install.ts `configHome`). */
  configHome: string;
  /** This install's own dir for the native companion's conversation and its
   * archive (src/install.ts `companionNativeDir`) — see `nativePathMap`. */
  stateDir: string;
  /** The pinned pi's CLI. Default: `piCliPath()`. */
  piBin?: () => string;
  /** Runs a binary; default `runCommand`. */
  run?: NativeRunnerDeps["run"];
  /** Creates host dirs before the spawn. */
  ensureDirs?: (paths: string[]) => void;
  exists?: (path: string) => boolean;
  /** Reads a text file (the image's system prompt); default fs. */
  readText?: (path: string) => string;
  /** Writes a text file, its dir made first; default fs, tmp + rename. */
  writeText?: (path: string, text: string) => void;
}

function writeTextAtomic(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, text);
  renameSync(tmp, path);
}

/** The companion on the host. The same surface the TUI drives the container
 * companion through (`CompanionHost`), over the container lifecycle's own
 * argv and mount table. */
export class NativeCompanion {
  readonly kind = "native" as const;
  readonly map: Array<[string, string]>;
  readonly runner: DockerRunner;
  private readonly run: NonNullable<NativeRunnerDeps["run"]>;
  private readonly exists: (path: string) => boolean;

  constructor(
    private readonly lc: CompanionLifecycle,
    private readonly deps: NativeCompanionDeps,
  ) {
    this.map = nativePathMap(lc, deps);
    this.run = deps.run ?? runCommand;
    this.exists = deps.exists ?? existsSync;
    const conf = join(deps.appRoot, "docker", "vm", "tmux.conf");
    this.runner = nativeRunner(lc.cfg.container_name, this.map, {
      run: this.run,
      ...(this.exists(conf) ? { tmuxConf: conf } : {}),
    });
  }

  /** The container pi's argv, on the host: the pinned pi's own CLI in place
   * of the image's, every other path rewritten. Same extensions, same
   * order — the guards are in it because they are in the container's. The
   * system prompt is this companion's own (`promptPath`), written by
   * `spawnPi`: the image's names the container's mount points. */
  piArgv(): string[] {
    const [, ...rest] = this.lc.piArgv();
    const bin = (this.deps.piBin ?? piCliPath)();
    const argv = rest.map((a) => toHostPaths(a, this.map));
    const at = argv.indexOf("--system-prompt");
    if (at >= 0) argv[at + 1] = this.promptPath();
    // The skill dirs the container's entrypoint registers in its pi home's
    // settings; the user's own settings name none of them.
    const skills = COMPANION_SKILL_DIRS.map((d) => toHostPaths(d, this.map)).filter((d) =>
      this.exists(d),
    );
    return [bin, ...argv, ...skills.flatMap((d) => ["--skill", d])];
  }

  /** The native pi's system prompt: the image's, rendered for this host. */
  promptPath(): string {
    return join(this.deps.stateDir, "companion.md");
  }

  /** Render the image's system prompt for this host — its container paths
   * rewritten, and the path note before it — where `piArgv` points pi. */
  private writePrompt(): void {
    const read = this.deps.readText ?? ((p: string): string => readFileSync(p, "utf8"));
    const source = read(join(this.deps.appRoot, "prompts", "companion.md"));
    const text = nativePathNote(this.map) + toHostProse(source, this.map);
    (this.deps.writeText ?? writeTextAtomic)(this.promptPath(), text);
  }

  /** The container pi's `env QCR_…` prefix, its paths rewritten, plus where
   * the lens tool's agents are: the container's entrypoint links the user
   * agents dir at the image's set, and the native pi's agent dir is the
   * user's own, where nothing links it (and a real `agents/` of theirs is
   * never touched). And where the lens tool keeps its ledger: this install's
   * own dir, not that agent dir, which every install on the machine shares. */
  piEnvPrefix(): string[] {
    return [
      ...this.lc.piEnvPrefix().map((a) => toHostPaths(a, this.map)),
      `QCR_LENS_AGENTS_DIR=${join(this.deps.appRoot, "docker", "companion", "agents")}`,
      `QCR_LENS_LEDGER_FILE=${join(this.deps.stateDir, LENS_LEDGER_FILE)}`,
    ];
  }

  /** `exec <name> tmux new-session -d -s <session> env … pi …`, for the
   * native runner. */
  spawnArgv(): string[] {
    return [
      "exec",
      this.lc.cfg.container_name,
      "tmux",
      "new-session",
      "-d",
      "-s",
      this.lc.cfg.session,
      "-c",
      this.lc.cfg.repo_dir,
      ...this.piEnvPrefix(),
      ...this.piArgv(),
    ];
  }

  /** Nothing to start but the host dirs and a tmux to start it in. Says the
   * warning every time: a native companion is never silent about it. */
  async ensureUp(onProgress?: (line: string) => void): Promise<EnsureOutcome | "native"> {
    onProgress?.(UNSANDBOXED_WARNING);
    const tmux = await this.run("tmux", ["-V"], { timeoutMs: 5_000 });
    if (!tmux.ok)
      throw new Error(
        "no Docker here, and the companion runs on the host in tmux — install tmux (or Docker) to start it",
      );
    onProgress?.(
      this.lc.reviewedRepoPresent()
        ? `reviewed repo ${this.lc.cfg.reviewed_repo_dir} (read it — on the host nothing makes it read-only)`
        : `no reviewed repo at ${this.lc.cfg.reviewed_repo_dir} — companion starts without it ([companion] reviewed_repo_dir)`,
    );
    const homes = this.lc.hostHomes();
    const dirs = [
      this.lc.cfg.feed_dir,
      this.lc.cfg.alerts_dir,
      this.lc.cfg.evidence_dir,
      this.lc.hostInjectDir(),
      homes.profiles,
      homes.portrait,
      homes.configMirror,
      homes.state,
      homes.github,
      toHostPaths(companionSessionDir(this.lc.cfg.session), this.map),
    ];
    const ensureDirs =
      this.deps.ensureDirs ??
      ((ps: string[]): void => {
        for (const p of ps) mkdirSync(p, { recursive: true });
      });
    ensureDirs(dirs);
    // The container companion's client lease, the same rule on quit.
    this.lc.joinClients();
    return "native";
  }

  async piRunning(): Promise<boolean> {
    const res = await this.runner([
      "exec",
      this.lc.cfg.container_name,
      "tmux",
      "has-session",
      "-t",
      this.lc.cfg.session,
    ]);
    return res.ok;
  }

  /** Idempotent like the container's: a live session is adopted. */
  async spawnPi(): Promise<boolean> {
    if (await this.piRunning()) return false;
    try {
      this.writePrompt();
    } catch (err) {
      throw new Error(
        `writing the companion's host system prompt failed: ${err instanceof Error ? err.message : String(err)}`,
        { cause: err },
      );
    }
    const res = await this.runner(this.spawnArgv());
    if (!res.ok && (await this.piRunning())) return false;
    if (!res.ok)
      throw new Error(
        `spawning the companion pi session failed: ${(res.stderr.trim() || `exit ${res.code}`).split("\n").slice(-1)[0]}`,
      );
    return true;
  }

  /** Quit ends the session, as `docker stop` does for the container: the
   * conversation is on disk and the next start resumes it. Nothing to stop
   * is not an error. Only the last TUI out ends it (the lifecycle's client
   * leases): another TUI on the same session keeps it. */
  async gracefulStop(): Promise<void> {
    if (!this.lc.leaveClients()) return;
    await this.runner([
      "exec",
      this.lc.cfg.container_name,
      "tmux",
      "kill-session",
      "-t",
      this.lc.cfg.session,
    ]);
  }

  syncConfigMirror(): ConfigMirrorOutcome {
    return this.lc.syncConfigMirror();
  }

  /** A message this TUI writes for the companion (the rollover's day-open
   * and first-run interview, a path it reports), with every container path
   * standing as a path rewritten to the host's: the native pi has no
   * /workspace or /home/qcr to open. */
  hostText(text: string): string {
    return toHostProse(text, this.map);
  }

  hostInjectDir(): string {
    return this.lc.hostInjectDir();
  }

  hostHomes(): ReturnType<CompanionLifecycle["hostHomes"]> {
    return this.lc.hostHomes();
  }
}

/** What the TUI drives a companion through, whichever kind runs. */
export interface CompanionHost {
  /** `onRunning`: told the moment a container is running on this start's
   * account, before the steps behind it (CompanionLifecycle.ensureUp). */
  ensureUp(onProgress?: (line: string) => void, onRunning?: () => void): Promise<string>;
  spawnPi(): Promise<boolean>;
  gracefulStop(): Promise<void>;
  syncConfigMirror(): ConfigMirrorOutcome;
  hostInjectDir(): string;
  hostHomes(): ReturnType<CompanionLifecycle["hostHomes"]>;
  /** `text` with its paths as this companion reaches them: the host's for
   * the native one. Absent: the container, whose paths the text names. */
  hostText?(text: string): string;
}

/**
 * The container companion or the native one, chosen once, at the first
 * bring-up (never before the first frame: the choice asks Docker). Until
 * then — and for good when Docker answers — everything is the container
 * lifecycle's. `runner` is the one seam the sidebar and the rollover hold;
 * it follows the choice.
 */
export class SelectingCompanion implements CompanionHost {
  private chosen: CompanionKind | undefined;
  private native: NativeCompanion | undefined;
  private choosing: Promise<CompanionKind> | undefined;

  constructor(
    private readonly container: CompanionLifecycle,
    private readonly containerRunner: DockerRunner,
    private readonly opts: {
      dockerUp: () => Promise<boolean>;
      makeNative: () => NativeCompanion;
      /** Told once, when the native companion is chosen. */
      onNative?: (native: NativeCompanion) => void;
    },
  ) {}

  /** The choice, made once; undefined until made. */
  get kind(): CompanionKind | undefined {
    return this.chosen;
  }

  readonly runner: DockerRunner = (argv, opts) =>
    (this.native ? this.native.runner : this.containerRunner)(argv, opts);

  /** Make the choice (once; concurrent callers share it). */
  select(): Promise<CompanionKind> {
    this.choosing ??= (async () => {
      const kind = await chooseCompanionKind(this.opts.dockerUp);
      if (kind === "native") {
        this.native = this.opts.makeNative();
        this.opts.onNative?.(this.native);
      }
      this.chosen = kind;
      return kind;
    })();
    return this.choosing;
  }

  private get host(): CompanionHost {
    return this.native ?? this.container;
  }

  async ensureUp(onProgress?: (line: string) => void, onRunning?: () => void): Promise<string> {
    await this.select();
    return this.host.ensureUp(onProgress, onRunning);
  }

  async spawnPi(): Promise<boolean> {
    await this.select();
    return this.host.spawnPi();
  }

  gracefulStop(): Promise<void> {
    return this.host.gracefulStop();
  }

  syncConfigMirror(): ConfigMirrorOutcome {
    return this.host.syncConfigMirror();
  }

  hostInjectDir(): string {
    return this.host.hostInjectDir();
  }

  /** The native companion's rewrite once it is chosen; the text as it is for
   * the container, and before the choice. */
  hostText(text: string): string {
    return this.native ? this.native.hostText(text) : text;
  }

  hostHomes(): ReturnType<CompanionLifecycle["hostHomes"]> {
    return this.host.hostHomes();
  }
}
