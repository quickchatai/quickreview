// [daemon home] A package-manager install's daemon keeps its home outside
// every tree a model-facing container mounts.
//
// The daemon home holds the sessions' pi home, where the reviewer's model
// login lives (a credential, which no model's tools may reach), and state.db,
// which the daemon trusts as its own record. The scan sandbox and the
// companion are model-facing: each mounts the install's state home
// read-write, and the companion its channels besides. So no mount source of
// either may be the daemon home, or hold it, its pi home or its state.db.
//
// The mounts are the real ones, built by the real code over one scratch
// install: the scan's are read off the `docker run` the real launch sends
// (src/scanbox.ts `dockerDetach`, through `scanMounts`), the companion's off
// its mount plan (src/tui/companion.ts `mountSpec`), on the clone route and on
// the host wrapper's. A source is read as the kernel mounts it, through its
// symlinks: a package install's `<root>/state` is a link into the daemon home.
//
// MUTATION: put the daemon home back under stateHome (src/homes.ts
// `daemonHome` returning `join(stateHome(env), "daemon")`) — the scan and the
// companion mount it with the state home, and this fails.
//
// A daemon run from a checkout keeps the same two things under the checkout
// itself (`<root>/pihome`, `<root>/state/state.db`), and the companion's
// default workspace IS that checkout, read-write. So the companion covers each
// of the daemon's dirs it finds there with an empty tmpfs (src/tui/companion.ts
// `daemonCovers`, over the names the daemon places them by, `daemonDirNames`).
// A mount is judged the way
// docker stacks them: the deepest mount over a container path decides what is
// there, so a tmpfs over `/workspace/pihome` hides what the bind of the
// checkout at `/workspace` holds beneath it.
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { isInside } from "@quickchatai/pi-quickreview/src/pathinside.js";
import { COMPANION_DEFAULTS, githubCloneDir, resolveCompanionPaths } from "../src/config.js";
import {
  DAEMON_PIHOME_DIR,
  DAEMON_RUNTIME_DIRS,
  baseCloneDir,
  daemonHome,
  operatorDir,
  operatorStateDir,
  placeDaemonState,
  stateHome,
} from "../src/homes.js";
import { SCANBOX, STARTED_FILE_ENV, dockerDetach, writeStartedFile } from "../src/scanbox.js";
import {
  CompanionLifecycle,
  realCompanionFs,
  type CompanionFs,
  type CompanionMount,
  type DockerResult,
  type DockerRunner,
} from "../src/tui/companion.js";
import { laptopLifecycle } from "../src/tui/companionplan.js";

const tmp = mkdtempSync(join(tmpdir(), "qcr-daemon-home-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

const env = {
  HOME: join(tmp, "home"),
  XDG_CONFIG_HOME: join(tmp, "xdg-config"),
  XDG_STATE_HOME: join(tmp, "xdg-state"),
  XDG_DATA_HOME: join(tmp, "xdg-data"),
} as NodeJS.ProcessEnv;
const root = join(tmp, "prefix", "lib", "node_modules", "@quickchatai", "quickreview");
const repo = join(tmp, "reviewed");

const OK: DockerResult = { ok: true, stdout: "", stderr: "", code: 0 };

/** A path as a mount of it reaches it: its longest existing prefix through
 * its symlinks, the rest as written. */
function real(p: string): string {
  const rest: string[] = [];
  let at = resolve(p);
  for (;;) {
    try {
      return join(realpathSync(at), ...rest);
    } catch {
      const up = dirname(at);
      if (up === at) return resolve(p);
      rest.unshift(basename(at));
      at = up;
    }
  }
}

/** The daemon of a package install, booted as wire.ts boots it: its state
 * placed (the package's links made), a state.db, and a pi home holding a
 * login. Returns what no model-facing mount may reach. */
function bootDaemon(): string[] {
  mkdirSync(root, { recursive: true });
  const state = placeDaemonState(root, env);
  expect(state).toBe(operatorStateDir(root, env));
  const db = join(state, "state.db");
  writeFileSync(db, "");
  const pihome = operatorDir(root, "pihome", env);
  mkdirSync(join(pihome, ".pi", "agent"), { recursive: true });
  writeFileSync(join(pihome, ".pi", "agent", "auth.json"), "{}");
  return [daemonHome(env), pihome, db];
}

/** The host paths a `docker run` argv binds (`--mount type=bind,src=…`). */
function boundSources(argv: readonly string[]): string[] {
  const out: string[] = [];
  argv.forEach((a, i) => {
    if (a !== "--mount") return;
    const fields = new Map(
      (argv[i + 1] ?? "")
        .split(",")
        .map((kv) => [kv.split("=")[0]!, kv.slice(kv.indexOf("=") + 1)]),
    );
    if (fields.get("type") === "bind") out.push(fields.get("src")!);
  });
  return out;
}

/** Every host path the real scan launch binds into its container. */
async function scanSources(): Promise<string[]> {
  mkdirSync(repo, { recursive: true });
  const config = join(tmp, "config.toml");
  writeFileSync(config, "# the live config\n");
  const runs: string[][] = [];
  const docker: DockerRunner = async (argv) => {
    if (argv[0] === "image" && argv[1] === "inspect") return { ...OK, stdout: "s1\n" };
    if (argv[0] === "volume" && argv[1] === "inspect") return OK;
    if (argv[0] === "run" && argv.includes("--input-type=module"))
      return {
        ...OK,
        stdout: `${JSON.stringify({ "openai-codex": { type: "oauth", expires: 1e15 } })}\n`,
      };
    if (argv[0] === "run") {
      runs.push(argv);
      const inside = argv.find((a) => a.startsWith(`${STARTED_FILE_ENV}=`))!.split("=")[1]!;
      writeStartedFile(join(stateHome(env), inside.slice(`${SCANBOX.stateHome}/`.length)), {
        ok: false,
        errors: ["planted"],
      });
      return { ...OK, stdout: "c0ffee\n" };
    }
    return { ok: false, stdout: "", stderr: `unscripted: docker ${argv.join(" ")}`, code: 1 };
  };
  const out = await dockerDetach({
    docker,
    env,
    sandbox: {
      sandbox: "docker",
      sandbox_set: false,
      pihome_volume: "companion-pihome",
      image: "qcr-scan",
    },
    reviewedRepo: repo,
    appRoot: root,
    stamp: () => "s1",
    configSource: () => config,
    gitDirs: () => ({ ok: true, mounts: [] }),
    memory: async () => ({ network: "", endpoint: "", notes: [] }),
    token: () => "tok1",
    sleep: async () => {},
    now: () => 0,
  })(["start", "--key", "K"]);
  expect(out).toEqual({ ok: false, errors: ["planted"] });
  expect(runs).toHaveLength(1);
  return boundSources(runs[0]!);
}

/** Every host path a companion container mounts, on both routes: the clone
 * route's (`[companion]` defaults over this package's root, every optional
 * mount present) and the host wrapper's. */
function companionSources(): string[] {
  const everything: CompanionFs = {
    exists: () => true,
    read: () => undefined,
    mode: () => undefined,
  };
  const noDocker: DockerRunner = async () => ({ ...OK, ok: false, code: 1 });
  const cfg = resolveCompanionPaths(
    {
      ...COMPANION_DEFAULTS,
      reviewed_repo_dir: repo,
      tracker_dir: join(tmp, "tracker"),
      tracker_docs_dir: join(tmp, "tracker-docs"),
    },
    root,
    "acme/widget-app",
  );
  const clone = new CompanionLifecycle(cfg, noDocker, env, () => {}, everything);
  const wrapper = laptopLifecycle(
    {
      QCR_HOST_HOME: env.HOME,
      QCR_HOST_XDG_CONFIG_HOME: env.XDG_CONFIG_HOME,
      QCR_HOST_XDG_STATE_HOME: env.XDG_STATE_HOME,
    },
    noDocker,
  );
  return [...clone.mountSpec(), ...wrapper.mountSpec()]
    .map((m) => m.source)
    .filter((s) => s.startsWith("/"));
}

describe("a package-manager install's daemon home", () => {
  it("lies outside every tree the scan sandbox and the companion mount", async () => {
    const guarded = bootDaemon();
    const scan = await scanSources();
    const companion = companionSources();
    // Not vacuous: both containers do mount the state home, read-write.
    expect(scan.map(real)).toContain(real(stateHome(env)));
    expect(companion.map(real)).toContain(real(stateHome(env)));
    const exposed = [...scan, ...companion].flatMap((source) =>
      guarded
        .filter((g) => isInside(real(g), real(source)))
        .map((g) => `${source} (${real(source)}) holds ${g}`),
    );
    expect(exposed).toEqual([]);
  });
});

/** The container paths that show `target`: for each bind whose source holds it,
 * the path it has under that bind's destination, when the deepest mount over
 * that path shows the same file. Docker stacks mounts by destination, so a
 * deeper tmpfs (or a bind of something else) is what the container sees there. */
function showing(mounts: readonly CompanionMount[], target: string): string[] {
  const t = real(target);
  const bound = (m: CompanionMount): boolean => m.tmpfs !== true && m.source.startsWith("/");
  const out: string[] = [];
  for (const m of mounts.filter(bound)) {
    const src = real(m.source);
    if (!isInside(t, src)) continue;
    const at = join(m.dest, relative(src, t));
    const top = mounts
      .filter((o) => isInside(at, o.dest))
      .sort((a, b) => b.dest.length - a.dest.length)[0]!;
    if (bound(top) && real(join(top.source, relative(top.dest, at))) === t)
      out.push(`${at} (through ${m.dest})`);
  }
  return out;
}

describe("a daemon run from a checkout", () => {
  const checkout = join(tmp, "checkout");
  const github = { repo: "acme/widget-app", clone_dir: "" };

  /** The daemon of a checkout, booted as wire.ts boots it: its state where every
   * reader opens it (`<root>/state`), a state.db, a pi home holding a login, a
   * PR session's wake and the base clone's git config. */
  function bootCheckoutDaemon(): { pihome: string; login: string; db: string; others: string[] } {
    mkdirSync(checkout, { recursive: true });
    const state = placeDaemonState(checkout, env);
    expect(state).toBe(join(checkout, "state"));
    mkdirSync(state, { recursive: true });
    const db = join(state, "state.db");
    writeFileSync(db, "");
    const pihome = operatorDir(checkout, DAEMON_PIHOME_DIR, env);
    expect(pihome).toBe(join(checkout, "pihome"));
    const login = join(pihome, ".pi", "agent", "auth.json");
    mkdirSync(dirname(login), { recursive: true });
    writeFileSync(login, "{}");
    const wake = join(operatorDir(checkout, "inject", env), "pr-7", "20261202T000000Z-1.md");
    mkdirSync(dirname(wake), { recursive: true });
    writeFileSync(wake, "a wake\n");
    const gitConfig = join(baseCloneDir(checkout, githubCloneDir(github), env), ".git", "config");
    mkdirSync(dirname(gitConfig), { recursive: true });
    writeFileSync(gitConfig, "[core]\n");
    for (const name of ["verdict", "wt", "commands", "digest", "archive"] as const)
      mkdirSync(operatorDir(checkout, name, env), { recursive: true });
    return { pihome, login, db, others: [wake, gitConfig] };
  }

  /** The clone route's companion over that checkout, as the TUI builds it: the
   * `[companion]` defaults (the workspace is the checkout), the host's real files,
   * and the daemon's clone name from the install's `[github]`. */
  function checkoutCompanion(): CompanionLifecycle {
    const cfg = resolveCompanionPaths(
      { ...COMPANION_DEFAULTS, reviewed_repo_dir: repo },
      checkout,
      github.repo,
    );
    expect(cfg.repo_dir).toBe(checkout);
    const noDocker: DockerRunner = async () => ({ ...OK, ok: false, code: 1 });
    const lc = new CompanionLifecycle(cfg, noDocker, env, () => {}, realCompanionFs);
    lc.daemonCloneDir = githubCloneDir(github);
    return lc;
  }

  // MUTATION: return [] from CompanionLifecycle.daemonCovers (src/tui/companion.ts)
  // — /workspace shows the checkout's pi home and state.db, and this fails.
  // MUTATION: drop DAEMON_PIHOME_DIR from CompanionLifecycle.daemonDirNames
  // (src/tui/companion.ts) — the pi home is no daemon dir to cover, its login
  // shows, and this fails.
  it("shows its pi home and state.db through no companion mount", () => {
    const daemon = bootCheckoutDaemon();
    mkdirSync(repo, { recursive: true });
    const wrapper = laptopLifecycle(
      {
        QCR_HOST_HOME: env.HOME,
        QCR_HOST_XDG_CONFIG_HOME: env.XDG_CONFIG_HOME,
        QCR_HOST_XDG_STATE_HOME: env.XDG_STATE_HOME,
      },
      async () => ({ ...OK, ok: false, code: 1 }),
    );
    const clone = checkoutCompanion().mountSpec();
    // Not vacuous: the companion does mount the checkout, read-write.
    expect(clone).toContainEqual({ dest: "/workspace", source: checkout, mode: "rw" });
    const mounts = [...clone, ...wrapper.mountSpec()];
    const exposed = [daemon.pihome, daemon.login, daemon.db, ...daemon.others].flatMap((g) =>
      showing(mounts, g).map((at) => `${g} at ${at}`),
    );
    expect(exposed).toEqual([]);
    // The covers are named by the daemon's own names (src/homes.ts), clone included.
    expect(checkoutCompanion().daemonDirNames()).toEqual(
      expect.arrayContaining([
        "state",
        DAEMON_PIHOME_DIR,
        "inject",
        "widget-app",
        ...DAEMON_RUNTIME_DIRS,
      ]),
    );
  });
});
